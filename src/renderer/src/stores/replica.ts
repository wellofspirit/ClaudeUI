/**
 * The client replica — SyncCore phase 4c (ADR-051 §"Replication model").
 *
 * One module owns every replicated slice of the renderer store. It holds a real
 * {@link CanonicalState}, folds
 * `applyEvent` over the raw event tap, and projects the result into Zustand in a
 * single `set()`. Both clients use it: the desktop over the MessagePort, the web
 * client over the WebSocket — same reducer, same projection, same bugs or none.
 *
 * ## Why a real CanonicalState and not a store→canonical inverse
 *
 * The obvious alternative is to fold over a canonical view *derived from the
 * store* on every event. That needs a lossy inverse mapping (the store carries
 * ~40 view-only fields the snapshot has never heard of, and `queuedItems` /
 * `hiddenSessionIds` are renamed) recomputed per event, and it silently launders
 * any store drift back into "canonical". Holding the real thing means the replica
 * is byte-comparable with `SyncCore.getCanonicalState()` — which is what the
 * hydration-parity e2e asserts, now that the shadow comparator is retired.
 *
 * ## Projection is identity-diffed, and that is load-bearing
 *
 * `applyEvent` is persistent: it returns the SAME object for slices it did not
 * touch. The projection exploits that — an item delta rebuilds one
 * session entry and writes nothing app-level. Without the diff, every event would
 * re-write `settings`, `recentSessionIds`, and every session, so any in-flight
 * local write (a pick whose `config:*` echo has not landed yet) would be reverted
 * by the next unrelated delta, and every subscriber would re-render on every
 * token.
 *
 * ## The three ways state gets in
 *
 * 1. **The fold** — `onSyncAnyEvent` → `applyEvent` → project. The default, and
 *    the only path for anything an event carries. Since phase 5 S1 there is a
 *    SECOND feed on the same path: `onSyncItemStreamFrame` →
 *    `applyItemStreamFrame` → project, carrying item-addressed text deltas.
 * 2. **Hydration** — `sync-full` → `fromSnapshot` → project
 *    everything. Carries ADR-041's local selection resolution (see
 *    {@link resolveActiveSessionId}).
 * 3. **Sanctioned local writes** — a small, named set for state that is genuinely
 *    client-originated or client-cached: cold history the host has never seen
 *    ({@link seedColdSession}), a watched session's re-read after its notify
 *    ({@link seedWatchedSession}), a session created before it has spawned
 *    ({@link patchLocalSession}), the desktop's own boot read of the config files
 *    ({@link seedLocalApp}), and the renderer's heap-bounding eviction
 *    ({@link evictLocalSessions}). Each writes CANONICAL and re-projects, so the
 *    invariant "the store's sealed fields equal the projection of canonical" holds
 *    after every one of them — which is exactly what a store-side write would
 *    break the moment the next event re-projected over it.
 *
 * The lint brand in `eslint.config.mjs` names this file as the only place a
 * sealed key may be written; `sealed-fields.ts` defines the set and explains why
 * the `canonical: false` channels are NOT in it.
 */

import { applyItemStreamFrame } from '../../../core/shared/sync/item-stream'
import { onSyncAnyEvent, onSyncItemStreamFrame } from '../../../core/shared/sync/client-registry'
import { channelSpec } from '../../../core/shared/sync/channels'
import {
  applyEvent,
  applyWatchedContent,
  rekeyTargetFor,
  type WatchedContent
} from '../../../core/shared/sync/reducer'
import {
  emptyCanonicalState,
  emptySession,
  fromSnapshot,
  sessionFields,
  type CanonicalSessionState,
  type CanonicalState
} from '../../../core/shared/sync/state'
import type { FullStateSnapshot } from '../../../shared/remote-protocol'
import { AUTONOMY_TO_PERMISSION } from '../../../shared/permission-modes'
import type { PermissionMode, SessionStatus, WorktreeInfo } from '../../../shared/types'
import type { SealedSessionField } from './sealed-fields'
import { linkedWorktreeFor, worktreeInfoFromLinked } from '../../../shared/linked-worktree'
import {
  useSessionStore,
  markViewEvicted,
  clearViewEvicted,
  EMPTY_SESSION_STATE,
  DEFAULT_SETTINGS,
  applyTheme,
  type AppSettings,
  type PerSessionState,
  type SessionState
} from './session-store'

// ---------------------------------------------------------------------------
// Replica state
// ---------------------------------------------------------------------------

let canonical: CanonicalState = emptyCanonicalState()
/**
 * The canonical state the store last reflected. Equal to {@link canonical} except
 * while an item-stream projection is pending ({@link commitDeferred}); every
 * projection diffs from HERE, so nothing folded in between is lost.
 */
let projected: CanonicalState = canonical
/** The installed raw-event tap's unsubscribe, or null — see {@link startReplica}. */
let tapOff: (() => void) | null = null
/** The item-addressed volatile lane's tap. */
let itemStreamTapOff: (() => void) | null = null

/** Post-apply observers — see {@link onReplicaApplied}. */
type PostApplyObserver = (channel: string, args: unknown[]) => void
const observers = new Set<PostApplyObserver>()

/**
 * Read the replica's canonical state. Diagnostics + tests only — components read
 * the store, which is the projection of exactly this.
 */
export function getReplicaState(): CanonicalState {
  return canonical
}

