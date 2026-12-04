/**
 * Which agy processes hold which agy conversations, process-wide (S6.0; design review M1, M4).
 * A leaf: it imports nothing, so `AntigravitySession`, the auxiliary host (`agy-aux.ts`) and the
 * services modules can all use it without a cycle.
 *
 * - **Holders.** A live session's process claims its conversation BEFORE `session/resume` (or
 *   right after `session/new`); the auxiliary host's process claims each conversation BEFORE its
 *   `session/load`. A claim lasts until that process has really exited: it is dropped when the
 *   handle's `exited` settles (the child's `exit` event), never on `conn.closed`, which also
 *   settles when a killed agent ignores the kill.
 * - **Delete lock.** A delete holds a per-conversation lock; while it is held a live start or
 *   resume and an auxiliary load of that conversation are refused (`claimAgyConversation`).
 * - **Reservations** (Part C review, minor 5). A live start checks the lock long before its process
 *   exists (the gate start and spawn take about a second), so it reserves the conversation, check
 *   and reservation in one step (`reserveAgyConversation`). A delete that locks while a
 *   reservation is pending has its quiesce wait for it to land (the process registers) or be
 *   dropped, and then end what landed: a start can never slip between a delete's lock and its
 *   quiesce, and resume afterwards.
 * - **Evict (M4).** A live start of a conversation an auxiliary process holds ends that process
 *   (stdin EOF, SIGKILL after a grace) and waits for its exit; it never waits for it to go idle.
 *   An auxiliary load of a conversation a live process holds is refused.
 * - **Quiesce (M1).** A delete ends every holder the one way an agy process ends (its tree read,
 *   stdin EOF, at most 2 s for a real exit, then SIGKILL of agy, its group and what it started:
 *   `AcpConnection.dispose`) and waits for real exits, bounded; `false` when one did not exit.
 * - **Changes.** A ClaudeUI agy turn ended (or a delete): listeners (the session list) refresh.
 */

export type AgyProcessKind = 'live' | 'aux'

/** One agy process as the registry sees it. */
export interface AgyProcessHandle {
  readonly kind: AgyProcessKind
  /** Settles once the OS process has exited (the child's `exit`). Must never reject. */
  readonly exited: Promise<unknown>
  /** SIGKILL the process tree now (`AcpConnection.killTree`). */
  killTree(): void
  /**
   * End the process the one way an agy process ends (`AcpConnection.dispose`: tree read, stdin
   * EOF, a grace, then SIGKILL of agy, its group and its tree). The quiesce prefers it to
   * {@link killTree} (S6.0 fix round, m-1). Must not throw.
   */
  end?: () => void
  /**
   * Auxiliary processes: end the process (stdin EOF, SIGKILL after a grace) and resolve true once
   * it has exited, false when it did not within its bound. Never rejects.
   */
  evict?: () => Promise<boolean>
}

/** Why a claim was refused. */
export type AgyClaimRefusal = 'deleting' | 'held-live'

export type AgyClaim = { release: () => void } | { refused: AgyClaimRefusal }

/** How long a quiesce or an evict without its own bound waits for an exit (M1: 10 s). */
export const AGY_EXIT_WAIT_MS = 10_000

const holders = new Map<string, Map<AgyProcessHandle, () => void>>()
const deleting = new Set<string>()
/** Reservations not landed yet, per conversation: each settles when it lands or is dropped. */
const reserved = new Map<string, Set<Promise<void>>>()
const changeListeners = new Set<(conversationId: string | undefined) => void>()

/**
 * Register `handle` as holding `conversationId`, or refuse: any claim of a conversation under a
 * delete lock, and an auxiliary claim of one a live process holds. A process that already holds
 * the conversation gets its existing claim back. The claim is dropped when the process exits;
 * `release` drops it earlier (the process moved to another conversation).
 */
export function claimAgyConversation(conversationId: string, handle: AgyProcessHandle): AgyClaim {
  if (deleting.has(conversationId)) return { refused: 'deleting' }
  const current = holders.get(conversationId)
  if (
    !current?.has(handle) &&
    handle.kind === 'aux' &&
    current &&
    [...current.keys()].some((h) => h.kind === 'live')
  ) {
    return { refused: 'held-live' }
  }
  return { release: register(conversationId, handle) }
}

/** A live start's hold on a conversation before its process exists (see the module comment). */
export interface AgyReservation {
  /**
   * The process is up: register it as holding the conversation. Never refused: a delete that
   * locked meanwhile waited for this and its quiesce ends the process, so check
   * {@link isAgyDeleteLocked} before touching the conversation. Returns the claim's release.
   */
  land(handle: AgyProcessHandle): () => void
  /** The start ended before a process held the conversation. Idempotent; nothing once landed. */
  cancel(): void
}

/**
 * Check the delete lock and reserve `conversationId` for a live start, in one step: refused
 * (`deleting`) under a lock. Land it once the process exists, or cancel it on every other way
 * out of the start (a `finally`).
 */
