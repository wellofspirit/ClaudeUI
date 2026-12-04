/**
 * @vitest-environment node
 *
 * The process-wide agy activity registry (S6.0; design review M1, M4): claims that last until a
 * REAL exit, the delete lock, eviction of auxiliary holders, the quiesce, and the
 * conversation-changed signal. Handles are plain objects here; `agy-aux.test.ts` drives the same
 * registry through real `AcpConnection`s, the auxiliary host and a live session.
 */
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'
import {
  agyHolders,
  beginAgyDelete,
  claimAgyConversation,
  evictAgyAux,
  isAgyDeleteLocked,
  noteAgyConversationChanged,
  onAgyConversationChanged,
  quiesceAgyConversation,
  reserveAgyConversation,
  resetAgyActivityForTests,
  settlesWithin,
  type AgyProcessHandle,
  type AgyProcessKind
} from '../agy-activity'

const A = '2bcc376d-0000-4000-8000-00000000000a'
const B = '2bcc376d-0000-4000-8000-00000000000b'

interface TestHandle extends AgyProcessHandle {
  exit(): void
  killTree: Mock<() => void>
}

/** A process that exits when told (or, with `exitOnKill`, when its tree is killed). */
function handle(kind: AgyProcessKind, { exitOnKill = true } = {}): TestHandle {
  let exit: () => void = () => {}
  const exited = new Promise<void>((resolve) => {
    exit = resolve
  })
  const killTree = vi.fn((): void => {
    if (exitOnKill) exit()
  })
  return { kind, exited, killTree, exit: () => exit() }
}

/** Let promise reactions run. */
const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

afterEach(() => resetAgyActivityForTests())

describe('claims', () => {
  it('holds a conversation until the process really exits, not before', async () => {
    const live = handle('live')
    const claim = claimAgyConversation(A, live)
    expect('release' in claim).toBe(true)
    expect(agyHolders(A)).toEqual([live])
    await flush()
    expect(agyHolders(A)).toEqual([live])
    live.exit()
    await flush()
    expect(agyHolders(A)).toEqual([])
  })

  it('gives a process that already holds the conversation its claim back', () => {
    const aux = handle('aux')
    const first = claimAgyConversation(A, aux)
    const second = claimAgyConversation(A, aux)
    expect(second).toEqual(first)
    expect(agyHolders(A)).toHaveLength(1)
  })

  it('releases early on request, once, without touching another holder', () => {
    const one = handle('aux')
    const two = handle('live')
    const claim = claimAgyConversation(A, one)
    claimAgyConversation(A, two)
    if (!('release' in claim)) throw new Error('refused')
    claim.release()
    claim.release()
    expect(agyHolders(A)).toEqual([two])
  })

  it('refuses an auxiliary claim while a live process holds the conversation (M4)', () => {
    claimAgyConversation(A, handle('live'))
    expect(claimAgyConversation(A, handle('aux'))).toEqual({ refused: 'held-live' })
    // Another conversation is free; a second live process may claim (a respawn of the session).
    expect('release' in claimAgyConversation(B, handle('aux'))).toBe(true)
    expect('release' in claimAgyConversation(A, handle('live'))).toBe(true)
  })

  it('lets a live claim in beside an auxiliary holder (the live start evicts it)', () => {
    const aux = handle('aux')
    claimAgyConversation(A, aux)
    expect('release' in claimAgyConversation(A, handle('live'))).toBe(true)
    expect(agyHolders(A, ['aux'])).toEqual([aux])
  })
})

describe('the delete lock (M1)', () => {
  it('refuses every claim of a locked conversation, live or auxiliary, until released', () => {
    const release = beginAgyDelete(A)
    expect(isAgyDeleteLocked(A)).toBe(true)
    expect(isAgyDeleteLocked(B)).toBe(false)
    expect(claimAgyConversation(A, handle('live'))).toEqual({ refused: 'deleting' })
    expect(claimAgyConversation(A, handle('aux'))).toEqual({ refused: 'deleting' })
    release()
    release()
    expect(isAgyDeleteLocked(A)).toBe(false)
    expect('release' in claimAgyConversation(A, handle('live'))).toBe(true)
  })

  it('refuses a second delete of the same conversation while the first holds the lock', () => {
    beginAgyDelete(A)
    expect(() => beginAgyDelete(A)).toThrow(/already being deleted/)
  })
})

describe('evict (M4)', () => {
  it('ends every auxiliary holder through its evict and leaves live holders alone', async () => {
    const aux = handle('aux')
    const evict = vi.fn(async () => {
      aux.exit()
      return true
    })
    aux.evict = evict
    const live = handle('live')
    claimAgyConversation(A, aux)
    claimAgyConversation(A, live)
    expect(await evictAgyAux(A)).toBe(true)
    expect(evict).toHaveBeenCalledTimes(1)
    expect(live.killTree).not.toHaveBeenCalled()
  })

  it('is false when a holder did not exit in its bound, and never rejects', async () => {
    const stuck = handle('aux')
    stuck.evict = async () => false
    const broken = handle('aux')
    broken.evict = () => Promise.reject(new Error('boom'))
    claimAgyConversation(A, stuck)
    expect(await evictAgyAux(A)).toBe(false)
    claimAgyConversation(B, broken)
    expect(await evictAgyAux(B)).toBe(false)
  })

  it('is true at once when no auxiliary process holds the conversation', async () => {
    expect(await evictAgyAux(A)).toBe(true)
  })
})