/**
 * Observe events AFTER their fold has been committed to the store.
 *
 * This is where the *side-effect halves* of the old per-channel handlers live:
 * notification sounds, attention marks, the historical-transcript load a
 * `session:created` triggers, the custom-command re-scan a `session:slash-commands`
 * triggers. They READ state (already up to date) and never write a sealed field —
 * that is the whole distinction between an observer and a handler.
 */
export function onReplicaApplied(cb: PostApplyObserver): () => void {
  observers.add(cb)
  return () => {
    observers.delete(cb)
  }
}

/**
 * Subscribe the replica to the transport's event stream.
 *
 * Called once, from the entry point, BEFORE React mounts — the fold must own the
 * store's replicated slices from the first event, and `SyncClient`'s readiness
 * gate (phase 0) is what makes "before React" safe rather than lossy.
 */
export function startReplica(): () => void {
  // Idempotent: the web entry can only reach this after its lazy store import, so
  // it calls it on every `sync-full` rather than once at page load. A second tap
  // would fold every event twice.
  if (tapOff) return stopReplica
  tapOff = onSyncAnyEvent((event) => {
    // The CLASSIFICATION decides, not a per-event guess: a channel with no
    // snapshot field has nothing to fold into, and its transient store writer
    // stays (sealed-fields.ts §TRANSIENT_*).
    if (channelSpec(event.channel)?.canonical) {
      // Computed BEFORE the fold, exactly as `SyncCore.pendingRekeyFor` does:
      // afterwards the old id is gone from the map.
      const rekey = pendingRekeyFor(event)
      const removed = removedIdOf(event)
      commit(applyEvent(canonical, event), { rekey, removed })
      if (rekey) rekeyed.set(rekey.oldId, rekey.newId)
      // The host now owns this id (or has dropped it) — either way it stops being
      // this client's private invention. A rekey carries the marker across, since
      // the pre-rekey id named the same still-private session.
      if (event.channel === 'session:created') locallyCreated.delete(routingIdOf(event))
      if (removed) locallyCreated.delete(removed)
      if (rekey && locallyCreated.delete(rekey.oldId)) locallyCreated.add(rekey.newId)
      // LAST, after every in-memory line above: this one reaches out to disk
      // (`window.api.saveSessionConfig`) and can throw. The forwarding record is
      // what an in-flight send needs, and the marker is what lets the cleanup drop
      // a still-private session — losing either because `sessions.json` could not
      // be written is the worse failure. It stays ahead of the observers (an
      // observer may read the persisted registry on a later event, so the write
      // should have been ATTEMPTED first) but inside its own fence: `SyncClient`
      // fences the whole tap, so before this a failed write skipped every observer
      // for that event — notification sounds, attention marks, the historical
      // transcript load, the projection audit.
      if (rekey) {
        try {
          persistRekeyedRegistry(rekey.newId)
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err)
          window.api?.logRelay?.(
            'warn',
            'Replica',
            `rekey to ${rekey.newId}: persisting the session registry failed: ${reason}`
          )
        }
      }
    }
    for (const observer of observers) {
      try {
        observer(event.channel, event.args)
      } catch {
        /* one broken observer must not stop the others */
      }
    }
  })
  itemStreamTapOff = onSyncItemStreamFrame((frame) => {
    const outcome = applyItemStreamFrame(canonical, frame)
    if (outcome.result === 'mismatch') scheduleRewatch()
    // Folded NOW, projected at the next frame: see {@link commitDeferred}.
    else if (outcome.result === 'applied') commitDeferred(outcome.state)
  })
  return stopReplica
}

/** Detach both feeds. One function so the idempotent early return can hand it back. */
function stopReplica(): void {
  cancelPendingProjection()
  tapOff?.()
  tapOff = null
  itemStreamTapOff?.()
  itemStreamTapOff = null
}

// ---------------------------------------------------------------------------
// The volatile stream lane (phase 5 S1)
// ---------------------------------------------------------------------------

/** Re-send the current `stream:watch` set — installed by the watch effect. */
let rewatch: (() => void) | null = null
let rewatchTimer: ReturnType<typeof setTimeout> | null = null

/**
 * Register the cure for a stream mismatch.
 *
 * The replica is what DETECTS a mismatch (it holds the offsets), and the watch
 * effect is what knows the current set, so the two are wired here rather than
 * either one guessing at the other's job.
 */
export function setStreamRewatch(fn: (() => void) | null): void {
  rewatch = fn
}

/**
 * A frame whose offset or generation does not fit is a NO-OP, and the cure is to
 * re-send the watch set: the server answers with the coalesced value at
 * `offset: 0`, which is a REPLACE by construction.
 *
 * Debounced, because a mismatch is usually the FIRST of a burst — one dropped
 * frame invalidates every later offset of that stream — and one re-watch heals
 * all of them.
 */
function scheduleRewatch(): void {
  if (rewatchTimer !== null) return
  rewatchTimer = setTimeout(() => {
    rewatchTimer = null
    rewatch?.()
  }, STREAM_REWATCH_DEBOUNCE_MS)
}

const STREAM_REWATCH_DEBOUNCE_MS = 50

