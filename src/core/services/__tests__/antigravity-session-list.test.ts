/**
 * @vitest-environment node
 *
 * Antigravity's session list and cold load (S6 Parts A and B), with the auxiliary agy host
 * stood in for (a scripted job API), except the "load through the real host" block, which runs
 * the real `AgyAuxHost` over S1's in-memory fake agent. Never the real agy.
 *
 *  - The list: agy's rows mapped (a scrubbed capture 07 answer), the cached listing served at
 *    once, one refresh at a time, the throttle, the back-off, when a refresh may start agy (the
 *    first listing, a change to a conversation not listed, an explicit refresh, a stale or dirty
 *    interaction; S6 P-X3) and when it only marks the list dirty (a turn's end in a listed
 *    conversation its live process still holds: review MAJOR 2) or rides a reader that is up;
 *    signed out; not installed; the change listener; the delete's hooks (the row drops, a
 *    tombstone keeps a stale listing from bringing it back); a reader ended under a list job.
 *  - The load: the neutral cwd and no extra list (M5), `session/load` and never `session/close`,
 *    the trailing updates, the session-id filter, `-32002`/deleting (empty) and every other
 *    failure thrown with its reason (review MAJOR 3, one retry when the reader was ended), the
 *    reuse of a recent read and canonical's copy for a live-held conversation (review MAJOR 4),
 *    the catalog fed from the answer (minor 4), the safety rules wired.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const mocks = vi.hoisted(() => ({
  available: vi.fn(() => true),
  dispatchedCosts: vi.fn((): unknown[] => []),
  sessionMeta: vi.fn((_id: string): unknown => undefined),
  agyMeta: vi.fn((_id: string): unknown => undefined),
  isTarget: vi.fn((_id: string) => false),
  killTreeNow: vi.fn(),
  signedIn: vi.fn(),
  signedOut: vi.fn(),
  authMethods: vi.fn(),
  catalog: vi.fn(),
  warn: vi.fn(),
  canonical: { sessions: {} as Record<string, unknown> }
}))
vi.mock('../logger', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: mocks.warn,
    error: vi.fn(),
    isEnabled: () => false
  }
}))
vi.mock('../persisted-sessions-dir', () => ({
  PERSISTED_SESSIONS_DIR: '/claudeui-test/persisted-sessions'
}))
vi.mock('../db', () => ({
  dispatchedCostsByRouting: mocks.dispatchedCosts,
  getSessionMeta: mocks.sessionMeta,
  getAgyConversationMeta: mocks.agyMeta
}))
vi.mock('../dispatch-target-ledger', () => ({ isDispatchTargetSession: mocks.isTarget }))
vi.mock('../../antigravity/agy-locate', () => ({
  agyBinaryAvailable: mocks.available,
  locateAgy: () => null
}))
vi.mock('../../antigravity/agy-probe', () => ({
  noteAgySignedIn: mocks.signedIn,
  noteAgySignedOut: mocks.signedOut,
  noteAgyAuthMethods: mocks.authMethods
}))
vi.mock('../../antigravity/model-discovery', () => ({
  noteAgyCatalogFromSession: mocks.catalog
}))
vi.mock('../sync-host', () => ({
  syncCore: { getCanonicalState: () => mocks.canonical },
  emitEvent: vi.fn(),
  addExtraSink: vi.fn(),
  removeExtraSink: vi.fn(),
  extraSinks: () => new Set()
}))
vi.mock('../../harness/resolve', () => ({
  harnessUnavailableMessage: () => 'Antigravity was not found',
  harnessRevision: () => 'r1',
  onHarnessChanged: () => () => {},
  resolveHarness: vi.fn(),
  harnessAvailable: vi.fn(() => false)
}))
// The process-table reads S6.0's kill path makes, stood in for (fake pids are no real process).
vi.mock('../../acp/kill-tree', () => ({
  killTreeNow: mocks.killTreeNow,
  readProcessTable: async () => [],
  treeFromTable: (pid: number, leadsGroup: boolean) => ({ pid, leadsGroup, members: [] }),
  mergeSnapshots: (_earlier: unknown, later: unknown) => later,
  stopProcess: () => {},
  killVerified: (snapshot: { pid: number; leadsGroup: boolean }, agentAlive: boolean) => {
    if (agentAlive) mocks.killTreeNow(snapshot.pid, snapshot.leadsGroup)
  }
}))
vi.mock('../process-tree', () => ({ killProcessTree: vi.fn() }))

import {
  __resetAgySessionListForTests,
  __setAgyAuxHostForTests,
  AGY_SIGN_IN_TO_LIST,
  AGY_SIGN_IN_TO_READ,
  agyRowCwd,
  agySessionListProblem,
  findListedAgySession,
  forgetAgySession,
  LIVE_EXIT_WAIT_MS,
  listAgySessionsGlobal,
  LOAD_CACHE_MAX,
  LOAD_CACHE_TTL_MS,
  loadAntigravitySessionHistory,
  MAX_BACKOFF_MS,
  MAX_LIST_PAGES,
  onAgySessionListChanged,
  REFRESH_MIN_INTERVAL_MS,
  refreshAgySessionList,
  REPLAY_QUIET_MS,
  STALE_LISTING_MS,
  TOMBSTONE_TTL_MS,
  toAgySessionInfos
} from '../antigravity-session-list'
import {
  AGY_AUX_TIMEOUT_MS,
  AgyAuxError,
  AgyAuxHost,
  type AgyAuxJobApi,
  type AgyAuxRunOptions
} from '../../antigravity/agy-aux'
import {
  claimAgyConversation,
  noteAgyConversationChanged,
  resetAgyActivityForTests
} from '../../antigravity/agy-activity'
import { agyDataDirs } from '../../antigravity/agy-data-dirs'
import { AgyHostedRecords } from '../../antigravity/agy-hosted-records'
import type { AgyGateLaunch, AgySessionGate } from '../../antigravity/agy-gate'
import { AcpRpcError, type AcpConnection } from '../../acp/AcpConnection'
import type { AcpListSessionsResponse, AcpSessionUpdate } from '../../acp/acp-protocol'
import type { AcpSessionUpdateListener } from '../../acp/AcpClient'
import {
  connect as connectFake,
  FAKE_PID_BASE,
  FakeChild,
  type FakeAgent
} from '../../acp/__tests__/fake-agent'
import type { HarnessLaunch } from '../../../shared/harness-types'

const NEUTRAL = '/claudeui-test/persisted-sessions'
const ID_A = '2bcc376d-6e8f-4a0f-9d10-ec773486d2c9'
const ID_B = '822b2d02-cf9c-4b5d-986c-6e5bf16a40c3'
const ID_C = '5e8986bb-4452-4d8e-94f0-eef8db6f951c'

/** Capture 07's `session/list` answer, scrubbed (paths only). */
const CAP07_ROWS = [
  {
    sessionId: ID_A,
    cwd: '/work/probe-ws',
    title: 'Create And Read Files',
    updatedAt: '2026-12-02T11:45:07Z'
  },
  {
    sessionId: ID_B,
    cwd: '/work/probe-ws-cancel',
    title: 'Run Sleep Shell Command',
    updatedAt: '2026-12-02T11:45:36Z'
  },
  {
    sessionId: ID_C,
    cwd: '/work/probe-ws-mcp',
    title: 'Call Echo Tool MCP',
    updatedAt: '2026-12-02T11:45:33Z'
  }
]

// ---------------------------------------------------------------------------
// A scripted auxiliary host
// ---------------------------------------------------------------------------

