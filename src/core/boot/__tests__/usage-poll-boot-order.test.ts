/**
 * @vitest-environment node
 *
 * WHEN the usage poll starts, relative to the host applying the active
 * credential dir (S2e round 2).
 *
 * `usageFetcher.startPolling()` used to run inside `registerSessionIpc`, which
 * `startCoreServices` calls well BEFORE `afterSessionGraph` — the hook where the
 * desktop runs `accountManager.init()` and therefore `applyActive()` /
 * `setSecurestorageEnv({ dir })`. Two things went wrong with that order, and
 * neither is visible in a passing app:
 *
 *  1. the first `trackActiveAccount()` saw NO dir, took the single-account path
 *     and settled S2e's one-shot repair marker as done before it had ever run;
 *  2. the account-switch listener was already subscribed when the boot-time
 *     apply landed, so every launch fired a second, pointless `fetch()`.
 *
 * The graph around `startCoreServices` is mocked: the subject is the ORDER of two
 * calls, not anything either of them does.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

const usageMocks = vi.hoisted(() => ({
  usageFetcher: {
    setSessionGetter: vi.fn(),
    setIntervalSecs: vi.fn(),
    startPolling: vi.fn(),
    fetch: vi.fn(async () => null)
  }
}))
vi.mock('../../services/media-jobs', () => ({
  mediaJobs: {
    configure: vi.fn(),
    rekey: vi.fn(),
    onSessionRemoved: vi.fn(),
    shutdown: vi.fn(),
    stop: vi.fn(() => false)
  }
}))
// Antigravity's history reader: it spawns `agy acp` on demand and subscribes to harness
// changes; boot only starts it and core stop stops it.
vi.mock('../../antigravity/agy-aux', () => ({
  agyAuxHost: { start: vi.fn(), stop: vi.fn() }
}))
// The boot sweep of a crashed delete's private HOME (Antigravity, ADR-025): a no-op here.
vi.mock('../../antigravity/agy-conversations-cli', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  sweepStaleAgyCleanHomes: vi.fn(async () => {})
}))
vi.mock('../../services/usage-fetcher', () => usageMocks)

vi.mock('../../services/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), applyFilter: vi.fn() }
}))

const bootMocks = vi.hoisted(() => ({
  sessionManager: { get: () => undefined, forEach: () => {} }
}))
vi.mock('../../ipc/session.ipc', () => ({
  registerSessionIpc: vi.fn(() => bootMocks.sessionManager)
}))
vi.mock('../../ipc/terminal.ipc', () => ({ registerTerminalIpc: vi.fn() }))
vi.mock('../../ipc/automation.ipc', () => ({ registerAutomationIpc: vi.fn(() => ({})) }))
vi.mock('../../ipc/webauthn.ipc', () => ({ registerWebauthnIpc: vi.fn() }))
vi.mock('../../ipc/authcfg.ipc', () => ({ registerAuthcfgIpc: vi.fn() }))
vi.mock('../../ipc/remote-view-commands', () => ({ registerRemoteViewIpc: vi.fn() }))
vi.mock('../../ipc/app-relaunch-commands', () => ({ registerAppRelaunchIpc: vi.fn() }))
vi.mock('../../ipc/ide-commands', () => ({ registerIdeIpc: vi.fn() }))
vi.mock('../../ipc/remote-handlers', () => ({ registerRemoteHandlers: vi.fn() }))
vi.mock('../../ipc/command-registry', () => ({ hostConnection: vi.fn(() => ({})) }))
vi.mock('../../services/remote-server', () => ({
  RemoteServer: class {
    terminalSink = vi.fn()
    setIdeService = vi.fn()
  }
}))
vi.mock('../../services/app-update', () => ({
  appUpdater: {
    start: vi.fn(),
    stop: vi.fn(),
    settingsChanged: vi.fn(),
    onChanged: vi.fn(() => () => {})
  }
}))
vi.mock('../../services/remote-dispatcher', () => ({ RemoteDispatcher: class {} }))
vi.mock('../../services/tailscale-manager', () => ({ TailscaleManager: class {} }))
vi.mock('../../services/terminal-service', () => ({ terminalService: { setRemoteSink: vi.fn() } }))
vi.mock('../../services/vscode-web-service', () => ({
  vscodeWebService: { setHostActor: vi.fn() }
}))
vi.mock('../../opencode/OpencodeServerManager', () => ({
  opencodeServerManager: {
    setServerStartedHook: vi.fn(),
    setMediaStart: vi.fn(),
    setCallerSessionLookup: vi.fn(),
    setDispatchAgent: vi.fn(),
    setHandBack: vi.fn(),
    setXAgentCaller: vi.fn()
  }
}))
vi.mock('../../services/cross-engine-dispatcher', () => ({
  crossEngineDispatcher: { dispatch: vi.fn(), configureParents: vi.fn(() => () => {}) }
}))
vi.mock('../../auth/vault/CredentialSync', () => ({
  credentialSync: {
    start: vi.fn(async () => {}),
    configure: vi.fn(),
    getStatus: vi.fn(async () => ({ activeId: null, accounts: [] }))
  }
}))
vi.mock('../../shared-providers', () => ({
  sharedProviderService: { syncAll: vi.fn(async () => {}), configure: vi.fn() }
}))
vi.mock('../host-anchor', () => ({
  createHostAnchor: vi.fn(() => ({ reconcileAndAutostart: vi.fn(async () => {}) }))
}))

beforeEach(() => {
  vi.clearAllMocks()
})

describe('the usage poll and the active credential dir', () => {
  it('starts polling only after the host has applied the active account', async () => {
    const { startCoreServices } = await import('../core-services')
    const afterSessionGraph = vi.fn()

    startCoreServices({
      remoteAccessDisabled: true,
      authDeps: {} as never,
      autostart: false,
      afterSessionGraph
    })

    expect(afterSessionGraph).toHaveBeenCalledTimes(1)
    expect(usageMocks.usageFetcher.startPolling).toHaveBeenCalledTimes(1)
    // THE CONTRACT. `afterSessionGraph` is where the desktop applies the
    // active credential dir; nothing may resolve an account
    // identity — or subscribe to the switch that changes it — before it.
    expect(afterSessionGraph.mock.invocationCallOrder[0]).toBeLessThan(
      usageMocks.usageFetcher.startPolling.mock.invocationCallOrder[0]
    )
  })

  it('starts polling on a host that wires nothing after the session graph', async () => {
    // `claudeui-server` passes no hook, and it still has to poll.
    const { startCoreServices } = await import('../core-services')

    startCoreServices({ remoteAccessDisabled: true, authDeps: {} as never, autostart: false })

    expect(usageMocks.usageFetcher.startPolling).toHaveBeenCalledTimes(1)
  })
})