/**
 * Does this event imply a rekey (the engine reported a stable session id that
 * differs from the routing id the session was created under)?
 *
 * The reducer applies the move itself — to `sessions` and to every id-keyed
 * app-level map — so the client no longer has a `rekeySession` action and no
 * longer invokes `session:rekey` (core re-keys its own registry in the same tick
 * it emits the status). What the CLIENT still owes is the two things canonical
 * cannot do for it: carry this session's view state (draft, panels, scroll) to the
 * new key, and persist the renamed registry config to `sessions.json`.
 */
function pendingRekeyFor(event: { channel: string; args: unknown[] }): Rekey | null {
  if (event.channel !== 'session:status') return null
  const oldId = event.args[0]
  if (typeof oldId !== 'string') return null
  const newId = rekeyTargetFor(canonical, oldId, event.args[1] as SessionStatus | undefined)
  return newId ? { oldId, newId } : null
}

/**
 * Sessions THIS client invented that the host has never heard of.
 *
 * `createNewSession` registers a session in the replica before anything spawns
 * (`patchLocalSession` with `create: true`) and never calls
 * `window.api.createSession` — the spawn happens on the first send. So between
 * those two moments the entry exists here and nowhere else: not in canonical, not
 * in any other client.
 *
 * That distinction has no other representation, which is why it needs a set.
 * Every cheaper proxy is ambiguous: `sdkActive: false`, `messages: []`,
 * `seeded: false` and `evicted: false` all describe a brand-new local session AND
 * a real host session that was cancelled before its first prompt. The store's
 * `cleanupEmptySession` used the ambiguous version and therefore discarded the
 * second kind on every switch — and post-F7 the host's later events for it are
 * honest no-ops, so it did not come back.
 *
 * An id leaves the set the moment the host announces it (`session:created`) or
 * removes it. Membership is a lower bound on "safe to forget locally", never an
 * upper bound on what exists.
 */
const locallyCreated = new Set<string>()

/**
 * Did THIS client create this session without the host ever being told?
 *
 * The only sanctioned use is the store's empty-session cleanup: it may drop an
 * abandoned scratch session, and must not drop anything the host knows about.
 */
export function isLocallyCreated(routingId: string): boolean {
  return locallyCreated.has(routingId)
}

/**
 * Where a retired routing id went — old id ⇒ the id that replaced it.
 *
 * Kept for the same reason {@link locallyCreated} is: after a rekey the old id is
 * gone from canonical AND from the store in the same tick, so nothing left in the
 * renderer can answer "what happened to it?". A caller that captured the id
 * BEFORE an await needs exactly that answer — `InputBox.handleSend` holds one
 * across `sendPrompt`, and an engine may report its stable session id
 * while that await is still pending, so the guard "is the user still on this
 * session?" would otherwise compare the new active id against an id that no
 * longer exists and leave the sent prompt sitting in the textarea.
 *
 * Never pruned. An entry is two short strings, one per session that ever rekeyed
 * — and answering for ids that no longer exist is the entire point, so there is
 * no moment at which forgetting one is safe.
 */
const rekeyed = new Map<string, string>()

/** Hop bound for {@link resolveRekeyed} — a cycle must not hang the send path. */
const MAX_REKEY_HOPS = 16

/**
 * Follow a routing id through the rekeys this client has folded.
 *
 * Returns the input unchanged when no rekey is known for it — the common case,
 * and the honest answer for an id that was never moved. A chain (`a → b → c`) is
 * unlikely, since an engine reports its stable id once, but it is walked anyway
 * and the walk is bounded: a cycle would be a reducer bug, and spinning on the
 * send path is a worse way to report one than returning the last id seen.
 */
export function resolveRekeyed(routingId: string): string {
  let id = routingId
  for (let hop = 0; hop < MAX_REKEY_HOPS; hop++) {
    const next = rekeyed.get(id)
    if (next === undefined || next === id) break
    id = next
  }
  return id
}

/**
 * The id an explicit DELETE just removed, or null.
 *
 * Only `session:removed` counts. Sessions leave the replica for other reasons —
 * the empty-session cleanup on a switch (`dropLocalSessions`), the retiring half
 * of a rekey — and neither is a statement about what this client should be
 * LOOKING at, so neither may touch the selection.
 */
function removedIdOf(event: { channel: string; args: unknown[] }): string | null {
  if (event.channel !== 'session:removed') return null
  return typeof event.args[0] === 'string' ? event.args[0] : null
}

/** `args[0]` as a routing id, or `''` — the wire's positional session scoping. */
function routingIdOf(event: { args: unknown[] }): string {
  return typeof event.args[0] === 'string' ? event.args[0] : ''
}

/**
 * Persist the post-rekey registry, and guarantee the new id has a
 * `sessionEngines` row.
 *
 * The reducer renamed the existing rows; a session that never had one (created
 * before its engine was recorded) needs it minted from the session's own choices,
 * or reopening it from the sidebar would resolve Claude defaults for a pi /
 * opencode conversation.
 */
function persistRekeyedRegistry(newId: string): void {
  const session = canonical.sessions[newId]
  if (!session) return
  const store = useSessionStore.getState()
  if (!canonical.sessionEngines[newId]) {
    store.recordSessionEngine(newId, session.selectedEngineId, session.selectedModel)
    return
  }
  store.persistSessionRegistry()
}

// ---------------------------------------------------------------------------
// Hydration (`sync-full`)
// ---------------------------------------------------------------------------