interface ScriptedHost {
  host: { run: ReturnType<typeof vi.fn>; isWarm: ReturnType<typeof vi.fn> }
  api: {
    init: object
    listSessions: ReturnType<typeof vi.fn>
    loadSession: ReturnType<typeof vi.fn>
    newSession: ReturnType<typeof vi.fn>
    onSessionUpdate: (listener: AcpSessionUpdateListener) => () => void
  }
  /** Deliver a `session/update` to the running job's listeners. */
  emit(sessionId: string, update: AcpSessionUpdate): void
  warm: { value: boolean }
  runs: AgyAuxRunOptions[]
}

function scriptedHost(): ScriptedHost {
  const listeners = new Set<AcpSessionUpdateListener>()
  const warm = { value: false }
  const runs: AgyAuxRunOptions[] = []
  const api = {
    init: { authMethods: [{ id: 'oauth-personal', name: 'Log in with Google' }] },
    listSessions: vi.fn(async (): Promise<AcpListSessionsResponse> => ({ sessions: CAP07_ROWS })),
    loadSession: vi.fn(async () => ({})),
    newSession: vi.fn(),
    onSessionUpdate: (listener: AcpSessionUpdateListener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
  }
  const host = {
    run: vi.fn(async (job: (api: AgyAuxJobApi) => Promise<unknown>, opts: AgyAuxRunOptions) => {
      runs.push(opts)
      if (opts.rideOnly && !warm.value) {
        throw new AgyAuxError('cold', 'no reader is running')
      }
      // A job's listeners last as long as the job (as the real job API's do).
      const mine = new Set<AcpSessionUpdateListener>()
      const jobApi = {
        ...api,
        onSessionUpdate: (listener: AcpSessionUpdateListener) => {
          mine.add(listener)
          listeners.add(listener)
          return () => listeners.delete(listener)
        }
      }
      try {
        return await job(jobApi as unknown as AgyAuxJobApi)
      } finally {
        for (const listener of mine) listeners.delete(listener)
      }
    }),
    isWarm: vi.fn(() => warm.value)
  }
  const emit = (sessionId: string, update: AcpSessionUpdate): void => {
    for (const listener of [...listeners]) {
      listener(sessionId, update, { sessionId, update })
    }
  }
  return { host, api, emit, warm, runs }
}

let scripted: ScriptedHost

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  vi.setSystemTime(new Date('2026-12-03T12:00:00Z'))
  __resetAgySessionListForTests()
  resetAgyActivityForTests()
  mocks.available.mockReset().mockReturnValue(true)
  mocks.dispatchedCosts.mockReset().mockReturnValue([])
  mocks.sessionMeta.mockReset().mockReturnValue(undefined)
  mocks.agyMeta.mockReset().mockReturnValue(undefined)
  mocks.isTarget.mockReset().mockReturnValue(false)
  mocks.signedIn.mockReset()
  mocks.signedOut.mockReset()
  mocks.authMethods.mockReset()
  mocks.catalog.mockReset()
  mocks.canonical.sessions = {}
  mocks.warn.mockReset()
  mocks.killTreeNow.mockReset()
  scripted = scriptedHost()
  __setAgyAuxHostForTests(scripted.host as never)
})

afterEach(() => {
  __resetAgySessionListForTests()
  resetAgyActivityForTests()
  vi.useRealTimers()
})

const ids = (rows: readonly { sessionId: string }[]): string[] => rows.map((r) => r.sessionId)

/** A live agy process holding `id` (S6.0's registry), and its exit. */
function liveHolder(id: string): { exit: () => void } {
  let exit: () => void = () => {}
  const exited = new Promise<void>((resolve) => (exit = resolve))
  const claim = claimAgyConversation(id, { kind: 'live', exited, killTree: () => {} })
  if ('refused' in claim) throw new Error('refused')
  return { exit }
}

/** Advance past the throttle so the next refresh may run. */
async function pastThrottle(): Promise<void> {
  await vi.advanceTimersByTimeAsync(REFRESH_MIN_INTERVAL_MS)
}

// ---------------------------------------------------------------------------
// Part A: rows
// ---------------------------------------------------------------------------

describe('toAgySessionInfos', () => {
  it('maps a captured list answer: global rows by cwd, titles, updatedAt, newest first', () => {
    const infos = toAgySessionInfos(CAP07_ROWS)
    expect(ids(infos)).toEqual([ID_B, ID_C, ID_A])
    expect(infos[2]).toEqual({
      sessionId: ID_A,
      cwd: '/work/probe-ws',
      projectKey: '-work-probe-ws',
      title: 'Create And Read Files',
      timestamp: Date.parse('2026-12-02T11:45:07Z'),
      lastActivityAt: Date.parse('2026-12-02T11:45:07Z'),
      aiTitle: null,
      engineId: 'antigravity'
    })
  })

  it('keeps only canonical ids and absolute cwds that are not ClaudeUI’s neutral folder', () => {
    const base = { title: 't', updatedAt: '2026-12-02T11:45:07Z' }
    const infos = toAgySessionInfos([
      { ...base, sessionId: ID_A.toUpperCase(), cwd: '/w' },
      { ...base, sessionId: ID_A.slice(0, 35), cwd: '/w' },
      { ...base, sessionId: '-rf', cwd: '/w' },
      { ...base, sessionId: ID_A, cwd: '' },
      { ...base, sessionId: ID_B, cwd: 'relative/dir' },
      { ...base, sessionId: ID_C, cwd: NEUTRAL },
      { ...base, sessionId: '11111111-1111-4111-8111-111111111111', cwd: '/w' },
      null as never
    ])
    expect(ids(infos)).toEqual(['11111111-1111-4111-8111-111111111111'])
  })

  // agy 1.5.25 on Windows lists a cwd as a URI path (the integration run: "/C:/Users/…/ws").
  it('on Windows a URI-path cwd becomes the drive path; anything else is left as agy wrote it', () => {
    expect(agyRowCwd('/C:/Users/me/ws', 'win32')).toBe('C:\\Users\\me\\ws')
    expect(agyRowCwd('/c:\\Users\\me\\ws', 'win32')).toBe('c:\\Users\\me\\ws')
    expect(agyRowCwd('C:\\Users\\me\\ws', 'win32')).toBe('C:\\Users\\me\\ws')
    expect(agyRowCwd('\\\\server\\share\\ws', 'win32')).toBe('\\\\server\\share\\ws')
    expect(agyRowCwd('/C:', 'win32')).toBe('/C:')
    expect(agyRowCwd('/C:/Users/me/ws', 'linux')).toBe('/C:/Users/me/ws')
    const [info] = toAgySessionInfos(
      [{ sessionId: ID_A, cwd: '/C:/Users/me/ws', title: 't', updatedAt: 'x' }],
      'win32'
    )
    expect(info).toMatchObject({ cwd: 'C:\\Users\\me\\ws', projectKey: 'C--Users-me-ws' })
  })

  it('omits dispatch targets by ledger id, independent of their titles', () => {
    mocks.isTarget.mockImplementation((id) => id === ID_B)
    expect(ids(toAgySessionInfos(CAP07_ROWS))).toEqual([ID_C, ID_A])
  })

  it('an empty title is "Untitled"; an unreadable time is 0', () => {
    const [info] = toAgySessionInfos([{ sessionId: ID_A, cwd: '/w', title: '  ', updatedAt: 'x' }])
    expect(info).toMatchObject({ title: 'Untitled', timestamp: 0, lastActivityAt: 0 })
  })
})

// ---------------------------------------------------------------------------
// Part A: the cached listing
// ---------------------------------------------------------------------------