describe('quiesce (M1)', () => {
  it('SIGKILLs every holder, live and auxiliary, and waits for their real exits', async () => {
    const live = handle('live')
    const aux = handle('aux')
    // The auxiliary process first: once a live one holds it, an auxiliary claim is refused.
    claimAgyConversation(A, aux)
    claimAgyConversation(A, live)
    expect(agyHolders(A)).toHaveLength(2)
    expect(await quiesceAgyConversation(A, { timeoutMs: 1000 })).toBe(true)
    expect(live.killTree).toHaveBeenCalledTimes(1)
    expect(aux.killTree).toHaveBeenCalledTimes(1)
  })

  it('ends a holder EOF first through its `end` when it has one (m-1), never its immediate kill', async () => {
    const live = handle('live')
    const end = vi.fn((): void => live.exit())
    live.end = end
    claimAgyConversation(A, live)
    expect(await quiesceAgyConversation(A, { timeoutMs: 1000 })).toBe(true)
    expect(end).toHaveBeenCalledTimes(1)
    expect(live.killTree).not.toHaveBeenCalled()
  })

  it('is false at the bound when a holder is still running after the kill', async () => {
    const stubborn = handle('live', { exitOnKill: false })
    claimAgyConversation(A, stubborn)
    const started = Date.now()
    expect(await quiesceAgyConversation(A, { timeoutMs: 80 })).toBe(false)
    expect(Date.now() - started).toBeGreaterThanOrEqual(70)
    expect(stubborn.killTree).toHaveBeenCalledTimes(1)
    // Still held: it has not exited.
    expect(agyHolders(A)).toEqual([stubborn])
  })

  it('is true when nothing holds the conversation', async () => {
    expect(await quiesceAgyConversation(A, { timeoutMs: 10 })).toBe(true)
  })
})

describe('changes and helpers', () => {
  it('tells every listener which conversation changed, and stops after unsubscribe', () => {
    const seen: Array<string | undefined> = []
    const off = onAgyConversationChanged((id) => seen.push(id))
    onAgyConversationChanged(() => {
      throw new Error('a broken listener')
    })
    noteAgyConversationChanged(A)
    noteAgyConversationChanged()
    off()
    noteAgyConversationChanged(B)
    expect(seen).toEqual([A, undefined])
  })

  it('settlesWithin reports a settle (even a rejection) inside the bound, else false', async () => {
    expect(await settlesWithin(Promise.resolve(), 50)).toBe(true)
    expect(await settlesWithin(Promise.reject(new Error('x')), 50)).toBe(true)
    expect(await settlesWithin(new Promise(() => {}), 20)).toBe(false)
  })
})

describe('reservations: check and claim atomic across a live start (Part C review, minor 5)', () => {
  function reserve(id: string) {
    const reserved = reserveAgyConversation(id)
    if ('refused' in reserved) throw new Error('refused')
    return reserved
  }

  it('is refused while a delete holds the lock', () => {
    const release = beginAgyDelete(A)
    expect(reserveAgyConversation(A)).toEqual({ refused: 'deleting' })
    release()
    expect('land' in reserveAgyConversation(A)).toBe(true)
  })

  it('reserve, lock, land: the quiesce waits for the landing, then ends the process that landed', async () => {
    const reservation = reserve(A)
    beginAgyDelete(A)
    let settled: boolean | null = null
    const quiesce = quiesceAgyConversation(A, { timeoutMs: 2000 }).then((ok) => (settled = ok))
    await flush()
    expect(settled).toBeNull()
    const live = handle('live')
    const end = vi.fn((): void => live.exit())
    live.end = end
    // Lands under the lock: never refused, the delete is waiting for it.
    reservation.land(live)
    expect(agyHolders(A)).toEqual([live])
    await quiesce
    expect(settled).toBe(true)
    expect(end).toHaveBeenCalledTimes(1)
  })

  it('reserve, lock, cancel: the quiesce goes on without it', async () => {
    const reservation = reserve(A)
    beginAgyDelete(A)
    const quiesce = quiesceAgyConversation(A, { timeoutMs: 2000 })
    reservation.cancel()
    reservation.cancel()
    expect(await quiesce).toBe(true)
  })

  it('reserve, lock, never landed: the quiesce is false at its bound', async () => {
    reserve(A)
    beginAgyDelete(A)
    expect(await quiesceAgyConversation(A, { timeoutMs: 60 })).toBe(false)
  })

  it('waits for every pending reservation of the conversation, and only that conversation’s', async () => {
    const first = reserve(A)
    const second = reserve(A)
    const other = reserve(B)
    beginAgyDelete(A)
    let settled: boolean | null = null
    const quiesce = quiesceAgyConversation(A, { timeoutMs: 2000 }).then((ok) => (settled = ok))
    first.cancel()
    await flush()
    expect(settled).toBeNull()
    second.cancel()
    await quiesce
    expect(settled).toBe(true)
    other.cancel()
  })

  it('a landing after the reservation was dropped is an ordinary claim: refused under the lock', () => {
    const reservation = reserve(A)
    reservation.cancel()
    beginAgyDelete(A)
    expect(() => reservation.land(handle('live'))).toThrow(/being deleted/)
    expect(agyHolders(A)).toEqual([])
  })

  it('a lock taken after the landing finds the holder at once (nothing pending)', async () => {
    const reservation = reserve(A)
    const live = handle('live')
    reservation.land(live)
    reservation.cancel()
    beginAgyDelete(A)
    expect(await quiesceAgyConversation(A, { timeoutMs: 1000 })).toBe(true)
    expect(live.killTree).toHaveBeenCalledTimes(1)
  })
})