/**
 * Apply a full snapshot — the initial sync, and every reconnect re-sync.
 *
 * Replaces `applyRemoteSnapshot`, and keeps its two hard-won behaviours verbatim
 * because both were bug fixes:
 *
 *  - **Session MERGE on a resync.** A client that backgrounded and returned may
 *    have navigated to a historical session the host's snapshot knows nothing
 *    about (`loadHistoricalSession` reads disk, not canonical). Replacing the map
 *    would drop it and route the next prompt at a session that no longer exists.
 *    Snapshot entries still win where both sides know the session.
 *  - **A transcript the host did not carry** (`seeded: false`, ADR-087 §2). The
 *    entry arrives empty, and the sidebar reloads a session from disk only when the
 *    store marks it `evicted`, so every such session is marked — the same flag a
 *    locally cold-evicted one carries, which is what makes a click take the same
 *    path. The one exception is the session on screen on a RESYNC: its local
 *    transcript stays under the snapshot's light fields so the chat does not blank,
 *    and the caller replaces it from disk.
 *
 * Returns what the caller still has to read from disk ({@link HydrateOutcome}, run
 * by `lib/session-history-load.ts` `finishHydrate`). A return value rather than a
 * side effect: the reads need the replicated `directories` and `window.api`, and the
 * entry points that call this are also the two places that know a hydrate just
 * finished.
 */
export function hydrateReplica(snapshot: FullStateSnapshot, isResync = false): HydrateOutcome {
  const restored = fromSnapshotSafe(snapshot)
  const sessions = isResync ? { ...canonical.sessions, ...restored.sessions } : restored.sessions
  const activeSessionId = resolveActiveSessionId(snapshot, sessions, isResync)
  // `seeded: false` means canonical does not hold the transcript, for two different
  // reasons that `sdkActive` tells apart: the engine is gone and the host dropped
  // it (read it from disk), or a resume's history read is still in flight and live
  // events are on their way (fill it, fold-style).
  const uncarried = Object.keys(restored.sessions).filter(
    (id) => restored.sessions[id].seeded === false
  )
  const fillResumed = uncarried.filter((id) => restored.sessions[id].sdkActive)
  const dropped = uncarried.filter((id) => !restored.sessions[id].sdkActive)
  const uncarriedId =
    activeSessionId !== null && dropped.includes(activeSessionId) ? activeSessionId : null
  const held = uncarriedId !== null && isResync ? canonical.sessions[uncarriedId] : undefined
  const keptLocalId = held && held.messages.length > 0 ? uncarriedId : null
  if (held && keptLocalId !== null) {
    sessions[keptLocalId] = {
      ...restored.sessions[keptLocalId],
      messages: held.messages,
      subagentMessages: held.subagentMessages
    }
  }
  const next: CanonicalState = {
    ...restored,
    sessions
  }
  commit(next, { force: true, activeSessionId })
  markViewEvicted(dropped.filter((id) => id !== keptLocalId))
  // A session the snapshot says is live and complete cannot be evicted: a
  // `session:created` missed in a gap would otherwise leave the flag on, and a
  // click would then run `loadHistoricalSession` over a running session.
  clearViewEvicted(
    Object.keys(restored.sessions).filter((id) => {
      const s = restored.sessions[id]
      return s.seeded !== false && s.sdkActive
    })
  )
  return { reloadActive: uncarriedId, fillResumed }
}

/**
 * The disk reads a hydrate leaves to its caller.
 *
 *  - `reloadActive` — the session on screen, whose engine is gone and whose
 *    transcript the snapshot did not carry: read it and REPLACE.
 *  - `fillResumed` — live sessions whose snapshot entry is unseeded (the host's
 *    history read was still in flight): fill-only, like a follower of a resume.
 */
export interface HydrateOutcome {
  reloadActive: string | null
  fillResumed: string[]
}

/**
 * `fromSnapshot`, tolerant of an older host.
 *
 * `fromSnapshot` reads `snapshot.sessions` and the app-level fields with `??`
 * fallbacks already; this wrapper exists only to coerce the one value whose TYPE
 * changed under us — a pre-removal remote server can still send
 * `permissionMode: 'localAuto'`, a mode this client's union no longer has.
 */
function fromSnapshotSafe(snapshot: FullStateSnapshot): CanonicalState {
  const state = fromSnapshot(snapshot)
  for (const session of Object.values(state.sessions)) {
    if (session.permissionMode === 'localAuto') session.permissionMode = 'auto'
  }
  return state
}

/**
 * Selection is per-client VIEW state (ADR-041) and since phase 4b the snapshot
 * serves `activeSessionId: null` on purpose — a host-wide selection is not
 * something a shared state can have. Resolve it locally, in preference order:
 *
 *  1. this client's own selection on a RE-sync — a phone that navigated to a
 *     historical session must not be yanked off it by a reconnect (a stale
 *     pointer that no longer resolves post-merge is skipped: a broken view is
 *     worse than a fallback);
 *  2. whatever the server offered, for an older host that still sends one;
 *  3. the most recent session THIS snapshot knows about — the landing spot that
 *     replaces "the desktop's current session" for a fresh client. Empty ⇒ null
 *     ⇒ the welcome screen, which is also the honest answer when the host has no
 *     sessions at all.
 */
function resolveActiveSessionId(
  snapshot: FullStateSnapshot,
  sessions: CanonicalState['sessions'],
  isResync: boolean
): string | null {
  const local = useSessionStore.getState().activeSessionId
  return (
    [isResync ? local : null, snapshot.activeSessionId, ...(snapshot.recentSessionIds ?? [])].find(
      (id): id is string => !!id && !!sessions[id]
    ) ?? null
  )
}

