/**
 * @vitest-environment node
 *
 * `ClaudeSession.capabilities.voice` follows the spawned binary and the host.
 *
 * Cloud dictation needs ClaudeUI's `dictate` patch (ADR-127); Anthropic's own
 * binary answers the `dictate` control request with "Unsupported control
 * request subtype", and then voice is the on-device worker (ADR-101), which
 * needs a host the speech pack supports. So the HONEST per-session value
 * (ADR-030) is the static Claude flag AND (the patch OR a speech runtime here).
 * Every mic gate (InputBox, `voice:start-*` IPC, remote `voice:start`) reads
 * this value.
 *
 * Mock scaffold mirrors `claude-session-snapshot-fallback.test.ts`.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const { harnessHasPatch } = vi.hoisted(() => ({ harnessHasPatch: vi.fn((_name: string) => true) }))

vi.mock('electron', async () => await import('../../../test/stubs/electron-shim'))

vi.mock('../../sdk/harness', () => ({
  harnessHasPatch,
  readHarnessInfo: () => ({ version: '0.0.0-test', patches: new Set<string>() }),
  getCliVersion: (): string => '0.0.0-test'
}))
vi.mock('../../sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../sdk')>()
  return {
    ...actual,
    query: vi.fn(),
    locateBunClaude: (): string => __filename,
    getCliVersion: (): string => '0.0.0-test'
  }
})

vi.mock('../../opencode/OpencodeServerManager', () => ({
  opencodeServerManager: {
    setServerStartedHook: () => {},
    isBinaryAvailable: (): boolean => false
  }
}))
vi.mock('../cross-engine-dispatcher', () => ({
  crossEngineDispatcher: { dispatch: vi.fn(), resolveApproval: vi.fn(), disposeFor: vi.fn() },
  crossEngineDispatchAvailable: (): boolean => true
}))
vi.mock('../logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}))
vi.mock('../ui-config', () => ({
  saveSlashCommands: vi.fn(),
  loadEngineConfig: vi.fn(() => ({}))
}))
vi.mock('../claude-mcp', () => ({
  loadMcpServers: vi.fn(() => ({})),
  readDisabledMcpServers: vi.fn(() => [])
}))
vi.mock('../session-history', () => ({
  computeTokenMetrics: vi.fn(async () => ({ totalTokens: 0, totalCostUsd: 0 }))
}))
vi.mock('../subagent-watcher', () => ({ unwatchAllSubagents: vi.fn() }))
vi.mock('../context-window', () => ({ getContextWindowSize: vi.fn(() => 200000) }))
vi.mock('../usage-fetcher', () => ({
  usageFetcher: { fetch: vi.fn(async () => null) }
}))
vi.mock('../usage-provider', () => ({ resolveUsageProvider: vi.fn() }))

// Import AFTER mocks.
import { ClaudeSession } from '../claude-session'
import { onHostPlatform } from '../../../test/helpers/host-platform'
import { resolveClaudeCapabilities } from '../../../shared/model-capabilities'

beforeEach(() => {
  harnessHasPatch.mockReset()
})

// win32-arm64 has no speech runtime (ADR-101 §8); darwin-arm64 has one.
const NO_RUNTIME = ['win32', 'arm64'] as const

describe('ClaudeSession.capabilities.voice', () => {
  it('is on when the binary it would spawn carries the dictate patch, even with no speech runtime', () => {
    harnessHasPatch.mockReturnValue(true)
    const session = new ClaudeSession('rid-voice-patched', null, '/tmp/proj')
    expect(onHostPlatform(...NO_RUNTIME, () => session.capabilities.voice)).toBe(true)
    expect(harnessHasPatch).toHaveBeenCalledWith('dictate')
  })

  it('is on without the patch where on-device voice runs', () => {
    harnessHasPatch.mockReturnValue(false)
    const session = new ClaudeSession('rid-voice-on-device', null, '/tmp/proj')
    expect(onHostPlatform('darwin', 'arm64', () => session.capabilities.voice)).toBe(true)
  })

  it('is off with neither, and nothing else changes', () => {
    harnessHasPatch.mockReturnValue(false)
    const session = new ClaudeSession('rid-voice-official', null, '/tmp/proj')
    const caps = onHostPlatform(...NO_RUNTIME, () => session.capabilities)
    expect(caps.voice).toBe(false)
    expect(caps).toEqual({ ...resolveClaudeCapabilities('default'), voice: false })
  })

  it('reaches every client through the status the session publishes', () => {
    harnessHasPatch.mockReturnValue(false)
    const session = new ClaudeSession('rid-voice-status', null, '/tmp/proj')
    expect(onHostPlatform(...NO_RUNTIME, () => session.status.capabilities.voice)).toBe(false)
  })
})
