/**
 * @vitest-environment node
 *
 * The Antigravity sign-in provider (S6 Part D): each probe answer as an `AuthStatus` (an unknown
 * never reads as signed out), the plan label from the model catalog, probe-only (no sign-in or
 * vendor method: agy signs in on its own), the resolution signal, and the frames the REAL
 * auxiliary host sends for the sign-in probe and the catalog probe over a scripted `agy acp`
 * (S1's in-memory fake agent): `initialize` plus one `session/list` or `session/new`, never
 * `logout`, `authenticate` or `session/close`. Never the real agy, never `~/.gemini`.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const holder = vi.hoisted(() => ({
  host: null as null | { run: (...args: any[]) => Promise<unknown> }
}))
vi.mock('../../services/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), isEnabled: () => false }
}))
vi.mock('../../harness/resolve', () => ({
  harnessUnavailableMessage: () => 'Antigravity was not found',
  onHarnessChanged: () => () => {},
  resolveHarness: () => ({
    launch: { command: '/store/antigravity', args: [] },
    version: '1.5.22'
  }),
  harnessAvailable: () => true
}))
vi.mock('../../services/persisted-sessions-dir', () => ({
  PERSISTED_SESSIONS_DIR: '/claudeui-test/persisted-sessions'
}))
vi.mock('../../antigravity/agy-aux', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../antigravity/agy-aux')>()),
  agyAuxHost: { run: (job: unknown, opts: unknown) => holder.host!.run(job, opts) }
}))

import {
  AGY_AUTH_VENDOR_ID,
  AntigravityAuthProvider,
  agyAuthStatus,
  agyFlowState,
  agyTierBilling,
  antigravityAuthProvider,
  onAgySignInResolved
} from '../AntigravityAuthProvider'
import {
  invalidateAgyProbe,
  noteAgySignedOut,
  resetAgyProbeForTests
} from '../../antigravity/agy-probe'
import {
  discoverAgyModels,
  noteAgyCatalogFromSession,
  resetAgyModelDiscoveryForTests
} from '../../antigravity/model-discovery'
import { AgyAuxHost } from '../../antigravity/agy-aux'
import { agyDataDirs } from '../../antigravity/agy-data-dirs'
import { AgyHostedRecords } from '../../antigravity/agy-hosted-records'
import type { AgyGateLaunch, AgyGateOptions, AgySessionGate } from '../../antigravity/agy-gate'
import { AGY_AUTH_PROVIDER_ID } from '../../antigravity/agy-session-config'
import { connect as connectFake, FakeChild, type FakeAgent } from '../../acp/__tests__/fake-agent'
import { sessionNewAnswer } from '../../antigravity/__tests__/agy-session-new-fixture'
import type { EngineAuthProvider } from '../EngineAuthProvider'

const INIT = {
  protocolVersion: 1,
  agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, load: {} } },
  agentInfo: { name: 'Antigravity ACP Server', version: '1.5.22' },
  authMethods: [{ id: 'oauth-personal', name: 'Log in with Google' }]
}

/** What no automated agy call may ever send (§5.3, rule 1). */
const FORBIDDEN = [
  'logout',
  'authenticate',
  'session/close',
  'session/prompt',
  'session/set_config_option'
]

/** A stand-in for the aux process's deny-all gate (the real one is covered in agy-aux.test.ts). */
class FakeGate implements AgySessionGate {
  readonly records = new AgyHostedRecords()
  approveHosted() {
    return false
  }
  active = false
  constructor(readonly opts: AgyGateOptions) {}
  async start(): Promise<AgyGateLaunch> {
    this.active = true
    return { args: [], env: {} }
  }
  verify() {
    return undefined
  }
  arm() {}
  setStopping() {}
  toolEvent() {}
  permissionRequested() {
    return false
  }
  cardFor() {
    return undefined
  }
  factsHold() {
    return false
  }
  dispose() {
    this.active = false
  }
}

/** How the scripted agy answers `session/list` and `session/new`. */
let signedIn = true
const agents: FakeAgent[] = []
let base: string
let host: AgyAuxHost

function reply(agent: FakeAgent, frame: Record<string, any>, result: unknown): void {
  agent.send({ jsonrpc: '2.0', id: frame.id, result })
}

function serve(agent: FakeAgent): void {
  void (async () => {
    for (;;) {
      const frame = await agent.next()
      if (typeof frame.method !== 'string') continue
      if (frame.method === 'initialize') reply(agent, frame, INIT)
      else if (!signedIn) {
        agent.send({
          jsonrpc: '2.0',
          id: frame.id,
          error: { code: -32000, message: 'Authentication required' }
        })
      } else if (frame.method === 'session/list') reply(agent, frame, { sessions: [] })
      else if (frame.method === 'session/new') reply(agent, frame, sessionNewAnswer())
    }
  })()
}

beforeAll(() => {
  base = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'agy-auth-')))
})
afterAll(() => rmSync(base, { recursive: true, force: true }))