// ---------------------------------------------------------------------------
// Sanctioned local writes
// ---------------------------------------------------------------------------

/**
 * Seed a session's transcript from disk — the cold-history path canonical cannot
 * hold (the host only seeds sessions it has SPAWNED; browsing an old session in
 * the sidebar spawns nothing).
 *
 * Idempotent by id, with the same guard `SyncCore.seedSession` uses: a seed that
 * arrives after live events have already streamed in records that it happened and
 * leaves the content alone. Without that, a slow `loadSessionHistory` resolving
 * mid-turn would blow away the turn — and so would an EMPTY read, which is why the
 * guard looks only at what the entry holds, never at the seed.
 *
 * Returns whether the seed was APPLIED. `false` is the no-clobber refusal: the
 * entry keeps what it holds, which is a tail, not the conversation — a caller that
 * cares must not present it as complete.
 */
export function seedColdSession(
  routingId: string,
  seed: Partial<CanonicalSessionState> & { cwd?: string }
): boolean {
  const existing = canonical.sessions[routingId]
  // Whatever the seed carries: an EMPTY read (failed or raced) over a held turn
  // would otherwise replace it with `[]`, and its derived fields (todos, sentFiles,
  // activeTasks) would wipe theirs too.
  if (existing && existing.messages.length > 0) {
    commit({
      ...canonical,
      sessions: { ...canonical.sessions, [routingId]: { ...existing, seeded: true } }
    })
    return false
  }
  const base = existing ?? emptySession(routingId, seed.cwd ?? '')
  commit({
    ...canonical,
    sessions: {
      ...canonical.sessions,
      [routingId]: { ...base, ...seed, routingId, seeded: true }
    }
  })
  return true
}

/**
 * Seed a WATCHED external session's transcript — {@link seedColdSession}'s
 * REPLACE twin, and the client half of `SyncCore.seedWatchedSession` (phase 5 S4).
 *
 * Same split, same reason, both sides of the wire: `seedColdSession` refuses to
 * clobber a live transcript, because the session it seeds is spawned and a slow
 * disk read resolving mid-turn would wipe the turn. A watched session spawns
 * nothing — its `.jsonl` is the only writer, and the refetch this serves fires
 * BECAUSE that file grew — so filling-only would freeze the transcript at its
 * first read.
 *
 * Both sides apply {@link applyWatchedContent}, so canonical and this replica
 * derive the same todos / sentFiles / dismissal from the same transcript, which is
 * what keeps the hydration-parity e2e true.
 *
 * A no-op for an unknown id: the refetch is async, and a `session:removed` may
 * have landed while it was in flight (F7 — a delete must not be re-minted).
 */
export function seedWatchedSession(routingId: string, content: WatchedContent): void {
  const existing = canonical.sessions[routingId]
  if (!existing) return
  commit({
    ...canonical,
    sessions: { ...canonical.sessions, [routingId]: applyWatchedContent(existing, content) }
  })
}

/**
 * Does the replica HOLD this session's transcript — the condition `seedColdSession`
 * reads before it fills? An entry that was cold-evicted since a background fetch
 * began has `seeded: false` and no messages, and a late result must not land on it
 * (R1): it would resurrect a bucket or a status line on a stripped entry.
 */
function holdsOwnTranscript(session: CanonicalSessionState | undefined): boolean {
  return !!session && session.seeded && session.messages.length > 0
}

/**
 * Fill ONE subagent transcript bucket from the background load (ADR-102 Arc 2) —
 * the only writer of `subagentMessages` besides the reducer and the cold seed.
 *
 * Fill-only: a bucket that already holds anything (a live agent streaming into it,
 * an earlier fetch) is left alone, which is also what keeps a running agent's events
 * from being overwritten by the older run read from disk. A no-op for an unknown
 * session, an entry that does not hold its transcript (R1), or an empty read.
 * Returns whether the bucket was written.
 */
export function fillSubagentBucket(
  routingId: string,
  toolUseId: string,
  messages: CanonicalSessionState['messages']
): boolean {
  const existing = canonical.sessions[routingId]
  if (!existing || !holdsOwnTranscript(existing) || messages.length === 0) return false
  if ((existing.subagentMessages[toolUseId]?.length ?? 0) > 0) return false
  commit({
    ...canonical,
    sessions: {
      ...canonical.sessions,
      [routingId]: {
        ...existing,
        subagentMessages: { ...existing.subagentMessages, [toolUseId]: messages }
      }
    }
  })
  return true
}

/**
 * Land the status line the content-first load deferred (ADR-102 Arc 2). A REPLACE,
 * not a fill (R3): a re-opened session still shows the figures it had, and the fresh
 * ones supersede them. Dropped for a LIVE session — it seeds and accumulates its own
 * figures, subagent spend included, and a disk reading from before the resume would
 * rewind them — and for an entry that does not hold its transcript (R1).
 * Returns whether it was written.
 */
export function replaceStatusLine(
  routingId: string,
  statusLine: NonNullable<CanonicalSessionState['statusLine']>
): boolean {
  const existing = canonical.sessions[routingId]
  if (!existing || !holdsOwnTranscript(existing)) return false
  if (existing.sdkActive || existing.status.state === 'running') return false
  commit({
    ...canonical,
    sessions: { ...canonical.sessions, [routingId]: { ...existing, statusLine } }
  })
  return true
}