describe('the cached listing', () => {
  it('answers the cache at once; the first listing of the process may start agy', async () => {
    await expect(listAgySessionsGlobal()).resolves.toEqual([])
    expect(scripted.host.run).toHaveBeenCalledTimes(1)
    expect(scripted.runs[0]).toEqual({ label: 'list', timeoutMs: AGY_AUX_TIMEOUT_MS.list })
    await vi.advanceTimersByTimeAsync(0)
    expect(ids(await listAgySessionsGlobal())).toEqual([ID_B, ID_C, ID_A])
    expect(mocks.signedIn).toHaveBeenCalled()
  })

  it('one refresh at a time: concurrent triggers share it', async () => {
    let release!: () => void
    scripted.api.listSessions.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ sessions: CAP07_ROWS })
        })
    )
    const one = refreshAgySessionList('background')
    const two = refreshAgySessionList('interaction')
    expect(two).toBe(one)
    release()
    expect(ids((await one)!)).toEqual([ID_B, ID_C, ID_A])
    expect(scripted.host.run).toHaveBeenCalledTimes(1)
  })

  it('throttles refreshes to one per REFRESH_MIN_INTERVAL_MS', async () => {
    await refreshAgySessionList('background')
    scripted.warm.value = true
    await expect(refreshAgySessionList('background')).resolves.toBeNull()
    expect(scripted.host.run).toHaveBeenCalledTimes(1)
    await pastThrottle()
    await refreshAgySessionList('background')
    expect(scripted.host.run).toHaveBeenCalledTimes(2)
  })

  it('the poll after the first listing never starts agy: it rides a warm reader, or reads nothing', async () => {
    await refreshAgySessionList('background')
    await pastThrottle()
    // No reader up: no job at all.
    await expect(refreshAgySessionList('background')).resolves.toBeNull()
    expect(scripted.host.run).toHaveBeenCalledTimes(1)
    await pastThrottle()
    scripted.warm.value = true
    await refreshAgySessionList('background')
    expect(scripted.runs[1]).toEqual({
      label: 'list',
      timeoutMs: AGY_AUX_TIMEOUT_MS.list,
      rideOnly: true
    })
  })

  it('a ride that finds the reader gone is not a failure (no back-off)', async () => {
    await refreshAgySessionList('background')
    await pastThrottle()
    scripted.host.isWarm.mockReturnValueOnce(true) // gone between the check and the job
    await expect(refreshAgySessionList('background')).resolves.toBeNull()
    await pastThrottle()
    scripted.warm.value = true
    await refreshAgySessionList('background')
    expect(scripted.host.run).toHaveBeenCalledTimes(3)
  })

  it('an interaction starts agy only for a listing STALE_LISTING_MS old', async () => {
    await refreshAgySessionList('background')
    await pastThrottle()
    await refreshAgySessionList('interaction')
    expect(scripted.host.run).toHaveBeenCalledTimes(1) // fresh, nothing warm: nothing
    await vi.advanceTimersByTimeAsync(STALE_LISTING_MS)
    await listAgySessionsGlobal({ interaction: true })
    await vi.advanceTimersByTimeAsync(0)
    expect(scripted.host.run).toHaveBeenCalledTimes(2)
    expect(scripted.runs[1].rideOnly).toBeUndefined()
  })

  it('a conversation change lists at once (may start agy), and one held back by the throttle runs when it allows', async () => {
    await refreshAgySessionList('background')
    await pastThrottle()
    noteAgyConversationChanged(ID_A)
    await vi.advanceTimersByTimeAsync(0)
    expect(scripted.host.run).toHaveBeenCalledTimes(2)
    expect(scripted.runs[1].rideOnly).toBeUndefined()
    // A second change inside the throttle window: deferred, not dropped.
    noteAgyConversationChanged(ID_A)
    await vi.advanceTimersByTimeAsync(0)
    expect(scripted.host.run).toHaveBeenCalledTimes(2)
    await pastThrottle()
    expect(scripted.host.run).toHaveBeenCalledTimes(3)
    expect(scripted.runs[2].rideOnly).toBeUndefined()
    // Clean now: nothing more is scheduled.
    await vi.advanceTimersByTimeAsync(REFRESH_MIN_INTERVAL_MS * 3)
    expect(scripted.host.run).toHaveBeenCalledTimes(3)
  })

  it('a change during a running listing is listed again after it', async () => {
    let release!: () => void
    scripted.api.listSessions.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ sessions: [] })
        })
    )
    const first = refreshAgySessionList('background')
    noteAgyConversationChanged(ID_A)
    release()
    await first
    await pastThrottle()
    expect(scripted.host.run).toHaveBeenCalledTimes(2)
  })

  it('a turn’s end in a listed conversation its live process holds only marks the list dirty (MAJOR 2)', async () => {
    await refreshAgySessionList('background')
    const live = liveHolder(ID_A)
    await pastThrottle()
    noteAgyConversationChanged(ID_A)
    await vi.advanceTimersByTimeAsync(0)
    expect(scripted.host.run).toHaveBeenCalledTimes(1) // nothing warm to ride: no job
    // Turn after turn: still nothing, not even once the throttle allows.
    noteAgyConversationChanged(ID_A)
    await vi.advanceTimersByTimeAsync(REFRESH_MIN_INTERVAL_MS * 3)
    expect(scripted.host.run).toHaveBeenCalledTimes(1)
    // A reader that is up is ridden.
    scripted.warm.value = true
    noteAgyConversationChanged(ID_A)
    await vi.advanceTimersByTimeAsync(0)
    expect(scripted.runs[1]).toMatchObject({ rideOnly: true })
    scripted.warm.value = false
    noteAgyConversationChanged(ID_A)
    await pastThrottle()
    // Once the live process has exited, its changes are listed (and may start agy).
    live.exit()
    await vi.advanceTimersByTimeAsync(0)
    expect(scripted.host.run).toHaveBeenCalledTimes(3)
    expect(scripted.runs[2].rideOnly).toBeUndefined()
  })

  it('a dirty list is listed on the next interaction (may start agy)', async () => {
    await refreshAgySessionList('background')
    liveHolder(ID_A)
    await pastThrottle()
    noteAgyConversationChanged(ID_A)
    await refreshAgySessionList('interaction')
    expect(scripted.host.run).toHaveBeenCalledTimes(2)
    expect(scripted.runs[1].rideOnly).toBeUndefined()
  })

  it('a change to a conversation the list has not seen may start agy once; a deleted one does not', async () => {
    await refreshAgySessionList('background')
    await pastThrottle()
    const fresh = '11111111-1111-4111-8111-111111111111'
    liveHolder(fresh)
    noteAgyConversationChanged(fresh)
    await vi.advanceTimersByTimeAsync(0)
    expect(scripted.host.run).toHaveBeenCalledTimes(2)
    await pastThrottle()
    forgetAgySession(ID_B)
    noteAgyConversationChanged(ID_B)
    await vi.advanceTimersByTimeAsync(REFRESH_MIN_INTERVAL_MS * 2)
    expect(scripted.host.run).toHaveBeenCalledTimes(2)
  })

  it('a reader ended under a list job is tried again at once (minor 2); the sign-in methods are kept', async () => {
    let calls = 0
    scripted.host.run.mockImplementation(
      async (job: (api: AgyAuxJobApi) => Promise<unknown>, opts: AgyAuxRunOptions) => {
        scripted.runs.push(opts)
        if (++calls === 1) throw new AgyAuxError('evicted', 'the Antigravity install changed')
        return job(scripted.api as unknown as AgyAuxJobApi)
      }
    )
    expect(ids((await refreshAgySessionList('background'))!)).toEqual([ID_B, ID_C, ID_A])
    expect(scripted.host.run).toHaveBeenCalledTimes(2)
    expect(mocks.authMethods).toHaveBeenCalledWith([
      { id: 'oauth-personal', name: 'Log in with Google' }
    ])
    // Listed: the poll does not start agy again for a "first listing".
    await pastThrottle()
    await refreshAgySessionList('background')
    expect(scripted.host.run).toHaveBeenCalledTimes(2)
  })

  it('backs off exponentially after failures, up to MAX_BACKOFF_MS; a success resets it', async () => {
    scripted.api.listSessions.mockRejectedValue(new Error('boom'))
    await refreshAgySessionList('background')
    expect(agySessionListProblem()).toBe('boom')
    // failures=1 → 40 s. The back-off holds an explicit refresh too (it skips only the throttle).
    await pastThrottle()
    await expect(refreshAgySessionList('explicit')).resolves.toBeNull()
    expect(scripted.host.run).toHaveBeenCalledTimes(1)
    await pastThrottle()
    await refreshAgySessionList('explicit')
    expect(scripted.host.run).toHaveBeenCalledTimes(2)
    // failures=2 → 80 s from now
    await vi.advanceTimersByTimeAsync(79_000)
    await refreshAgySessionList('background')
    expect(scripted.host.run).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1_000)
    await refreshAgySessionList('background')
    expect(scripted.host.run).toHaveBeenCalledTimes(3)
    for (let i = 0; i < 10; i++) {
      await vi.advanceTimersByTimeAsync(MAX_BACKOFF_MS)
      await refreshAgySessionList('background')
    }
    const before = scripted.host.run.mock.calls.length
    await vi.advanceTimersByTimeAsync(MAX_BACKOFF_MS - 1_000)
    await refreshAgySessionList('background')
    expect(scripted.host.run.mock.calls.length).toBe(before)
    await vi.advanceTimersByTimeAsync(1_000)
    scripted.api.listSessions.mockResolvedValue({ sessions: CAP07_ROWS })
    await refreshAgySessionList('background')
    expect(scripted.host.run.mock.calls.length).toBe(before + 1)
    expect(agySessionListProblem()).toBeNull()
    await pastThrottle()
    scripted.warm.value = true
    await refreshAgySessionList('background')
    expect(scripted.host.run.mock.calls.length).toBe(before + 2)
  })

  it('a gate that cannot start is said at warn, and backs off', async () => {
    scripted.host.run.mockRejectedValueOnce(
      new AgyAuxError('gate', 'ClaudeUI cannot read Antigravity conversations: no Node runtime')
    )
    await refreshAgySessionList('background')
    expect(mocks.warn).toHaveBeenCalledWith(
      'AntigravitySessionList',
      expect.stringContaining('no Node runtime')
    )
    await pastThrottle()
    await refreshAgySessionList('background')
    expect(scripted.host.run).toHaveBeenCalledTimes(1)
  })

  it('signed out: keeps the last listing, tells the sign-in state, no back-off, and the poll does not respawn agy', async () => {
    await refreshAgySessionList('background')
    await pastThrottle()
    scripted.api.listSessions.mockRejectedValue(new AcpRpcError(-32000, 'Authentication required'))
    await refreshAgySessionList('explicit')
    expect(mocks.signedOut).toHaveBeenCalledWith('Authentication required')
    expect(agySessionListProblem()).toBe(AGY_SIGN_IN_TO_LIST)
    expect(ids(await listAgySessionsGlobal())).toEqual([ID_B, ID_C, ID_A])
    // No back-off: an explicit or changed refresh right after the throttle runs.
    await pastThrottle()
    await refreshAgySessionList('background')
    expect(scripted.host.run).toHaveBeenCalledTimes(2) // counted as a listing: no spawn
    noteAgyConversationChanged()
    await vi.advanceTimersByTimeAsync(0)
    expect(scripted.host.run).toHaveBeenCalledTimes(3)
  })

  it('signed out on the very first listing: the poll does not respawn agy for it', async () => {
    scripted.api.listSessions.mockRejectedValue(new AcpRpcError(-32000, 'Authentication required'))
    await refreshAgySessionList('background')
    await pastThrottle()
    await refreshAgySessionList('background')
    expect(scripted.host.run).toHaveBeenCalledTimes(1)
    await expect(listAgySessionsGlobal()).resolves.toEqual([])
  })

  it('agy not installed: [] and nothing spawned; a listing it had is dropped, and listeners told', async () => {
    const changed = vi.fn()
    onAgySessionListChanged(changed)
    await refreshAgySessionList('background')
    expect(changed).toHaveBeenCalledTimes(1)
    mocks.available.mockReturnValue(false)
    await expect(listAgySessionsGlobal()).resolves.toEqual([])
    expect(changed).toHaveBeenCalledTimes(2)
    await pastThrottle()
    await expect(refreshAgySessionList('explicit')).resolves.toBeNull()
    expect(scripted.host.run).toHaveBeenCalledTimes(1)
    // Installed again: the next listing is a first one.
    mocks.available.mockReturnValue(true)
    await listAgySessionsGlobal()
    expect(scripted.host.run).toHaveBeenCalledTimes(2)
  })

  it('a not-installed answer from the host drops the listing too', async () => {
    await refreshAgySessionList('background')
    await pastThrottle()
    scripted.host.run.mockRejectedValueOnce(new AgyAuxError('not-installed', 'not found'))
    await refreshAgySessionList('explicit')
    await expect(listAgySessionsGlobal()).resolves.toEqual([])
  })

  it('tells the listeners once per change, not when a listing is the same', async () => {
    const changed = vi.fn()
    onAgySessionListChanged(changed)
    await refreshAgySessionList('explicit')
    await refreshAgySessionList('explicit')
    expect(changed).toHaveBeenCalledTimes(1)
    scripted.api.listSessions.mockResolvedValue({ sessions: CAP07_ROWS.slice(0, 1) })
    await refreshAgySessionList('explicit')
    expect(changed).toHaveBeenCalledTimes(2)
  })

  it('follows nextCursor (deduped, bounded); an answer without a list is a failure', async () => {
    scripted.api.listSessions
      .mockResolvedValueOnce({ sessions: [CAP07_ROWS[0]], nextCursor: 'p2' })
      .mockResolvedValueOnce({ sessions: [CAP07_ROWS[0], CAP07_ROWS[1]], nextCursor: 'p3' })
      .mockResolvedValueOnce({ sessions: [CAP07_ROWS[2]] })
    expect(ids((await refreshAgySessionList('explicit'))!)).toEqual([ID_B, ID_C, ID_A])
    expect(scripted.api.listSessions.mock.calls.map((c) => c[0])).toEqual([
      {},
      { cursor: 'p2' },
      { cursor: 'p3' }
    ])
    scripted.api.listSessions.mockReset()
    let page = 0
    scripted.api.listSessions.mockImplementation(async () => ({
      sessions: [],
      nextCursor: `c${++page}`
    }))
    await refreshAgySessionList('explicit')
    expect(scripted.api.listSessions).toHaveBeenCalledTimes(MAX_LIST_PAGES)
    scripted.api.listSessions.mockResolvedValue({} as AcpListSessionsResponse)
    await expect(refreshAgySessionList('explicit')).resolves.toBeNull()
  })
})