beforeEach(() => {
  resetAgyProbeForTests()
  resetAgyModelDiscoveryForTests()
  rmSync(path.join(process.env.HOME!, '.claude', 'ui', 'agy-models.json'), { force: true })
  signedIn = true
  agents.length = 0
  host = new AgyAuxHost({
    locate: () => ({ launch: { command: '/store/antigravity', args: [] }, version: '1.5.22' }),
    connect: async () => {
      const child = new FakeChild()
      const { agent, conn } = connectFake(child)
      agent.stdin.on('end', () => {
        agent.end()
        child.exit(0, null)
      })
      agents.push(agent)
      serve(agent)
      return conn
    },
    createGate: (opts) => new FakeGate(opts),
    dataDirs: () => agyDataDirs(path.join(base, 'gem')),
    cwd: '/claudeui-test/persisted-sessions',
    lingerMs: 10,
    evictGraceMs: 10,
    exitWaitMs: 200
  })
  holder.host = host
})

afterEach(async () => {
  host.stop()
  await host.dispose()
  // Rule 1 / §5.3, on every scripted agy of every test.
  for (const agent of agents) {
    for (const frame of agent.received) expect(FORBIDDEN).not.toContain(frame.method)
  }
})

const methods = (agent: FakeAgent): string[] =>
  agent.received.map((f) => f.method).filter((m): m is string => typeof m === 'string')

describe('agyAuthStatus', () => {
  const tier = { name: 'Google AI Pro', id: 'g1-pro-tier' }

  it('signed in: authenticated, the plan as the label, a subscription', () => {
    expect(agyAuthStatus({ kind: 'ok' }, tier)).toEqual({
      authState: 'authenticated',
      billingType: 'subscription',
      label: 'Google AI Pro'
    })
  })

  it('a free plan is not a subscription; an unrecognised one is unknown', () => {
    expect(agyTierBilling({ name: 'Gemini Code Assist', id: 'free-tier' })).toBe('free')
    expect(agyTierBilling({ name: 'Free', id: 'x' })).toBe('free')
    expect(agyTierBilling({ name: 'Google AI Ultra', id: 'ultra-tier' })).toBe('subscription')
    expect(agyTierBilling({ name: 'Mystery', id: 'zz-tier' })).toBe('unknown')
    expect(agyTierBilling(null)).toBe('unknown')
    expect(agyAuthStatus({ kind: 'ok' }, { name: 'Free', id: 'free-tier' })).toEqual({
      authState: 'authenticated',
      billingType: 'free',
      label: 'Free'
    })
  })

  it('signed in with no plan known: authenticated, billing unknown', () => {
    expect(agyAuthStatus({ kind: 'ok' }, null)).toEqual({
      authState: 'authenticated',
      billingType: 'unknown'
    })
  })

  it('signed out: unauthenticated, a login owed, agy’s text', () => {
    expect(agyAuthStatus({ kind: 'signed-out', message: 'Authentication required' }, tier)).toEqual(
      {
        authState: 'unauthenticated',
        billingType: 'unknown',
        requiresLogin: true,
        error: 'Authentication required'
      }
    )
  })

  it('an unknown answer is never signed out (ADR-021 "Probe")', () => {
    for (const result of [
      { kind: 'failed', error: 'timed out' } as const,
      { kind: 'not-installed' } as const
    ]) {
      const status = agyAuthStatus(result, tier)
      expect(status.authState).toBe('unknown')
      expect(status.requiresLogin).toBeUndefined()
    }
    expect(agyAuthStatus({ kind: 'not-installed' }, null)).toEqual({
      authState: 'unknown',
      billingType: 'unknown',
      notInstalled: true
    })
    expect(agyAuthStatus({ kind: 'failed', error: 'timed out' }, null)).toEqual({
      authState: 'unknown',
      billingType: 'unknown',
      error: 'timed out'
    })
  })
})