/**
 * Write a session's replicated fields from a LOCAL origin — a session created
 * before it has spawned (so no `session:created` exists yet and the engine/model
 * pick lives nowhere else), a fork seeded from its parent, a conversation
 * cleared, or an sdk-active flag the UI flips itself.
 *
 * Every one of these is a value that an event WOULD carry if there were an event;
 * routing them through canonical is what keeps the next projection from reverting
 * them to `emptySession()` defaults. `create: false` makes the call a no-op for an
 * unknown id, matching the store's `updateSession` contract.
 */
export function patchLocalSession(
  routingId: string,
  patch: Partial<CanonicalSessionState>,
  options: { create?: boolean } = {}
): void {
  const existing = canonical.sessions[routingId]
  if (!existing && !options.create) return
  // A session that appears here FIRST, before any event, is this client's own —
  // see {@link locallyCreated} for why that has to be recorded, not inferred.
  if (!existing) locallyCreated.add(routingId)
  const base = existing ?? emptySession(routingId, patch.cwd ?? '')
  commit({
    ...canonical,
    sessions: { ...canonical.sessions, [routingId]: { ...base, ...patch, routingId } }
  })
}

/** Drop sessions from the replica (explicit delete / empty-session cleanup). */
export function dropLocalSessions(routingIds: readonly string[]): void {
  let sessions = canonical.sessions
  for (const id of routingIds) {
    locallyCreated.delete(id)
    if (!sessions[id]) continue
    if (sessions === canonical.sessions) sessions = { ...sessions }
    delete sessions[id]
  }
  if (sessions === canonical.sessions) return
  commit({ ...canonical, sessions })
}

/**
 * Strip the heavy arrays of cold sessions — the renderer's heap bound (Opus B).
 *
 * Applied to the REPLICA rather than to the store, because a store-side strip
 * would be undone by the next projection. This is a per-client cache decision,
 * the mirror of the host's `SyncCore.evictTranscript` (`docs/architecture/
 * sync-channels.md` §Eviction) — neither is an event, so neither reaches the
 * other — and the entry keeps `seeded: false` so a later re-select re-hydrates
 * through {@link seedColdSession} instead of being treated as complete.
 */
export function evictLocalSessions(routingIds: readonly string[]): void {
  let sessions = canonical.sessions
  for (const id of routingIds) {
    const session = sessions[id]
    if (!session) continue
    if (sessions === canonical.sessions) sessions = { ...sessions }
    sessions[id] = {
      ...session,
      messages: [],
      itemStreams: {},
      itemStreamRevision: 0,
      subagentMessages: {},
      seeded: false
    }
  }
  if (sessions === canonical.sessions) return
  commit({ ...canonical, sessions })
}

/**
 * Seed app-level replicated state from the desktop's own boot read of
 * `~/.claude/ui/` (`hydrateConfigFromDisk`).
 *
 * Not a competing source of truth: `services/sync-seed.ts` seeds canonical on the
 * host from the SAME files at the same point in boot, so whichever lands second
 * writes equal values. It exists because the desktop reads those files
 * synchronously-ish at startup and must have a theme and a sidebar before the
 * port's first `sync-full` arrives — without it, boot would flash defaults.
 */
export function seedLocalApp(patch: Partial<Omit<CanonicalState, 'sessions'>>): void {
  commit({ ...canonical, ...patch })
}

/**
 * Apply a registry-config change locally (pins / titles / hidden / recents /
 * sessionEngines / worktree map / settings).
 *
 * These are client-ORIGINATED writes that persist through
 * `config:save-sessions` / `config:save-settings` and come back as a
 * `config:*-changed` echo, which since 4c reaches the saver too. The echo is a
 * whole-config REPLACE, so applying it here first is idempotent — and it is what
 * keeps the sidebar from lagging a round trip behind the click on a phone.
 */
export function patchLocalApp(patch: Partial<Omit<CanonicalState, 'sessions'>>): void {
  commit({ ...canonical, ...patch })
}

/** Test seam — production hydrates exactly once per page. */
export function resetReplicaForTests(): void {
  cancelPendingProjection()
  canonical = emptyCanonicalState()
  projected = canonical
  locallyCreated.clear()
  rekeyed.clear()
  observers.clear()
  rewatch = null
  if (rewatchTimer !== null) {
    clearTimeout(rewatchTimer)
    rewatchTimer = null
  }
  stopReplica()
}

// ---------------------------------------------------------------------------
// Projection
// ---------------------------------------------------------------------------

/** A session id move the reducer just performed — see {@link pendingRekeyFor}. */
interface Rekey {
  oldId: string
  newId: string
}

interface CommitOptions {
  /** Write every sealed field, skipping the identity diff (hydration). */
  force?: boolean
  /** Resolved per-client selection (hydration only — never derived from canonical). */
  activeSessionId?: string | null
  rekey?: Rekey | null
  /** A `session:removed` id — the one drop that may clear the selection. */
  removed?: string | null
}

/**
 * Fold `next` into canonical and project it now. A pending item-stream projection
 * is subsumed: the diff runs from what the store last showed, so the event lands
 * on top of every append folded before it, in one `set()`.
 */