// ---------------------------------------------------------------------------
// Part A: the delete's hooks (Part C)
// ---------------------------------------------------------------------------

describe('the delete’s hooks', () => {
  it('forgetAgySession drops the row at once and tells the listeners', async () => {
    await refreshAgySessionList('explicit')
    const changed = vi.fn()
    onAgySessionListChanged(changed)
    forgetAgySession(ID_A)
    expect(ids(await listAgySessionsGlobal())).toEqual([ID_B, ID_C])
    expect(changed).toHaveBeenCalledTimes(1)
  })

  it('a listing begun before the delete cannot bring the row back (m12); one begun after retires the tombstone', async () => {
    await refreshAgySessionList('explicit')
    let release!: () => void
    scripted.api.listSessions.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ sessions: CAP07_ROWS })
        })
    )
    const stale = refreshAgySessionList('explicit')
    await vi.advanceTimersByTimeAsync(10)
    forgetAgySession(ID_A)
    release()
    await stale
    expect(ids(await listAgySessionsGlobal())).toEqual([ID_B, ID_C])
    await expect(findListedAgySession(ID_A)).resolves.toBeUndefined()
    // A warm reader may still answer from memory: the row stays out.
    await vi.advanceTimersByTimeAsync(10)
    await refreshAgySessionList('explicit')
    expect(ids(await listAgySessionsGlobal())).toEqual([ID_B, ID_C])
    // A listing begun after the delete without it retires the tombstone...
    scripted.api.listSessions.mockResolvedValueOnce({ sessions: CAP07_ROWS.slice(1) })
    await refreshAgySessionList('explicit')
    // ...so a later listing that has it (agy says it exists) shows it again.
    scripted.api.listSessions.mockResolvedValueOnce({ sessions: CAP07_ROWS })
    await refreshAgySessionList('explicit')
    expect(ids(await listAgySessionsGlobal())).toEqual([ID_B, ID_C, ID_A])
  })

  it('a tombstone expires after TOMBSTONE_TTL_MS', async () => {
    await refreshAgySessionList('explicit')
    forgetAgySession(ID_A)
    await refreshAgySessionList('explicit')
    expect(ids(await listAgySessionsGlobal())).toEqual([ID_B, ID_C])
    await vi.advanceTimersByTimeAsync(TOMBSTONE_TTL_MS)
    await refreshAgySessionList('explicit')
    expect(ids(await listAgySessionsGlobal())).toEqual([ID_B, ID_C, ID_A])
  })

  it('findListedAgySession: the cached row; on a miss, one explicit refresh (throttle ignored) when asked', async () => {
    await expect(findListedAgySession(ID_A)).resolves.toBeUndefined()
    expect(scripted.host.run).not.toHaveBeenCalled()
    await expect(findListedAgySession(ID_A, { refreshOnMiss: true })).resolves.toMatchObject({
      sessionId: ID_A
    })
    scripted.api.listSessions.mockResolvedValue({ sessions: [] })
    await expect(findListedAgySession(ID_B)).resolves.toMatchObject({ sessionId: ID_B })
    await expect(findListedAgySession(ID_B, { refreshOnMiss: true })).resolves.toMatchObject({
      sessionId: ID_B
    })
    expect(scripted.host.run).toHaveBeenCalledTimes(1)
    await expect(
      findListedAgySession('11111111-1111-4111-8111-111111111111', { refreshOnMiss: true })
    ).resolves.toBeUndefined()
    expect(scripted.host.run).toHaveBeenCalledTimes(2)
  })

  it('an explicit refresh behind a ride-only one in flight still asks agy', async () => {
    await refreshAgySessionList('background')
    await pastThrottle()
    scripted.warm.value = true
    let release!: () => void
    scripted.host.run.mockImplementationOnce(async (_job: unknown, opts: AgyAuxRunOptions) => {
      scripted.runs.push(opts)
      await new Promise<void>((resolve) => (release = resolve))
      throw new AgyAuxError('cold', 'gone')
    })
    const ride = refreshAgySessionList('background')
    const explicit = refreshAgySessionList('explicit')
    release()
    await ride
    await explicit
    expect(scripted.runs.map((r) => r.rideOnly ?? false)).toEqual([false, true, false])
  })
})