export function reserveAgyConversation(
  conversationId: string
): AgyReservation | { refused: 'deleting' } {
  if (deleting.has(conversationId)) return { refused: 'deleting' }
  let settle: () => void = () => {}
  const settled = new Promise<void>((resolve) => {
    settle = resolve
  })
  const set = reserved.get(conversationId) ?? new Set<Promise<void>>()
  reserved.set(conversationId, set)
  set.add(settled)
  let open = true
  const close = (): void => {
    if (!open) return
    open = false
    set.delete(settled)
    if (set.size === 0 && reserved.get(conversationId) === set) reserved.delete(conversationId)
    settle()
  }
  return {
    land: (handle) => {
      // Dropped already: an ordinary claim, the lock checked again.
      if (!open) {
        const claim = claimAgyConversation(conversationId, handle)
        if ('refused' in claim) {
          throw new Error(`Antigravity conversation ${conversationId} is being deleted`)
        }
        return claim.release
      }
      // Registered before the reservation settles: a quiesce waiting on it then finds the holder.
      const release = register(conversationId, handle)
      close()
      return release
    },
    cancel: close
  }
}

/** Register `handle` on `conversationId` (no checks); its existing release if it already holds it. */
function register(conversationId: string, handle: AgyProcessHandle): () => void {
  const current = holders.get(conversationId)
  const existing = current?.get(handle)
  if (existing) return existing
  const map = current ?? new Map<AgyProcessHandle, () => void>()
  holders.set(conversationId, map)
  let released = false
  const release = (): void => {
    if (released) return
    released = true
    const now = holders.get(conversationId)
    if (!now || now.get(handle) !== release) return
    now.delete(handle)
    if (now.size === 0) holders.delete(conversationId)
  }
  map.set(handle, release)
  void handle.exited.then(release, release)
  return release
}

/** The processes holding `conversationId` now, optionally of the given kinds only. */
export function agyHolders(
  conversationId: string,
  kinds: readonly AgyProcessKind[] = ['live', 'aux']
): AgyProcessHandle[] {
  return [...(holders.get(conversationId)?.keys() ?? [])].filter((h) => kinds.includes(h.kind))
}

/** `promise` settled within `ms` (an unref'd timer: it never holds the app open). */
export function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms)
    timer.unref?.()
    const done = (): void => {
      clearTimeout(timer)
      resolve(true)
    }
    promise.then(done, done)
  })
}

/**
 * M4: end every auxiliary process holding `conversationId` and wait for each to exit. True when
 * none holds it any more; false when one did not exit within its bound (the caller refuses).
 */
export async function evictAgyAux(conversationId: string): Promise<boolean> {
  const results = await Promise.all(
    agyHolders(conversationId, ['aux']).map((handle) => {
      if (handle.evict) return handle.evict().catch(() => false)
      endHandle(handle)
      return settlesWithin(handle.exited, AGY_EXIT_WAIT_MS)
    })
  )
  return results.every(Boolean)
}

/** End one holder: its graceful end when it has one, else the tree kill. Never throws. */
function endHandle(handle: AgyProcessHandle): void {
  try {
    if (handle.end) handle.end()
    else handle.killTree()
  } catch {
    /* the wait decides */
  }
}

/**
 * M1: end every process holding `conversationId` (live and auxiliary): stdin EOF, then SIGKILL of
 * agy, its group and its tree after at most 2 s (m-1: EOF first; a handle without `end` is
 * SIGKILLed at once), then wait for each to really exit, bounded. True when all exited (or none
 * held it); false when one is still running at the bound. Take the delete lock first, so no new
 * holder appears. The bound must exceed the 2 s grace (the default is 10 s).
 */
export async function quiesceAgyConversation(
  conversationId: string,
  opts: { timeoutMs?: number } = {}
): Promise<boolean> {
  const bound = opts.timeoutMs ?? AGY_EXIT_WAIT_MS
  const deadline = Date.now() + bound
  // A start that reserved before the lock lands (or gives up) first: what lands is ended below.
  const pending = [...(reserved.get(conversationId) ?? [])]
  if (pending.length > 0 && !(await settlesWithin(Promise.all(pending), bound))) return false
  const targets = agyHolders(conversationId)
  for (const handle of targets) endHandle(handle)
  const left = Math.max(1, deadline - Date.now())
  const results = await Promise.all(targets.map((h) => settlesWithin(h.exited, left)))
  return results.every(Boolean)
}

/**
 * Take the delete lock of `conversationId` for the delete's whole span (quiesce to cleanup).
 * Throws when a delete already holds it. Returns the (idempotent) release.
 */
export function beginAgyDelete(conversationId: string): () => void {
  if (deleting.has(conversationId)) {
    throw new Error(`Antigravity conversation ${conversationId} is already being deleted`)
  }
  deleting.add(conversationId)
  let released = false
  return () => {
    if (released) return
    released = true
    deleting.delete(conversationId)
  }
}

export function isAgyDeleteLocked(conversationId: string): boolean {
  return deleting.has(conversationId)
}

/** A ClaudeUI agy turn ended, or a conversation was removed: what agy lists may have changed. */
export function noteAgyConversationChanged(conversationId?: string): void {
  for (const listener of [...changeListeners]) {
    try {
      listener(conversationId)
    } catch {
      /* a listener's failure is its own */
    }
  }
}

export function onAgyConversationChanged(
  listener: (conversationId: string | undefined) => void
): () => void {
  changeListeners.add(listener)
  return () => {
    changeListeners.delete(listener)
  }
}

/** Test seam: forget every holder, lock and listener. */
export function resetAgyActivityForTests(): void {
  holders.clear()
  deleting.clear()
  reserved.clear()
  changeListeners.clear()
}