function commit(next: CanonicalState, options: CommitOptions = {}): void {
  canonical = next
  project(options)
}

function project(options: CommitOptions = {}): void {
  cancelPendingProjection()
  const prev = projected
  const next = canonical
  projected = next
  if (prev === next && !options.force && options.activeSessionId === undefined) return
  useSessionStore.setState((state) => buildPatch(state, prev, next, options))
}

// --- Item-stream batching ---------------------------------------------------
//
// A fast engine delivers a delta per token, and a store commit per delta re-renders
// the streaming bubble (and re-parses its markdown) per token. Appends are still
// FOLDED one by one and in order — offsets and generations have to see every frame,
// and an event arriving in between has to apply on top of the latest text — but the
// store is written at most once per animation frame. A hidden page gets no frames,
// so a timer bounds the wait.

/** Bound on a pending projection when no animation frame comes (a hidden tab). */
const STREAM_PROJECTION_FALLBACK_MS = 100

let pendingRaf: number | null = null
let pendingTimer: ReturnType<typeof setTimeout> | null = null

function commitDeferred(next: CanonicalState): void {
  canonical = next
  if (pendingTimer !== null) return
  pendingTimer = setTimeout(flushReplicaProjection, STREAM_PROJECTION_FALLBACK_MS)
  if (typeof requestAnimationFrame === 'function') {
    pendingRaf = requestAnimationFrame(flushReplicaProjection)
  }
}

function cancelPendingProjection(): void {
  if (pendingTimer !== null) clearTimeout(pendingTimer)
  pendingTimer = null
  if (pendingRaf !== null && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(pendingRaf)
  }
  pendingRaf = null
}

/**
 * Project any pending item-stream appends into the store now. A no-op when none
 * are pending. For tests and harnesses that assert on the store synchronously
 * after delivering a frame (`emitSync` calls it).
 */
export function flushReplicaProjection(): void {
  if (pendingTimer === null && projected === canonical) return
  project()
}

function buildPatch(
  state: SessionState,
  prev: CanonicalState,
  next: CanonicalState,
  options: CommitOptions
): Partial<SessionState> {
  const force = options.force === true
  const patch: Partial<SessionState> = {}

  if (options.activeSessionId !== undefined) patch.activeSessionId = options.activeSessionId

  // Selection is per-client view state, so canonical cannot clear it for us — but
  // a session that was explicitly DELETED is gone for everyone, and leaving this
  // client pointed at it renders EMPTY_SESSION_STATE forever. Handled here rather
  // than in the delete ACTION so a delete driven from a phone lands the same way
  // on the desktop.
  if (
    options.removed &&
    state.activeSessionId === options.removed &&
    patch.activeSessionId === undefined
  ) {
    patch.activeSessionId = null
  }

  // --- app-level ----------------------------------------------------------
  if (force || prev.directories !== next.directories) patch.directories = next.directories
  if (force || prev.recentSessionIds !== next.recentSessionIds) {
    patch.recentSessionIds = next.recentSessionIds
  }
  if (force || prev.pinnedSessionIds !== next.pinnedSessionIds) {
    patch.pinnedSessionIds = next.pinnedSessionIds
  }
  if (force || prev.customTitles !== next.customTitles) patch.customTitles = next.customTitles
  if (force || prev.sessionEngines !== next.sessionEngines)
    patch.sessionEngines = next.sessionEngines
  if (force || prev.sessionLinks !== next.sessionLinks) patch.sessionLinks = next.sessionLinks
  if (force || prev.sessionRefs !== next.sessionRefs) patch.sessionRefs = next.sessionRefs
  if (force || prev.hiddenSessions !== next.hiddenSessions) {
    patch.hiddenSessionIds = next.hiddenSessions
  }
  if (force || prev.hiddenProjects !== next.hiddenProjects) {
    patch.hiddenProjectKeys = next.hiddenProjects
  }
  if (force || prev.worktreeInfoMap !== next.worktreeInfoMap) {
    patch.worktreeInfoMap = next.worktreeInfoMap
  }
  if (force || prev.autoModeDisabledBySettings !== next.autoModeDisabledBySettings) {
    patch.autoModeDisabledBySettings = next.autoModeDisabledBySettings
  }
  if (force || prev.claudeSandbox !== next.claudeSandbox) {
    patch.claudeSandbox = next.claudeSandbox
  }
  if (force || prev.settings !== next.settings) {
    const settings: AppSettings = {
      ...DEFAULT_SETTINGS,
      ...(next.settings as Partial<AppSettings>)
    }
    patch.settings = settings
    // Derived, not replicated: the web client never runs `hydrateConfigFromDisk`,
    // so the fields that hydration derives from settings must be derived here too
    // — otherwise a remote-created session spawns without the configured autonomy
    // default (createNewSession reads the INITIATING client's store).
    patch.defaultPermissionMode = AUTONOMY_TO_PERMISSION[settings.defaultAutonomyMode] ?? 'default'
    if (settings.theme !== state.settings.theme) applyTheme(settings.theme)
  }

  // --- per session --------------------------------------------------------
  const rekey = options.rekey ?? null
  // The pill's worktree is the explicit entry, else the linked worktree the session's cwd is in
  // (a marker on the directory listing), so a listing change re-projects too.
  const worktreesMoved =
    force || prev.worktreeInfoMap !== next.worktreeInfoMap || prev.directories !== next.directories
  if (force || prev.sessions !== next.sessions || worktreesMoved || rekey) {
    let changed = false
    const sessions: Record<string, PerSessionState> = { ...state.sessions }
    // A rekey carries the OLD entry's view state to the new key and retires the
    // old one — without this the store would hold both ids and split-brain the
    // session (the bug the deleted `rekeySession` action existed to avoid).
    if (rekey && sessions[rekey.oldId]) {
      // The fork has materialised (the engine reported ITS OWN id): the next spawn resumes that
      // session, so the pointer at the source ends here. Not when the engine reported the SOURCE's
      // id (pi does for a rejected fork): nothing materialised, and the next send must fork
      // again rather than resume the source in place. A first spawn that failed before any id
      // never reaches this line and also still forks.
      const resident = sessions[rekey.oldId]
      const unforked = resident.forkOrigin?.sourceSessionId === rekey.newId
      sessions[rekey.newId] = unforked ? resident : { ...resident, forkOrigin: null }
      delete sessions[rekey.oldId]
      changed = true
      if (state.activeSessionId === rekey.oldId) patch.activeSessionId = rekey.newId
    }
    for (const [id, c] of Object.entries(next.sessions)) {
      const resident = sessions[id]
      // Computed only when the cheap checks pass, and compared by value: a listing refresh must
      // not re-project (and so re-render) every resident session whose worktree did not change.
      const worktree = worktreesMoved ? worktreeOf(next, id, c.cwd) : undefined
      const untouched =
        !force &&
        !(rekey && rekey.newId === id) &&
        resident !== undefined &&
        prev.sessions[id] === c &&
        (!worktreesMoved || sameWorktree(resident.worktreeInfo, worktree ?? null))
      if (untouched) continue
      sessions[id] = projectSession(
        resident,
        c,
        worktreesMoved ? worktree : worktreeOf(next, id, c.cwd)
      )
      changed = true
    }
    // Entries canonical HAD and no longer has (an explicit drop, or the retiring
    // half of a rekey). Sessions canonical never knew are left alone: a
    // not-yet-spawned session created by this client is store-only until
    // `createNewSession` seeds it, and dropping those would empty the sidebar.
    for (const id of Object.keys(prev.sessions)) {
      if (next.sessions[id] || !sessions[id]) continue
      delete sessions[id]
      changed = true
    }
    if (changed) patch.sessions = sessions
  }

  return patch
}