// ---------------------------------------------------------------------------
// Part B: the cold load (scripted host)
// ---------------------------------------------------------------------------

const REPLAY: AcpSessionUpdate[] = [
  { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'list files' } },
  { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'look' } },
  {
    sessionUpdate: 'tool_call',
    toolCallId: 'call_1',
    name: 'run_command',
    status: 'completed',
    rawInput: { CommandLine: 'ls' },
    rawOutput: { output: 'a\nb', exit_code: 0 }
  } as AcpSessionUpdate,
  { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'two files' } }
]
const TRAILING: AcpSessionUpdate[] = [
  { sessionUpdate: 'available_commands_update', availableCommands: [] },
  { sessionUpdate: 'usage_update', used: 10584, size: 1048576 },
  { sessionUpdate: 'session_info_update', title: 'Files' }
]

/** The scripted load: the replay before the answer, the trailing updates after it. */
function scriptLoad(id: string, trailing: AcpSessionUpdate[] = TRAILING): void {
  scripted.api.loadSession.mockImplementation(async (sessionId: string) => {
    expect(sessionId).toBe(id)
    for (const update of REPLAY) scripted.emit(id, update)
    queueMicrotask(() => {
      for (const update of trailing) scripted.emit(id, update)
    })
    return {}
  })
}

