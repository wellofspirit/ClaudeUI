/**
 * @vitest-environment node
 *
 * Antigravity's sign-in state (S6 Part D, `agy-probe.ts`): the `session/list` probe on the
 * auxiliary process and its cache (generation, dedupe, a sign-out believed until a re-check or a
 * reported sign-in, the exponential failure back-off, invalidation; no background re-probe: S6 fix
 * round, review MAJOR 1, P-X3), the observations live sessions and auxiliary jobs report, the
 * resolution signal and the sign-in methods kept. The
 * auxiliary host is a stand-in; the frames a real one sends are pinned in
 * `src/core/auth/__tests__/AntigravityAuthProvider.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const aux = vi.hoisted(() => ({ run: vi.fn() }))
const locate = vi.hoisted(() => ({ installed: true }))
vi.mock('../../services/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), isEnabled: () => false }
}))
vi.mock('../agy-aux', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../agy-aux')>()),
  agyAuxHost: { run: aux.run }
}))
vi.mock('../agy-locate', () => ({
  agyBinaryAvailable: () => locate.installed,
  locateAgy: () => null
}))

import {
  agyAuthMethods,
  agyProbeResultOf,
  AGY_PROBE_BACKOFF_MAX_MS,
  agyBackoffMs,
  invalidateAgyProbe,
  noteAgyAuthMethods,
  noteAgySignedIn,
  noteAgySignedOut,
  onAgySignInResolved,
  peekAgyAccount,
  probeAgyAccount,
  resetAgyProbeBackoff,
  resetAgyProbeForTests
} from '../agy-probe'
import { AGY_AUX_TIMEOUT_MS, AgyAuxError, type AgyAuxJobApi } from '../agy-aux'
import { AcpRpcError } from '../../acp/AcpConnection'

const INIT = {
  protocolVersion: 1,
  authMethods: [
    { id: 'oauth-personal', name: 'Log in with Google', description: 'Google account' },
    {
      id: 'terminal-login',
      name: 'Log in from the terminal',
      type: 'terminal',
      args: ['--login'],
      env: { SOMETHING: 'never kept' },
      _meta: { x: 1 }
    }
  ]
}

let listSessions: () => Promise<unknown>
const jobCalls: string[] = []

function fakeApi(): AgyAuxJobApi {
  return Object.freeze({
    init: INIT,
    listSessions: async () => {
      jobCalls.push('listSessions')
      return listSessions()
    },
    loadSession: async () => {
      jobCalls.push('loadSession')
      return {}
    },
    newSession: async () => {
      jobCalls.push('newSession')
      return { sessionId: 'x' }
    },
    onSessionUpdate: () => () => {}
  }) as unknown as AgyAuxJobApi
}

const signedOut = () => new AcpRpcError(-32000, 'Authentication required')

beforeEach(() => {
  resetAgyProbeForTests()
  locate.installed = true
  jobCalls.length = 0
  listSessions = async () => ({ sessions: [] })
  aux.run.mockReset()
  aux.run.mockImplementation(async (job: (api: AgyAuxJobApi) => Promise<unknown>) => job(fakeApi()))
})

afterEach(() => {
  vi.useRealTimers()
})

describe('probeAgyAccount', () => {
  it('asks agy with one session/list on the auxiliary process (never session/new)', async () => {
    await expect(probeAgyAccount()).resolves.toEqual({ kind: 'ok' })
    expect(jobCalls).toEqual(['listSessions'])
    expect(aux.run.mock.calls[0][1]).toEqual({
      label: 'sign-in probe',
      timeoutMs: AGY_AUX_TIMEOUT_MS.probe
    })
  })

  it('a signed-in answer is kept: the next probe spawns nothing', async () => {
    await probeAgyAccount()
    await expect(probeAgyAccount()).resolves.toEqual({ kind: 'ok' })
    expect(aux.run).toHaveBeenCalledTimes(1)
  })

  it('concurrent callers share one probe', async () => {
    let answer!: () => void
    listSessions = () => new Promise((resolve) => (answer = () => resolve({ sessions: [] })))
    const a = probeAgyAccount()
    const b = probeAgyAccount()
    await vi.waitFor(() => expect(jobCalls).toEqual(['listSessions']))
    answer()
    await expect(Promise.all([a, b])).resolves.toEqual([{ kind: 'ok' }, { kind: 'ok' }])
    expect(aux.run).toHaveBeenCalledTimes(1)
  })

  it('-32000 is signed out with agy’s text, believed until a re-check: N reads, one spawn (MAJOR 1)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    aux.run.mockRejectedValue(signedOut())
    const out = { kind: 'signed-out', message: 'Authentication required' }
    await expect(probeAgyAccount()).resolves.toEqual(out)
    for (let hour = 0; hour < 24; hour++) {
      vi.advanceTimersByTime(3_600_000)
      await expect(probeAgyAccount()).resolves.toEqual(out)
    }
    // A harness change does not end it either (agy's sign-in is the keyring's).
    resetAgyProbeBackoff()
    await expect(probeAgyAccount()).resolves.toEqual(out)
    expect(aux.run).toHaveBeenCalledTimes(1)
    // An explicit re-check asks again.
    invalidateAgyProbe()
    await probeAgyAccount()
    expect(aux.run).toHaveBeenCalledTimes(2)
  })

  it('failures back off exponentially (5 s doubling, 30 min cap); no background probe', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout'] })
    aux.run.mockRejectedValue(new AgyAuxError('timeout', 'timed out'))
    await expect(probeAgyAccount()).resolves.toEqual({ kind: 'failed', error: 'timed out' })
    // Reads every second for 2 minutes: spawns at 0, 5, 15, 35 and 75 s only.
    for (let s = 0; s < 120; s++) {
      await vi.advanceTimersByTimeAsync(1_000)
      await expect(probeAgyAccount()).resolves.toMatchObject({ kind: 'failed' })
    }
    expect(aux.run).toHaveBeenCalledTimes(5)
    // Nothing re-probes on its own (every spawn starts the user's MCP servers, P-X3).
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(aux.run).toHaveBeenCalledTimes(5)
    expect(agyBackoffMs(0)).toBe(0)
    expect(agyBackoffMs(12)).toBe(AGY_PROBE_BACKOFF_MAX_MS)
  })

  it('an answer, a re-check or a harness change restarts the back-off', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    aux.run.mockRejectedValue(new AgyAuxError('timeout', 'timed out'))
    for (let i = 1; i <= 3; i++) {
      await probeAgyAccount()
      vi.advanceTimersByTime(agyBackoffMs(i))
    }
    expect(aux.run).toHaveBeenCalledTimes(3)
    await probeAgyAccount() // the 4th failure: 40 s now
    vi.advanceTimersByTime(6_000)
    await probeAgyAccount()
    expect(aux.run).toHaveBeenCalledTimes(4)
    resetAgyProbeBackoff()
    await probeAgyAccount()
    expect(aux.run).toHaveBeenCalledTimes(5)
    // The first failure again: 5 s.
    vi.advanceTimersByTime(5_000)
    aux.run.mockImplementation(async (job: (api: AgyAuxJobApi) => Promise<unknown>) =>
      job(fakeApi())
    )
    await expect(probeAgyAccount()).resolves.toEqual({ kind: 'ok' })
    expect(aux.run).toHaveBeenCalledTimes(6)
  })

  it('no agy: not-installed, nothing spawned, nothing cached', async () => {
    locate.installed = false
    await expect(probeAgyAccount()).resolves.toEqual({ kind: 'not-installed' })
    expect(aux.run).not.toHaveBeenCalled()
    locate.installed = true
    await expect(probeAgyAccount()).resolves.toEqual({ kind: 'ok' })
  })

  it('the host’s own not-installed answer is not-installed too', async () => {
    aux.run.mockRejectedValueOnce(new AgyAuxError('not-installed', 'Antigravity was not found'))
    await expect(probeAgyAccount()).resolves.toEqual({ kind: 'not-installed' })
    expect(peekAgyAccount()).toBeNull()
  })

  it('an invalidation forgets the answer, and a probe it overtook caches nothing', async () => {
    await probeAgyAccount()
    invalidateAgyProbe()
    expect(peekAgyAccount()).toBeNull()

    let answer!: () => void
    listSessions = () => new Promise((resolve) => (answer = () => resolve({ sessions: [] })))
    const overtaken = probeAgyAccount()
    await vi.waitFor(() => expect(jobCalls).toHaveLength(2))
    invalidateAgyProbe()
    answer()
    await expect(overtaken).resolves.toEqual({ kind: 'ok' })
    expect(peekAgyAccount()).toBeNull()
  })

  it('classifies what a job threw', () => {
    expect(agyProbeResultOf(signedOut())).toEqual({
      kind: 'signed-out',
      message: 'Authentication required'
    })
    expect(agyProbeResultOf(new AcpRpcError(-32000, ''))).toEqual({
      kind: 'signed-out',
      message: 'Authentication required'
    })
    expect(agyProbeResultOf(new AcpRpcError(-32002, 'Session not found'))).toEqual({
      kind: 'failed',
      error: 'Session not found'
    })
    expect(agyProbeResultOf(new AgyAuxError('gate', 'no Node runtime'))).toEqual({
      kind: 'failed',
      error: 'no Node runtime'
    })
  })
})

describe('observations and the resolution signal', () => {
  it('observations update the answer and spawn nothing', async () => {
    noteAgySignedOut('Authentication required')
    await expect(probeAgyAccount()).resolves.toEqual({
      kind: 'signed-out',
      message: 'Authentication required'
    })
    noteAgySignedIn()
    await expect(probeAgyAccount()).resolves.toEqual({ kind: 'ok' })
    expect(aux.run).not.toHaveBeenCalled()
  })

  it('signed out, then signed in: the resolution fires once', () => {
    const resolved = vi.fn()
    onAgySignInResolved(resolved)
    noteAgySignedOut('Authentication required')
    noteAgySignedOut('Authentication required')
    noteAgySignedIn()
    noteAgySignedIn()
    expect(resolved).toHaveBeenCalledTimes(1)
  })

  it('a sign-in with no sign-out before it resolves nothing', () => {
    const resolved = vi.fn()
    onAgySignInResolved(resolved)
    noteAgySignedIn()
    expect(resolved).not.toHaveBeenCalled()
  })

  it('a probe that finds agy signed in after a sign-out resolves it, across an invalidation', async () => {
    const resolved = vi.fn()
    onAgySignInResolved(resolved)
    aux.run.mockRejectedValueOnce(signedOut())
    await probeAgyAccount()
    invalidateAgyProbe()
    await probeAgyAccount()
    expect(resolved).toHaveBeenCalledTimes(1)
  })

  it('a listener that throws does not stop the others', () => {
    const second = vi.fn()
    onAgySignInResolved(() => {
      throw new Error('boom')
    })
    onAgySignInResolved(second)
    noteAgySignedOut('x')
    noteAgySignedIn()
    expect(second).toHaveBeenCalledTimes(1)
  })

  it('unsubscribes', () => {
    const resolved = vi.fn()
    const off = onAgySignInResolved(resolved)
    off()
    noteAgySignedOut('x')
    noteAgySignedIn()
    expect(resolved).not.toHaveBeenCalled()
  })
})

describe('the sign-in methods agy advertises', () => {
  it('kept from the probe’s initialize, without env or _meta', async () => {
    await probeAgyAccount()
    expect(agyAuthMethods()).toEqual([
      { id: 'oauth-personal', name: 'Log in with Google', description: 'Google account' },
      {
        id: 'terminal-login',
        name: 'Log in from the terminal',
        type: 'terminal',
        args: ['--login']
      }
    ])
    expect(JSON.stringify(agyAuthMethods())).not.toContain('never kept')
  })

  it('malformed entries are dropped; a missing list changes nothing', () => {
    noteAgyAuthMethods([{ id: 'a', name: 'A' }, { id: '', name: 'x' }, { name: 'no id' }] as never)
    noteAgyAuthMethods(undefined)
    expect(agyAuthMethods()).toEqual([{ id: 'a', name: 'A' }])
  })
})