describe('AntigravityAuthProvider', () => {
  it('drives agy’s own sign-in; no account or vendor method (agy holds one account itself)', () => {
    const provider: EngineAuthProvider = new AntigravityAuthProvider()
    for (const method of ['signIn', 'submitCode', 'cancelSignIn', 'signInStatus'] as const) {
      expect(typeof provider[method]).toBe('function')
    }
    for (const method of [
      'addAccount',
      'switchAccount',
      'deleteAccount',
      'listVendorAuthOptions',
      'setVendorApiKey',
      'listVendorCredentialIds',
      'oauthAuthorize',
      'deviceCodeStart',
      'deviceCodeStatus',
      'oauthCallback',
      'removeVendorAuth',
      'cancelVendorOauth'
    ] as const) {
      expect(provider[method]).toBeUndefined()
    }
    expect(`antigravity:${AGY_AUTH_VENDOR_ID}`).toBe(AGY_AUTH_PROVIDER_ID)
  })

  it('the sign-in flow answers in the driven sign-in shape (the link only while awaiting a code)', () => {
    const none = { account: null, error: null }
    expect(agyFlowState({ phase: 'idle' })).toEqual({ status: 'idle', ...none })
    expect(agyFlowState({ phase: 'starting' })).toEqual({ status: 'authorizing', ...none })
    expect(agyFlowState({ phase: 'verifying' })).toEqual({ status: 'authorizing', ...none })
    expect(agyFlowState({ phase: 'awaiting-code', url: 'https://accounts.google.com/x' })).toEqual({
      status: 'authorizing',
      ...none,
      manualUrl: 'https://accounts.google.com/x'
    })
    expect(agyFlowState({ phase: 'succeeded' })).toEqual({ status: 'success', ...none })
    expect(agyFlowState({ phase: 'failed', error: 'no' })).toEqual({
      status: 'error',
      account: null,
      error: 'no'
    })
    expect(agyFlowState({ phase: 'verifying', flowId: 'f1' })).toEqual({
      status: 'authorizing',
      ...none,
      flowId: 'f1'
    })
  })

  it('delegates to the flow, naming the flow: start, submit, status, cancel', async () => {
    const flow = {
      start: vi.fn(async () => ({
        phase: 'awaiting-code',
        url: 'https://accounts.google.com/x',
        flowId: 'f1'
      })),
      submit: vi.fn(async () => ({ phase: 'verifying', flowId: 'f1' })),
      status: vi.fn(() => ({ phase: 'succeeded', flowId: 'f1' })),
      cancel: vi.fn(async () => {})
    }
    const provider = new AntigravityAuthProvider(flow as never)
    const started = await provider.signIn()
    expect(started.manualUrl).toBe('https://accounts.google.com/x')
    expect(started.flowId).toBe('f1')
    expect((await provider.submitCode('the-code', 'f1')).status).toBe('authorizing')
    expect(flow.submit).toHaveBeenCalledWith('the-code', 'f1')
    expect((await provider.signInStatus('f1')).status).toBe('success')
    expect(flow.status).toHaveBeenCalledWith('f1')
    await provider.cancelSignIn('f1')
    expect(flow.cancel).toHaveBeenCalledWith('f1')
  })

  it('signed in: one initialize and one session/list on the auxiliary agy, and the plan from the catalog', async () => {
    noteAgyCatalogFromSession(sessionNewAnswer(), '1.5.22')
    // That answer already said "signed in"; an explicit re-check asks agy itself.
    invalidateAgyProbe()
    await expect(antigravityAuthProvider.probe()).resolves.toEqual({
      google: { authState: 'authenticated', billingType: 'subscription', label: 'Google AI Pro' }
    })
    expect(agents).toHaveLength(1)
    expect(methods(agents[0])).toEqual(['initialize', 'session/list'])
  })

  it('signed out: unauthenticated with agy’s text, from one session/list', async () => {
    signedIn = false
    await expect(antigravityAuthProvider.probe()).resolves.toEqual({
      google: {
        authState: 'unauthenticated',
        billingType: 'unknown',
        requiresLogin: true,
        error: 'Authentication required'
      }
    })
    expect(methods(agents[0])).toEqual(['initialize', 'session/list'])
  })

  it('while agy is believed signed out nothing spawns; a re-check that finds it signed in resolves once', async () => {
    const resolved = vi.fn()
    onAgySignInResolved(resolved)
    noteAgySignedOut('Authentication required')
    signedIn = true
    // Believed signed out: neither the catalog nor the provider spawns an agy (review MAJOR 1).
    await expect(discoverAgyModels()).resolves.toEqual([])
    await expect(antigravityAuthProvider.probe()).resolves.toMatchObject({
      google: { authState: 'unauthenticated' }
    })
    expect(agents).toHaveLength(0)
    // "Check again": one session/list, signed in, the resolution once.
    invalidateAgyProbe()
    await expect(antigravityAuthProvider.probe()).resolves.toMatchObject({
      google: { authState: 'authenticated' }
    })
    expect(resolved).toHaveBeenCalledTimes(1)
    expect(agents.flatMap(methods)).toEqual(['initialize', 'session/list'])
    // The catalog may ask now: one session/new, on the reader that is still up.
    expect((await discoverAgyModels()).length).toBeGreaterThan(0)
    expect(resolved).toHaveBeenCalledTimes(1)
  })

  it('a list job and the catalog probe queued together share one reader (review MINOR 2)', async () => {
    const list = host.run((api) => api.listSessions(), { label: 'list', timeoutMs: 30_000 })
    const catalog = discoverAgyModels()
    await Promise.all([list, catalog])
    expect(agents).toHaveLength(1)
    expect(methods(agents[0])).toEqual(['initialize', 'session/list', 'session/new'])
  })

  it('the catalog probe sends initialize and one session/new, never a close (P-M2: a hidden conversation is the residual)', async () => {
    expect((await discoverAgyModels()).length).toBeGreaterThan(0)
    expect(agents).toHaveLength(1)
    expect(methods(agents[0])).toEqual(['initialize', 'session/new'])
    // It proved the sign-in too: the provider answers without another spawn.
    await expect(antigravityAuthProvider.probe()).resolves.toMatchObject({
      google: { authState: 'authenticated' }
    })
    expect(agents).toHaveLength(1)
  })
})