describe('loadAntigravitySessionHistory (scripted host)', () => {
  it('one load job: the replay and its trailing updates → transcript and status line; no list call', async () => {
    scriptLoad(ID_A)
    mocks.dispatchedCosts.mockReturnValue([{ targetEngine: 'pi', targetModel: 'm', costUsd: 0.5 }])
    const load = await loadAntigravitySessionHistory(ID_A)
    expect(scripted.runs).toEqual([{ label: `load ${ID_A}`, timeoutMs: AGY_AUX_TIMEOUT_MS.load }])
    expect(scripted.api.listSessions).not.toHaveBeenCalled()
    expect(load.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'assistant'])
    expect(load.messages[1].content.map((b) => b.type)).toEqual([
      'thinking',
      'tool_use',
      'tool_result'
    ])
    expect(load.statusLine).toMatchObject({
      totalCostUsd: null,
      totalTokens: 0,
      contextWindow: { used: 10584, size: 1048576 },
      usedPercentage: 1,
      modelCosts: [{ engineId: 'pi', modelId: 'm', costUsd: 0.5, dispatched: true }]
    })
    // The load reports agy's default model, not the conversation's: nothing is seeded.
    expect(load).toMatchObject({ lastModel: null, lastReasoning: null })
    expect(mocks.signedIn).toHaveBeenCalled()
  })

  it('restores stored root-prompt tokens by conversation id without double counting thoughts', async () => {
    mocks.agyMeta.mockImplementation((id) =>
      id === ID_A
        ? {
            mcpNames: [],
            totals: { input: 10, output: 20, cacheRead: 30, cacheWrite: 4, thought: 7 }
          }
        : undefined
    )
    scriptLoad(ID_A)
    expect((await loadAntigravitySessionHistory(ID_A)).statusLine).toMatchObject({
      totalInputTokens: 10,
      totalOutputTokens: 20,
      cachedTokens: 34,
      totalTokens: 64,
      contextWindow: { used: 10584, size: 1048576 }
    })
    mocks.agyMeta.mockReturnValue({
      mcpNames: [],
      totals: { input: 15, output: 22, cacheRead: 30, cacheWrite: 4, thought: 9 }
    })
    expect((await loadAntigravitySessionHistory(ID_A)).statusLine?.totalTokens).toBe(71)
    expect(scripted.runs).toHaveLength(1)
  })

  it('seeds the model and level ClaudeUI recorded for the conversation, not agy’s defaults', async () => {
    const model = { engineId: 'antigravity', vendorId: 'google', modelId: 'gemini-4-carbon' }
    mocks.sessionMeta.mockImplementation((id) =>
      id === ID_A ? { engineId: 'antigravity', model, effort: 'low' } : undefined
    )
    scriptLoad(ID_A)
    expect(await loadAntigravitySessionHistory(ID_A)).toMatchObject({
      lastModel: model,
      lastReasoning: { effort: 'low' }
    })
    // Read at answer time: a level recorded after the read is what a cached answer seeds.
    mocks.sessionMeta.mockReturnValue({ engineId: 'antigravity', model, effort: 'high' })
    const again = await loadAntigravitySessionHistory(ID_A)
    expect(scripted.runs).toHaveLength(1)
    expect(again).toMatchObject({ lastModel: model, lastReasoning: { effort: 'high' } })
  })

  it('a recorded model without a level seeds the model alone; another engine’s row or a failing read seeds nothing', async () => {
    const model = { engineId: 'antigravity', vendorId: 'google', modelId: 'gemini-4-carbon' }
    mocks.sessionMeta.mockReturnValue({ engineId: 'antigravity', model })
    scriptLoad(ID_A)
    expect(await loadAntigravitySessionHistory(ID_A)).toMatchObject({
      lastModel: model,
      lastReasoning: null
    })
    mocks.sessionMeta.mockReturnValue({ engineId: 'claude', model, effort: 'low' })
    expect(await loadAntigravitySessionHistory(ID_A)).toMatchObject({
      lastModel: null,
      lastReasoning: null
    })
    mocks.sessionMeta.mockImplementation(() => {
      throw new Error('db closed')
    })
    expect(await loadAntigravitySessionHistory(ID_A)).toMatchObject({
      lastModel: null,
      lastReasoning: null
    })
    expect(mocks.warn).toHaveBeenCalledWith(
      'AntigravitySessionList',
      expect.stringContaining('db closed')
    )
  })

  it('timestamps come from the listed row’s updatedAt, else now', async () => {
    await refreshAgySessionList('explicit')
    scriptLoad(ID_A)
    const listed = await loadAntigravitySessionHistory(ID_A)
    expect(listed.messages[0].timestamp).toBe(Date.parse('2026-12-02T11:45:07Z'))
    scriptLoad('11111111-1111-4111-8111-111111111111')
    const unlisted = await loadAntigravitySessionHistory('11111111-1111-4111-8111-111111111111')
    expect(unlisted.messages[0].timestamp).toBe(Date.now())
  })

  it('without trailing updates it waits only a short quiet window, and has no status line', async () => {
    scriptLoad(ID_A, [])
    const pending = loadAntigravitySessionHistory(ID_A)
    await vi.advanceTimersByTimeAsync(REPLAY_QUIET_MS)
    const load = await pending
    expect(load.messages).toHaveLength(3)
    expect(load.statusLine).toBeNull()
  })

  it('drops another conversation’s updates', async () => {
    scripted.api.loadSession.mockImplementation(async () => {
      scripted.emit(ID_B, REPLAY[0])
      for (const update of REPLAY) scripted.emit(ID_A, update)
      scripted.emit(ID_B, { sessionUpdate: 'usage_update', used: 1, size: 2 })
      return {}
    })
    const pending = loadAntigravitySessionHistory(ID_A)
    await vi.advanceTimersByTimeAsync(REPLAY_QUIET_MS)
    const load = await pending
    expect(load.messages).toHaveLength(3)
    expect(load.statusLine).toBeNull()
  })

  it('-32002 (gone, or another app’s): empty, and the ghost row leaves the list', async () => {
    await refreshAgySessionList('explicit')
    scripted.api.loadSession.mockRejectedValue(
      new AcpRpcError(-32002, `Session not found: ${ID_A}`)
    )
    await expect(loadAntigravitySessionHistory(ID_A)).resolves.toEqual({
      messages: [],
      statusLine: null
    })
    expect(ids(await listAgySessionsGlobal())).toEqual([ID_B, ID_C])
  })

  it('-32000 (signed out): throws the sign-in reason and tells the sign-in state; no auth event', async () => {
    scripted.api.loadSession.mockRejectedValue(new AcpRpcError(-32000, 'Authentication required'))
    await expect(loadAntigravitySessionHistory(ID_A)).rejects.toThrow(AGY_SIGN_IN_TO_READ)
    expect(mocks.signedOut).toHaveBeenCalledWith('Authentication required')
  })

  it('a gate that cannot start throws its reason (m9); a live holder throws (the live session is the source)', async () => {
    scripted.host.run.mockRejectedValueOnce(
      new AgyAuxError('gate', 'permission gate is unavailable: no Node runtime')
    )
    await expect(loadAntigravitySessionHistory(ID_A)).rejects.toThrow('no Node runtime')
    scripted.host.run.mockRejectedValueOnce(
      new AgyAuxError('held-live', 'open in a live session; it is read from there')
    )
    await expect(loadAntigravitySessionHistory(ID_A)).rejects.toThrow('live session')
  })

  it('every other failure throws its reason (MAJOR 3); only a delete in progress is empty', async () => {
    for (const [err, reason] of [
      [new AgyAuxError('timeout', 'did not finish "load" within 120 s'), 'within 120 s'],
      [new AgyAuxError('trip', 'ClaudeUI stopped its Antigravity history reader'), 'stopped'],
      [new AgyAuxError('failed', 'Antigravity could not start'), 'could not start'],
      [new AgyAuxError('stopped', 'shut down'), 'shut down'],
      [new AgyAuxError('not-installed', 'Antigravity was not found'), 'not found'],
      [
        new AcpRpcError(-32603, 'internal'),
        'Antigravity could not read this conversation: internal'
      ],
      [new Error('anything'), 'Antigravity could not read this conversation: anything']
    ] as const) {
      scripted.host.run.mockRejectedValueOnce(err)
      await expect(loadAntigravitySessionHistory(ID_A)).rejects.toThrow(reason)
    }
    scripted.host.run.mockRejectedValueOnce(new AgyAuxError('deleting', 'being deleted'))
    await expect(loadAntigravitySessionHistory(ID_A)).resolves.toEqual({
      messages: [],
      statusLine: null
    })
  })

  it('a reader ended under the load is tried again once; twice is an error', async () => {
    scriptLoad(ID_A)
    scripted.host.run.mockRejectedValueOnce(new AgyAuxError('evicted', 'a live session took it'))
    const load = await loadAntigravitySessionHistory(ID_A)
    expect(load.messages).toHaveLength(3)
    expect(scripted.host.run).toHaveBeenCalledTimes(2)
    scripted.host.run
      .mockRejectedValueOnce(new AgyAuxError('evicted', 'first'))
      .mockRejectedValueOnce(new AgyAuxError('evicted', 'second'))
    await expect(loadAntigravitySessionHistory(ID_B)).rejects.toThrow('second')
  })

  it('feeds the load answer’s catalog to model discovery (minor 4)', async () => {
    scriptLoad(ID_A)
    const answer = { configOptions: [], models: { availableModels: [] } }
    const original = scripted.api.loadSession.getMockImplementation() as (
      id: string
    ) => Promise<unknown>
    scripted.api.loadSession.mockImplementation(async (id: string) => {
      await original(id)
      return answer
    })
    await loadAntigravitySessionHistory(ID_A)
    expect(mocks.catalog).toHaveBeenCalledWith(answer)
  })

  it('a context with no size falls back to the model’s window (the live line’s rule)', async () => {
    scriptLoad(ID_A, [
      { sessionUpdate: 'usage_update', used: 52_429, size: 0 },
      { sessionUpdate: 'session_info_update', title: 'Files' }
    ])
    const load = await loadAntigravitySessionHistory(ID_A)
    expect(load.statusLine).toMatchObject({
      contextWindow: { used: 52_429, size: 1_048_576 },
      usedPercentage: 5
    })
  })

  it('a malformed id is refused before any job', async () => {
    for (const bad of ['', '../x', ID_A.toUpperCase(), ID_A.slice(0, 8), `-rf`]) {
      await expect(loadAntigravitySessionHistory(bad)).rejects.toThrow('Invalid sessionId')
    }
    expect(scripted.host.run).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// Part B: reuse, and conversations a live process holds (review MAJOR 4)
// ---------------------------------------------------------------------------

const uuidOf = (n: number): string => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`

/** Every load of any id answers the scripted replay for that id. */
function scriptAnyLoad(): void {
  scripted.api.loadSession.mockImplementation(async (sessionId: string) => {
    for (const update of REPLAY) scripted.emit(sessionId, update)
    queueMicrotask(() => {
      for (const update of TRAILING) scripted.emit(sessionId, update)
    })
    return {}
  })
}

/** Canonical's seeded copy of a live session (its routing id, or one rekeyed to it). */
function canonicalSession(routingId: string, sessionId = routingId, messages = ['live-1']) {
  mocks.canonical.sessions[routingId] = {
    routingId,
    seeded: true,
    status: { sessionId },
    messages: messages.map((id) => ({ id, role: 'assistant', content: [], timestamp: 1 })),
    statusLine: null,
    taskNotifications: []
  }
}

describe('loadAntigravitySessionHistory: reuse and live holders', () => {
  it('a resume seed shortly after the click reuses its read: no second agy job', async () => {
    await refreshAgySessionList('explicit')
    scriptAnyLoad()
    const click = await loadAntigravitySessionHistory(ID_A)
    await vi.advanceTimersByTimeAsync(60_000)
    const seed = await loadAntigravitySessionHistory(ID_A)
    expect(seed.messages.map((m) => m.role)).toEqual(click.messages.map((m) => m.role))
    expect(scripted.api.loadSession).toHaveBeenCalledTimes(1)
    // Each caller gets its own array.
    seed.messages.length = 0
    expect((await loadAntigravitySessionHistory(ID_A)).messages).toHaveLength(3)
  })

  it('concurrent reads of one conversation share one job', async () => {
    scriptAnyLoad()
    const [one, two] = await Promise.all([
      loadAntigravitySessionHistory(ID_A),
      loadAntigravitySessionHistory(ID_A)
    ])
    expect(scripted.api.loadSession).toHaveBeenCalledTimes(1)
    expect(one.messages).toHaveLength(3)
    expect(two.messages).not.toBe(one.messages)
  })

  it('a change to the conversation (a turn, a delete) drops its read; another’s does not', async () => {
    scriptAnyLoad()
    await loadAntigravitySessionHistory(ID_A)
    await loadAntigravitySessionHistory(ID_B)
    noteAgyConversationChanged(ID_B)
    await loadAntigravitySessionHistory(ID_A)
    await loadAntigravitySessionHistory(ID_B)
    expect(scripted.api.loadSession).toHaveBeenCalledTimes(3)
    forgetAgySession(ID_A)
    await loadAntigravitySessionHistory(ID_A)
    expect(scripted.api.loadSession).toHaveBeenCalledTimes(4)
  })

  it('a listing that moves the conversation’s updatedAt drops its read', async () => {
    await refreshAgySessionList('explicit')
    scriptAnyLoad()
    await loadAntigravitySessionHistory(ID_A)
    scripted.api.listSessions.mockResolvedValue({
      sessions: [{ ...CAP07_ROWS[0], updatedAt: '2026-12-03T12:30:00Z' }, ...CAP07_ROWS.slice(1)]
    })
    await refreshAgySessionList('explicit')
    await loadAntigravitySessionHistory(ID_A)
    expect(scripted.api.loadSession).toHaveBeenCalledTimes(2)
  })

  it('a read is kept LOAD_CACHE_TTL_MS, and for LOAD_CACHE_MAX conversations at most', async () => {
    scriptAnyLoad()
    await loadAntigravitySessionHistory(ID_A)
    await vi.advanceTimersByTimeAsync(LOAD_CACHE_TTL_MS)
    await loadAntigravitySessionHistory(ID_A)
    expect(scripted.api.loadSession).toHaveBeenCalledTimes(2)
    for (let n = 1; n <= LOAD_CACHE_MAX; n++) await loadAntigravitySessionHistory(uuidOf(n))
    expect(scripted.api.loadSession).toHaveBeenCalledTimes(2 + LOAD_CACHE_MAX)
    // ID_A was the least recently used: gone. The newest ones stay.
    await loadAntigravitySessionHistory(uuidOf(LOAD_CACHE_MAX))
    expect(scripted.api.loadSession).toHaveBeenCalledTimes(2 + LOAD_CACHE_MAX)
    await loadAntigravitySessionHistory(ID_A)
    expect(scripted.api.loadSession).toHaveBeenCalledTimes(3 + LOAD_CACHE_MAX)
  })

  it('a read a change overtook is not kept', async () => {
    await refreshAgySessionList('explicit')
    scripted.api.loadSession.mockImplementation(async (sessionId: string) => {
      for (const update of REPLAY) scripted.emit(sessionId, update)
      noteAgyConversationChanged(sessionId) // a turn ended while it read
      for (const update of TRAILING) scripted.emit(sessionId, update)
      return {}
    })
    await loadAntigravitySessionHistory(ID_A)
    // The change's own listing is held back by the throttle: the row (and its time) stays.
    expect(scripted.api.listSessions).toHaveBeenCalledTimes(1)
    await loadAntigravitySessionHistory(ID_A)
    expect(scripted.api.loadSession).toHaveBeenCalledTimes(2)
  })

  it('another client’s fill of a live-held conversation is canonical’s copy: no agy job', async () => {
    liveHolder(ID_A)
    canonicalSession(ID_A, ID_A, ['m1', 'm2'])
    const fill = await loadAntigravitySessionHistory(ID_A)
    expect(fill.messages.map((m) => m.id)).toEqual(['m1', 'm2'])
    expect(scripted.host.run).not.toHaveBeenCalled()
    // A session created under another routing id and rekeyed by its status is found too.
    liveHolder(ID_B)
    canonicalSession('rid-1', ID_B, ['b1'])
    expect((await loadAntigravitySessionHistory(ID_B)).messages.map((m) => m.id)).toEqual(['b1'])
    expect(scripted.host.run).not.toHaveBeenCalled()
  })

  it('a live-held conversation with no canonical copy: a recent read serves it', async () => {
    scriptAnyLoad()
    await loadAntigravitySessionHistory(ID_A)
    liveHolder(ID_A)
    mocks.canonical.sessions[ID_A] = { seeded: false, status: { sessionId: ID_A }, messages: [] }
    expect((await loadAntigravitySessionHistory(ID_A)).messages).toHaveLength(3)
    expect(scripted.api.loadSession).toHaveBeenCalledTimes(1)
  })

  it('a live holder that is only exiting is waited for, then agy is asked; one that stays throws', async () => {
    scriptAnyLoad()
    const closing = liveHolder(ID_A)
    const pending = loadAntigravitySessionHistory(ID_A)
    await vi.advanceTimersByTimeAsync(500)
    closing.exit()
    await vi.advanceTimersByTimeAsync(0)
    expect((await pending).messages).toHaveLength(3)
    liveHolder(ID_B)
    const stuck = loadAntigravitySessionHistory(ID_B)
    const caught = stuck.catch((e: unknown) => e)
    await vi.advanceTimersByTimeAsync(LIVE_EXIT_WAIT_MS)
    expect(String(await caught)).toContain('open in a live session')
    expect(scripted.api.loadSession).toHaveBeenCalledTimes(1)
  })

  it('a live start that wins the race (the job is refused held-live) answers from canonical', async () => {
    scripted.host.run.mockRejectedValueOnce(
      new AgyAuxError('held-live', 'open in a live session; it is read from there')
    )
    canonicalSession(ID_A, ID_A, ['c1'])
    expect((await loadAntigravitySessionHistory(ID_A)).messages.map((m) => m.id)).toEqual(['c1'])
  })
})

// ---------------------------------------------------------------------------
// Part B: through the real auxiliary host (the safety rules wired)
// ---------------------------------------------------------------------------

const MANAGED: HarnessLaunch = {
  command: '/store/antigravity',
  args: [],
  env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }
}
const INIT = {
  protocolVersion: 1,
  agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, load: {} } },
  agentInfo: { name: 'Antigravity ACP Server', version: '1.5.22' },
  authMethods: []
}

class StubGate implements AgySessionGate {
  readonly records = new AgyHostedRecords()
  approveHosted() {
    return false
  }
  active = false
  async start(): Promise<AgyGateLaunch> {
    this.active = true
    return { args: [], env: {} }
  }
  verify(): undefined {
    return undefined
  }
  arm(): void {}
  setStopping(): void {}
  toolEvent(): void {}
  permissionRequested(): boolean {
    return false
  }
  cardFor(): undefined {
    return undefined
  }
  factsHold(): boolean {
    return false
  }
  dispose(): void {
    this.active = false
  }
}

interface RealAgy {
  agent: FakeAgent
  child: FakeChild
  methods(): string[]
}

const realHosts: AgyAuxHost[] = []

function frameLine(message: object): string {
  return JSON.stringify(message) + '\n'
}
function updateLine(sessionId: string, update: object): string {
  return frameLine({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } })
}

/** A real AgyAuxHost over one fake agy that answers `session/load` with `answer`. */
function realHost(answer: (frame: Record<string, any>, agent: FakeAgent) => void): {
  procs: RealAgy[]
} {
  const procs: RealAgy[] = []
  // Never a real process's pid: AcpConnection reads the process table on kill.
  let pid = FAKE_PID_BASE + 100
  const host = new AgyAuxHost({
    locate: () => ({ launch: MANAGED, version: '1.5.22' }),
    connect: async (): Promise<AcpConnection> => {
      const child = new FakeChild()
      child.pid = pid++
      // This reader fake drives POSIX kill/reap; list and cache tests run on every host.
      const { agent, conn } = connectFake(child, undefined, 'linux')
      agent.stdin.on('end', () => {
        agent.end()
        child.exit(0, null)
      })
      mocks.killTreeNow.mockImplementation(() => {
        agent.end()
        child.exit(null, 'SIGKILL')
      })
      procs.push({
        agent,
        child,
        methods: () =>
          agent.received.filter((f) => typeof f.method === 'string').map((f) => f.method)
      })
      void (async () => {
        for (;;) {
          const frame = await agent.next()
          if (frame.method === 'initialize') {
            agent.send({ jsonrpc: '2.0', id: frame.id, result: INIT })
          } else if (frame.method === 'session/load') {
            answer(frame, agent)
          } else if (frame.method === 'session/list') {
            agent.send({ jsonrpc: '2.0', id: frame.id, result: { sessions: [] } })
          }
        }
      })()
      return conn
    },
    createGate: () => new StubGate(),
    dataDirs: () => agyDataDirs('/claudeui-test/gem'),
    cwd: NEUTRAL,
    lingerMs: 60_000,
    lifetimeMs: 60_000,
    evictGraceMs: 50,
    exitWaitMs: 300
  })
  realHosts.push(host)
  __setAgyAuxHostForTests(host)
  return { procs }
}

describe('loadAntigravitySessionHistory through the real auxiliary host', () => {
  beforeEach(() => {
    vi.useRealTimers()
  })
  afterEach(() => {
    for (const host of realHosts.splice(0)) host.stop()
  })

  it('initialize, then session/load in the neutral cwd, and never session/close; the trailing updates are read', async () => {
    const { procs } = realHost((frame, agent) => {
      agent.raw(
        REPLAY.map((u) => updateLine(ID_A, u)).join('') +
          frameLine({ jsonrpc: '2.0', id: frame.id, result: { modes: null } })
      )
      setTimeout(() => agent.raw(TRAILING.map((u) => updateLine(ID_A, u)).join('')), 6)
    })
    const load = await loadAntigravitySessionHistory(ID_A)
    expect(load.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'assistant'])
    expect(load.statusLine?.contextWindow).toEqual({ used: 10584, size: 1048576 })
    expect(procs[0].methods()).toEqual(['initialize', 'session/load'])
    const loadFrame = procs[0].agent.received.find((f) => f.method === 'session/load')!
    expect(loadFrame.params).toEqual({ sessionId: ID_A, cwd: NEUTRAL, mcpServers: [] })
    expect(mocks.killTreeNow).not.toHaveBeenCalled()
  })

  it('rule 3 wired: a turn starting after the replay kills the reader; the read throws why', async () => {
    realHost((frame, agent) => {
      agent.raw(
        frameLine({ jsonrpc: '2.0', id: frame.id, result: {} }) +
          updateLine(ID_A, {
            sessionUpdate: 'tool_call',
            toolCallId: 'call_9',
            status: 'in_progress',
            title: 'Run'
          })
      )
    })
    await expect(loadAntigravitySessionHistory(ID_A)).rejects.toThrow('a turn may be running')
    expect(mocks.killTreeNow).toHaveBeenCalled()
  })

  it('a conversation a live session holds is not loaded here (no load frame): canonical’s copy answers', async () => {
    const { procs } = realHost(() => {})
    claimAgyConversation(ID_A, {
      kind: 'live',
      exited: new Promise(() => {}),
      killTree: () => {}
    })
    canonicalSession(ID_A, ID_A, ['live-1', 'live-2'])
    const load = await loadAntigravitySessionHistory(ID_A)
    expect(load.messages.map((m) => m.id)).toEqual(['live-1', 'live-2'])
    expect(procs).toEqual([])
  })
})

/**
 * agy stores no image bytes: a replayed image read's file is read again at load, under the cold
 * policy (agy-read-image.ts): any path for a conversation ClaudeUI ran (its meta row), otherwise
 * only inside the conversation's working folder (no listed row here: nothing).
 */
describe('loadAntigravitySessionHistory — image reads', () => {
  let dir: string
  let file: string
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'agy-cold-image-')))
    file = join(dir, 'red.png')
    writeFileSync(
      file,
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
        'base64'
      )
    )
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  function scriptImageRead(id: string): void {
    const call = {
      toolCallId: 'call_img',
      name: 'read_file',
      kind: 'read',
      rawInput: { Path: file },
      locations: [{ path: file }]
    }
    scripted.api.loadSession.mockImplementation(async (sessionId: string) => {
      expect(sessionId).toBe(id)
      scripted.emit(id, { sessionUpdate: 'tool_call', ...call, status: 'in_progress' } as never)
      scripted.emit(id, {
        sessionUpdate: 'tool_call_update',
        ...call,
        status: 'completed',
        content: [
          {
            type: 'content',
            content: { type: 'text', text: 'Showing binary file of type image/png' }
          }
        ]
      } as never)
      queueMicrotask(() => {
        for (const update of TRAILING) scripted.emit(id, update)
      })
      return {}
    })
  }
  const images = (load: { messages: { content: { type: string; images?: unknown[] }[] }[] }) =>
    load.messages.flatMap((m) =>
      m.content.flatMap((b) => (b.type === 'tool_result' ? (b.images ?? []) : []))
    )

  it('a conversation ClaudeUI ran shows the image', async () => {
    mocks.agyMeta.mockReturnValue({
      mcpNames: [],
      totals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, thought: 0 }
    })
    scriptImageRead(ID_B)
    const load = await loadAntigravitySessionHistory(ID_B)
    expect(images(load)).toEqual([
      expect.objectContaining({ mediaType: 'image/png', fileName: 'red.png' })
    ])
  })

  it('a meta row that cannot be read counts as not opened here (the folder rule applies)', async () => {
    // Once: the policy check reads it first (the status line's own read is not this change's).
    mocks.agyMeta.mockImplementationOnce(() => {
      throw new Error('Invalid stored Antigravity MCP names')
    })
    scriptImageRead(ID_B)
    expect(images(await loadAntigravitySessionHistory(ID_B))).toEqual([])
  })

  it('a conversation from outside ClaudeUI with no known working folder shows none', async () => {
    scriptImageRead(ID_C)
    const load = await loadAntigravitySessionHistory(ID_C)
    expect(load.messages.some((m) => m.content.some((b) => b.type === 'tool_result'))).toBe(true)
    expect(images(load)).toEqual([])
  })
})