/** The worktree a session shows: its recorded entry (wins), else the linked worktree its cwd is in. */
function worktreeOf(next: CanonicalState, id: string, cwd: string): WorktreeInfo | undefined {
  const explicit = next.worktreeInfoMap[id]
  if (explicit) return explicit
  const linked = linkedWorktreeFor(next.directories, cwd)
  return linked ? worktreeInfoFromLinked(linked) : undefined
}

function sameWorktree(a: WorktreeInfo | null, b: WorktreeInfo | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.worktreePath === b.worktreePath &&
    a.worktreeBranch === b.worktreeBranch &&
    a.worktreeName === b.worktreeName &&
    a.originalCwd === b.originalCwd &&
    a.gitRoot === b.gitRoot &&
    a.originalHeadCommit === b.originalHeadCommit &&
    a.createdAt === b.createdAt &&
    a.origin === b.origin
  )
}

/**
 * Overlay one canonical session onto its resident store entry.
 *
 * Only the sealed fields are written (`sealed-fields.ts`); everything else on the
 * entry — draft text and attachments, panel/right-rail state, git panel state,
 * plan/mockup state, error and warning toasts, `isHistorical`, `evicted`,
 * `needsAttention` — is per-client view state the replica must not touch. That
 * split IS the store split ADR-051 asks for; it lives in one function instead of
 * two Zustand stores so the ~200 components that read `useActiveSession(...)` did
 * not all have to change.
 */
function projectSession(
  resident: PerSessionState | undefined,
  c: CanonicalSessionState,
  worktreeInfo: WorktreeInfo | undefined
): PerSessionState {
  const base = resident ?? { ...EMPTY_SESSION_STATE, cwd: c.cwd }
  return {
    ...base,
    ...projectCanonicalFields(c),
    // The per-session mirror of the app-level map (plus the linked-worktree marker of its cwd).
    worktreeInfo: worktreeInfo ?? null
  }
}

/**
 * Every canonical field that has a store field, under its store name: all of them as they
 * are, except the ones named here. `satisfies` is what fails to compile when a canonical
 * field has no store field of that name, or one of another type.
 *
 * - `routingId` is the record key and `seeded` is replica-internal: neither has a store field.
 * - `queue` is the store's `queuedItems`.
 * - Canonical holds `permissionMode`, `effort` and `thinkingMode` as plain strings where the
 *   store has narrower unions; the producers only write the union's values.
 */
function projectCanonicalFields(c: CanonicalSessionState) {
  const {
    routingId: _routingId,
    seeded: _seeded,
    queue,
    permissionMode,
    effort,
    thinkingMode,
    ...same
  } = sessionFields(c)
  return {
    ...same,
    queuedItems: queue,
    permissionMode: permissionMode as PermissionMode,
    effort: effort as PerSessionState['effort'],
    thinkingMode: thinkingMode as PerSessionState['thinkingMode']
  } satisfies Pick<PerSessionState, Exclude<SealedSessionField, 'worktreeInfo'>>
}
