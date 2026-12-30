/**
 * Layer 1 unit tests for the web ClaudeAPI adapter.
 *
 * Focus: the git live-watching methods. They used to be `async () => {}`
 * no-ops ("Git polling not supported in remote"), so `gitStatus` in the store
 * stayed null forever and GitChangesPill — which bails on a null status — never
 * rendered on the remote web client at any width. They are now one replace-set
 * verb (`git:watch`, phase 5 S2) which the remote server routes into the shared
 * gitWatchRegistry as this connection'''s interest.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest'
import { createWebSocketApi } from '../api-adapter'
import { SyncClient } from '../../core/shared/sync/sync-client'
import { API_EVENTS, API_INVOKES } from '../../shared/api-invoke-table'
import type { RemoteConnection } from '../connection'

type FakeConnection = {
  invoke: ReturnType<typeof vi.fn>
  invokeWithProgress: ReturnType<typeof vi.fn>
  on: RemoteConnection['on']
  passkeyAvailable: ReturnType<typeof vi.fn>
  stepUpWithPasskey: ReturnType<typeof vi.fn>
  whenCredentialsChanged: ReturnType<typeof vi.fn>
  sendVoiceAudio: ReturnType<typeof vi.fn>
  /** Push a server event to the api's listeners. */
  push: (channel: string, ...args: unknown[]) => void
  /** Fire the close-4008 waiter the password-rotation path races against. */
  closeWithCredentialsChanged: () => void
}

/**
 * Fake transport around the REAL protocol core — the adapter now registers its
 * listeners on the connection's SyncClient, so `push` delivers an event exactly
 * the way a server frame does (readiness gate opened: the app is "mounted").
 */
function makeConnection(): FakeConnection {
  const sync = new SyncClient({ requestResync: () => {} })
  sync.markReady()
  let seq = 0
  const credentialsChangedWaiters: (() => void)[] = []
  return {
    invoke: vi.fn(async () => undefined),
    invokeWithProgress: vi.fn(async () => undefined),
    on: (channel) => sync.on(channel),
    passkeyAvailable: vi.fn(() => false),
    stepUpWithPasskey: vi.fn(async () => ({ type: 'step-up-response', ok: true })),
    whenCredentialsChanged: vi.fn(
      () => new Promise<void>((resolve) => credentialsChangedWaiters.push(resolve))
    ),
    sendVoiceAudio: vi.fn(),
    push: (channel, ...args) => sync.receiveEvent({ seq: ++seq, channel, args }),
    closeWithCredentialsChanged: () => {
      for (const resolve of credentialsChangedWaiters.splice(0)) resolve()
    }
  }
}

let connection: FakeConnection
let api: ReturnType<typeof createWebSocketApi>

beforeEach(() => {
  connection = makeConnection()
  api = createWebSocketApi(connection as unknown as RemoteConnection)
})

describe('web api-adapter — git live watching', () => {
  it('watchGit invokes git:watch with the cwd set (GUARD)', async () => {
    await api.watchGit(['/repo/app'])
    expect(connection.invoke).toHaveBeenCalledWith('git:watch', { cwds: ['/repo/app'] })
  })

  it('an empty set is how a client stops watching — there is no stop verb', async () => {
    await api.watchGit([])
    expect(connection.invoke).toHaveBeenCalledWith('git:watch', { cwds: [] })
  })

  it('surfaces a safeHandler error envelope as a rejection', async () => {
    connection.invoke.mockResolvedValueOnce({ ok: false, error: 'not a repo' })
    await expect(api.watchGit(['/repo/app'])).rejects.toThrow('not a repo')
  })

  // The `git:status-update` DELIVERY test moved out of this file with SyncCore
  // phase 4c: the adapter no longer subscribes to replicated channels at all
  // (`shared/sync/client-registry` does, for both clients), so asserting it here
  // would only be re-testing `SyncClient.on`. What remains in this file is the
  // INVOKE surface, which 4c did not touch.
})

describe('web api-adapter — loadSessionHistory progress (ADR-102)', () => {
  it('uses the plain invoke when no callback is given (every other caller unchanged)', async () => {
    await api.loadSessionHistory('sid', 'pk', 'anchor')
    expect(connection.invoke).toHaveBeenCalledWith('session:load-history', 'sid', 'pk', 'anchor')
    expect(connection.invokeWithProgress).not.toHaveBeenCalled()
  })

  it('passes the callback through to invokeWithProgress with the same wire args', async () => {
    const onProgress = vi.fn()
    connection.invokeWithProgress.mockResolvedValueOnce({ messages: [] })
    await expect(api.loadSessionHistory('sid', 'pk', undefined, onProgress)).resolves.toEqual({
      messages: []
    })
    expect(connection.invokeWithProgress).toHaveBeenCalledWith(
      'session:load-history',
      ['sid', 'pk', undefined],
      onProgress
    )
    expect(connection.invoke).not.toHaveBeenCalled()
  })
})

describe('web api-adapter — session load channels (ADR-102 Arc 2)', () => {
  it('loadSessionHistory carries the options as a 4th wire arg only when given', async () => {
    await api.loadSessionHistory('sid', 'pk', undefined, undefined, { deferStatusLine: true })
    expect(connection.invoke).toHaveBeenLastCalledWith(
      'session:load-history',
      'sid',
      'pk',
      undefined,
      { deferStatusLine: true }
    )
    // No options: the exact 3-arg call an old host understands.
    await api.loadSessionHistory('sid', 'pk', 'anchor')
    expect(connection.invoke.mock.lastCall).toEqual(['session:load-history', 'sid', 'pk', 'anchor'])

    const onProgress = vi.fn()
    await api.loadSessionHistory('sid', 'pk', undefined, onProgress, { deferStatusLine: true })
    expect(connection.invokeWithProgress).toHaveBeenLastCalledWith(
      'session:load-history',
      ['sid', 'pk', undefined, { deferStatusLine: true }],
      onProgress
    )
  })

  it('loadSessionStatusLine is a plain invoke, or invokeWithProgress with a callback', async () => {
    await api.loadSessionStatusLine('sid', 'pk')
    expect(connection.invoke).toHaveBeenLastCalledWith('session:load-status-line', 'sid', 'pk')
    expect(connection.invokeWithProgress).not.toHaveBeenCalled()

    const onProgress = vi.fn()
    await api.loadSessionStatusLine('sid', 'pk', onProgress)
    expect(connection.invokeWithProgress).toHaveBeenLastCalledWith(
      'session:load-status-line',
      ['sid', 'pk'],
      onProgress
    )
  })
})

describe('web api-adapter — worktree manager (ADR-112)', () => {
  it('inventory / inspect are plain unwrapped invokes', async () => {
    connection.invoke.mockResolvedValueOnce({ ok: true, data: { entries: [] } })
    await expect(api.inventoryWorktrees('/repo')).resolves.toEqual({ entries: [] })
    expect(connection.invoke).toHaveBeenLastCalledWith('worktree:inventory', '/repo')

    connection.invoke.mockResolvedValueOnce({ ok: true, data: { uniqueCommits: 1 } })
    await api.inspectWorktree('/repo', 'id-1')
    expect(connection.invoke).toHaveBeenLastCalledWith('worktree:inspect', '/repo', 'id-1')
  })

  it('createWorktree always rides invokeWithProgress (the channel is withProgress, so the 30 s timeout slides), forwards the base, and unwraps the envelope', async () => {
    connection.invokeWithProgress.mockResolvedValueOnce({ ok: true, data: { worktreePath: '/wt' } })
    await expect(
      api.createWorktree('/repo/app', 'feature-x', { base: 'default' })
    ).resolves.toEqual({
      worktreePath: '/wt'
    })
    expect(connection.invoke).not.toHaveBeenCalled()
    expect(connection.invokeWithProgress).toHaveBeenLastCalledWith(
      'worktree:create',
      ['/repo/app', 'feature-x', { base: 'default' }],
      expect.any(Function)
    )

    connection.invokeWithProgress.mockResolvedValueOnce({ ok: false, error: 'permission denied' })
    await expect(api.createWorktree('/repo/app', 'x')).rejects.toThrow('permission denied')
  })

  it('the legacy removeWorktree always rides invokeWithProgress (the channel is withProgress) with a no-op callback, and unwraps the envelope', async () => {
    connection.invokeWithProgress.mockResolvedValueOnce({
      ok: true,
      data: { id: '/wt', outcome: 'removed' }
    })
    await expect(api.removeWorktree('/wt', 'feat', '/repo')).resolves.toEqual({
      id: '/wt',
      outcome: 'removed'
    })
    expect(connection.invoke).not.toHaveBeenCalled()
    expect(connection.invokeWithProgress).toHaveBeenLastCalledWith(
      'worktree:remove',
      ['/wt', 'feat', '/repo'],
      expect.any(Function)
    )
    const cb = connection.invokeWithProgress.mock.lastCall![2] as (p: unknown) => void
    expect(() => cb({ done: 1, total: 2, phase: 'x' })).not.toThrow()

    connection.invokeWithProgress.mockResolvedValueOnce({ ok: false, error: 'nope' })
    await expect(api.removeWorktree('/wt', 'feat', '/repo')).rejects.toThrow('nope')
  })

  it('removeWorktrees / measureWorktree use invokeWithProgress only when given a callback, and unwrap the envelope', async () => {
    connection.invoke.mockResolvedValueOnce({ ok: true, data: [] })
    await api.removeWorktrees('/repo', ['a'])
    expect(connection.invoke).toHaveBeenLastCalledWith('worktree:remove-many', '/repo', ['a'])
    expect(connection.invokeWithProgress).not.toHaveBeenCalled()

    const onProgress = vi.fn()
    connection.invokeWithProgress.mockResolvedValueOnce({
      ok: true,
      data: [{ id: 'a', outcome: 'removed' }]
    })
    await expect(api.removeWorktrees('/repo', ['a'], onProgress)).resolves.toEqual([
      { id: 'a', outcome: 'removed' }
    ])
    expect(connection.invokeWithProgress).toHaveBeenLastCalledWith(
      'worktree:remove-many',
      ['/repo', ['a']],
      onProgress
    )

    connection.invokeWithProgress.mockResolvedValueOnce({ ok: false, error: 'nope' })
    await expect(api.measureWorktree('/repo', 'a', onProgress)).rejects.toThrow('nope')
    expect(connection.invokeWithProgress).toHaveBeenLastCalledWith(
      'worktree:measure',
      ['/repo', 'a'],
      onProgress
    )
  })
})

describe('web api-adapter — voice transport', () => {
  // The microphone is the renderer's (lib/voice/voice-controller.ts); the adapter
  // is only the transport, and the capture's audio rides the lane frame rather
  // than an invoke.
  it('voiceStart binds the capture with voice:start', async () => {
    await api.voiceStart('rid-1', 'en')
    expect(connection.invoke).toHaveBeenCalledWith('voice:start', 'rid-1', 'en')
  })

  it('voiceAudio sends a voice-audio lane frame, never an invoke', () => {
    api.voiceAudio('rid-1', 'AAEC')
    expect(connection.sendVoiceAudio).toHaveBeenCalledWith('AAEC')
    expect(connection.invoke).not.toHaveBeenCalled()
  })

  it('voiceStop ends the capture with voice:stop', async () => {
    await api.voiceStop('rid-1')
    expect(connection.invoke).toHaveBeenCalledWith('voice:stop')
  })

  it('a refused voice:start rejects, so the controller can release the microphone', async () => {
    connection.invoke.mockRejectedValueOnce(new Error('Provider does not support voice'))
    await expect(api.voiceStart('rid-1', 'en')).rejects.toThrow(/does not support voice/)
  })

  it('voiceStart carries the client preview choice as the verb third argument (ADR-101 section 7)', async () => {
    await api.voiceStart('rid-1', 'en', { preview: false })
    expect(connection.invoke).toHaveBeenCalledWith('voice:start', 'rid-1', 'en', { preview: false })
    connection.invoke.mockClear()
    await api.voiceStart('rid-1', 'en', { preview: true })
    expect(connection.invoke).toHaveBeenCalledWith('voice:start', 'rid-1', 'en', { preview: true })
  })
})

describe('web api-adapter — the on-device speech pack (ADR-101 section 6)', () => {
  it('maps all four verbs to their channels, with no arguments and the result untouched', async () => {
    const status = { state: 'missing', packId: 'p', label: 'l', approxBytes: 7 }
    connection.invoke.mockResolvedValueOnce(status)
    await expect(api.voicePackStatus()).resolves.toBe(status)
    expect(connection.invoke).toHaveBeenLastCalledWith('voice:pack-status')

    connection.invoke.mockResolvedValueOnce({ status: 'installed' })
    await expect(api.voicePackInstall()).resolves.toEqual({ status: 'installed' })
    expect(connection.invoke).toHaveBeenLastCalledWith('voice:pack-install')

    connection.invoke.mockResolvedValueOnce({ status: 'cancelled' })
    await expect(api.voicePackInstallCancel()).resolves.toEqual({ status: 'cancelled' })
    expect(connection.invoke).toHaveBeenLastCalledWith('voice:pack-install-cancel')

    connection.invoke.mockResolvedValueOnce({ status: 'removed' })
    await expect(api.voicePackRemove()).resolves.toEqual({ status: 'removed' })
    expect(connection.invoke).toHaveBeenLastCalledWith('voice:pack-remove')
  })

  it('a registry refusal rejects as it came, so the callers can tell admin from a failure', async () => {
    connection.invoke.mockRejectedValueOnce(
      new Error('Permission denied: "voice:pack-install" requires the "admin" capability')
    )
    await expect(api.voicePackInstall()).rejects.toThrow(/^Permission denied/)
  })
})

describe('web api-adapter — passkeys (ADR-052)', () => {
  it('maps all SIX verbs to their channels (GUARD: this is the only surface with the two register verbs)', async () => {
    await api.webauthnCredentials()
    expect(connection.invoke).toHaveBeenCalledWith('webauthn:credentials')
    await api.webauthnRename('cred-1', 'Phone')
    expect(connection.invoke).toHaveBeenCalledWith('webauthn:rename', 'cred-1', 'Phone')
    await api.webauthnRevoke('cred-1')
    expect(connection.invoke).toHaveBeenCalledWith('webauthn:revoke', 'cred-1')
    await api.webauthnMintEnrollToken()
    expect(connection.invoke).toHaveBeenCalledWith('webauthn:mint-enroll-token')
    await api.webauthnRegisterOptions()
    expect(connection.invoke).toHaveBeenCalledWith('webauthn:register-options')
    const payload = { response: { id: 'c' }, nickname: null } as never
    await api.webauthnRegisterVerify(payload)
    expect(connection.invoke).toHaveBeenCalledWith('webauthn:register-verify', payload)
  })

  it('never unwraps a webauthn result (they are not safeHandler envelopes)', async () => {
    // `webauthn:register-verify` legitimately answers `{ok:false, error}` as
    // DATA. Routing it through `unwrap()` would turn a "that key did not
    // verify" answer into a thrown transport error and lose the reason.
    connection.invoke.mockResolvedValueOnce({ ok: false, error: 'malformed' })
    await expect(api.webauthnRegisterVerify({ response: {} } as never)).resolves.toEqual({
      ok: false,
      error: 'malformed'
    })
  })

  it('merges the client-side passkey hint into terminal availability', async () => {
    connection.invoke.mockResolvedValueOnce({
      allowed: true,
      granted: false,
      needsStepUp: true,
      stepUp: null
    })
    connection.passkeyAvailable.mockReturnValue(true)
    // The host cannot answer this: whether a ceremony is possible depends on
    // this browser's origin and this socket's auth method, neither of which
    // `terminal:availability` knows about.
    await expect(api.terminalAvailability()).resolves.toMatchObject({
      needsStepUp: true,
      passkey: true
    })
  })

  it('passkey step-up goes through the connection, with no local pre-checks', async () => {
    connection.stepUpWithPasskey.mockResolvedValue({
      type: 'step-up-response',
      ok: false,
      code: 'throttled',
      error: 'Too many attempts',
      retryable: false
    })
    await expect(api.terminalStepUpPasskey()).resolves.toEqual({
      ok: false,
      code: 'throttled',
      error: 'Too many attempts',
      retryable: false,
      expiresAt: undefined
    })
    // Unlike the password path, nothing is probed first — the challenge request
    // IS the probe, and guessing client-side could only guess wrong.
    expect(connection.invoke).not.toHaveBeenCalled()
  })
})

describe('web api-adapter — remote-access settings (ADR-054 decision 6)', () => {
  it('READS the config over `authcfg:get`, not the host-anchor channel', async () => {
    // "Routine settings become web-reachable" is unimplementable without a read:
    // a pane cannot administer a surface it cannot render. `authcfg:get` is a
    // QUERY, so it costs no ceremony — the operator sees the tier before being
    // asked to prove presence in order to change it.
    connection.invoke.mockResolvedValueOnce({ stepUpTier: 'strong' })
    await expect(api.getRemoteConfig()).resolves.toMatchObject({ stepUpTier: 'strong' })
    expect(connection.invoke).toHaveBeenCalledWith('authcfg:get')
  })

  it('REFUSES the host-anchor writer locally — it is never on the wire', async () => {
    // `remote:set-config` is the only writer that can reach the `off` master
    // switch and has no remote registration at all. Refusing here (rather than
    // invoking and letting the registry deny it) is what lets the settings pane
    // say WHY, and keeps the structural guarantee visible in this file.
    await expect(api.setRemoteConfig({ authPolicy: 'off' })).rejects.toThrow(/on the host/i)
    await expect(api.setRemotePassword('x')).rejects.toThrow(/Not available in remote mode/)
    await expect(api.clearRemotePassword()).rejects.toThrow(/Not available in remote mode/)
    expect(connection.invoke).not.toHaveBeenCalled()
  })

  it('maps the routine verbs to their channels', async () => {
    // ONE save verb, not one per field (ADR-054 §6 amendment): the editor is a
    // mode, so a Save is a batch.
    connection.invoke.mockResolvedValueOnce({ ok: true, config: { stepUpTier: 'strong' } })
    await api.authcfgApply({ stepUpTier: 'strong', auditRetentionDays: 90 })
    expect(connection.invoke).toHaveBeenCalledWith('authcfg:apply', {
      stepUpTier: 'strong',
      auditRetentionDays: 90
    })
    await api.authcfgEnd()
    expect(connection.invoke).toHaveBeenCalledWith('authcfg:end')
  })

  describe('password rotation — success and disconnection are the same event', () => {
    it('resolves on the normal response (a passkey actor is not disconnected)', async () => {
      connection.invoke.mockResolvedValueOnce({ ok: true })
      await expect(api.authcfgSetPassword('a-long-enough-password')).resolves.toEqual({ ok: true })
      expect(connection.invoke).toHaveBeenCalledWith(
        'authcfg:set-password',
        'a-long-enough-password'
      )
    })

    it('resolves on close-4008 when the ACTOR held the password it rotated', async () => {
      // The server drops every socket holding the old password — the caller
      // included — BEFORE the invoke response goes out. Without the race this
      // would sit out the 30-second invoke timeout on a rotation that worked
      // perfectly, and report a failure for it.
      connection.invoke.mockImplementationOnce(() => new Promise(() => {}))
      const rotating = api.authcfgSetPassword('a-long-enough-password')
      connection.closeWithCredentialsChanged()
      await expect(rotating).resolves.toEqual({ ok: true })
    })

    it('still REJECTS a refused rotation — the close is what never comes', async () => {
      // A dismissed step-up, or a password the server calls too weak: the invoke
      // settles with an error and no socket closes, so the race has one runner.
      connection.invoke.mockRejectedValueOnce(new Error('needs-step-up'))
      await expect(api.authcfgSetPassword('short')).rejects.toThrow('needs-step-up')
    })
  })
})

/**
 * The vendor-OAuth / account / native-OAuth family (ADR-057, S4 + S4-UI).
 *
 * S4 registered all of these on the remote transport, but this adapter still
 * carried the pre-S4 stubs — so the remote UI could not reach a single one of
 * them, and the two WORST stubs failed silently rather than loudly:
 * `vendorAuthSetKey` and `vendorAuthRemove` resolved with `undefined`, so a
 * remote user could "save" an API key that went nowhere. These guards pin the
 * channel names and the safeHandler unwrapping.
 */
describe('web api-adapter — auth / account / vendor-auth reach the remote handlers', () => {
  it('drives the native Claude flow over the wire (the host opens no browser)', async () => {
    connection.invoke.mockResolvedValueOnce({ status: 'authorizing', manualUrl: 'https://x' })
    await expect(api.signIn()).resolves.toMatchObject({ manualUrl: 'https://x' })
    expect(connection.invoke).toHaveBeenCalledWith('auth:sign-in')

    await api.submitOAuthCode('pasted-code')
    expect(connection.invoke).toHaveBeenCalledWith('auth:submit-code', 'pasted-code')

    await api.cancelSignIn()
    expect(connection.invoke).toHaveBeenCalledWith('auth:cancel')
  })

  it('account mutations are real invokes, and addAccount carries pendingSignIn back', async () => {
    connection.invoke.mockResolvedValueOnce({
      enabled: true,
      activeId: 'a1',
      accounts: [],
      pendingSignIn: { status: 'authorizing', account: null, error: null, manualUrl: 'https://m' }
    })
    await expect(api.addAccount()).resolves.toMatchObject({
      pendingSignIn: { manualUrl: 'https://m' }
    })
    expect(connection.invoke).toHaveBeenCalledWith('account:add')

    await api.setMultiAccountEnabled(true)
    expect(connection.invoke).toHaveBeenCalledWith('account:set-enabled', true)
    await api.switchAccount('a2')
    expect(connection.invoke).toHaveBeenCalledWith('account:switch', 'a2')
    await api.deleteAccount('a2')
    expect(connection.invoke).toHaveBeenCalledWith('account:delete', 'a2')
  })

  it('vendor-auth verbs invoke their channels and unwrap the safeHandler envelope', async () => {
    connection.invoke.mockResolvedValueOnce({ ok: true, data: { openai: [{ type: 'oauth' }] } })
    await expect(api.vendorAuthListOptions('pi')).resolves.toEqual({
      openai: [{ type: 'oauth' }]
    })
    expect(connection.invoke).toHaveBeenCalledWith('vendor-auth:list-options', 'pi')

    connection.invoke.mockResolvedValueOnce({ ok: true, data: { url: 'u', method: 'auto' } })
    await api.vendorAuthOauthAuthorize('pi', 'openai-codex', 0)
    expect(connection.invoke).toHaveBeenCalledWith(
      'vendor-auth:oauth-authorize',
      'pi',
      'openai-codex',
      0,
      undefined
    )

    // Slice 7: the device-code START carries back only display material, and the
    // WAIT is the ordinary callback with an empty code — one new channel, not two.
    connection.invoke.mockResolvedValueOnce({
      ok: true,
      data: { verificationUrl: 'https://issuer.test/codex/device', userCode: 'AB-12', expiresAt: 9 }
    })
    await expect(api.vendorAuthDeviceCodeStart('pi', 'openai-codex')).resolves.toEqual({
      verificationUrl: 'https://issuer.test/codex/device',
      userCode: 'AB-12',
      expiresAt: 9
    })
    expect(connection.invoke).toHaveBeenCalledWith(
      'vendor-auth:device-code-start',
      'pi',
      'openai-codex'
    )

    // The WAIT is this poll, not a long `oauth-callback` invoke — that one would
    // be rejected after 30 s by INVOKE_TIMEOUT_MS on the very client that uses
    // device code.
    connection.invoke.mockResolvedValueOnce({ ok: true, data: { state: 'pending' } })
    await expect(api.vendorAuthDeviceCodeStatus('pi')).resolves.toEqual({ state: 'pending' })
    expect(connection.invoke).toHaveBeenCalledWith('vendor-auth:device-code-status', 'pi')

    connection.invoke.mockResolvedValueOnce({ ok: true, data: true })
    await expect(
      api.vendorAuthOauthCallback('pi', 'openai-codex', 0, 'http://localhost:1455/cb?code=c')
    ).resolves.toBe(true)
    expect(connection.invoke).toHaveBeenCalledWith(
      'vendor-auth:oauth-callback',
      'pi',
      'openai-codex',
      0,
      'http://localhost:1455/cb?code=c'
    )
  })

  it('a refused vendor-auth mutation now THROWS instead of resolving silently', async () => {
    connection.invoke.mockResolvedValueOnce({ ok: false, error: 'not permitted' })
    await expect(api.vendorAuthSetKey('pi', 'openai', 'sk-x')).rejects.toThrow('not permitted')
    expect(connection.invoke).toHaveBeenCalledWith('vendor-auth:set-key', 'pi', 'openai', 'sk-x')
  })
})

// ---------------------------------------------------------------------------
// Method → channel parity, both directions
// ---------------------------------------------------------------------------

type AnyFn = (...args: unknown[]) => unknown

/** Call an adapter method by name without widening the ClaudeAPI surface. */
function callMethod(name: string, args: readonly unknown[]): unknown {
  return (api as unknown as Record<string, AnyFn>)[name](...args)
}

/**
 * The FORWARD direction: every wired method, the channel it must reach, and the
 * arguments it must forward — written out rather than derived, because "which
 * channel does this verb speak" is precisely the fact that drifted.
 *
 * The config/agent half of this table is the drift that made it necessary. Those
 * channels have been registered for both transports since the everything-remote
 * ruling (`core/ipc/config-commands.ts`, `capability: 'config'`), but the adapter
 * still answered them with `async () => {}` — so on the web client every
 * engine-config-backed settings pane rendered and then resolved a save that went
 * nowhere. A stub cannot be spotted at the call site; this table can.
 */
const WIRED: ReadonlyArray<{ method: string; channel: string; args: readonly unknown[] }> = [
  // Engine / vendor config (plain handlers — preload uses a bare invoke here).
  { method: 'loadEngineConfig', channel: 'config:load-engine-config', args: ['opencode'] },
  {
    method: 'saveEngineConfig',
    channel: 'config:save-engine-config',
    args: ['opencode', { autoMode: { enabled: true, skipJudge: true } }, 'enableSkipJudge']
  },
  { method: 'loadSharedAutoMode', channel: 'config:load-shared-automode', args: [] },
  {
    method: 'saveSharedAutoMode',
    channel: 'config:save-shared-automode',
    args: [{ trustedDomains: ['files.acme.com'] }]
  },
  { method: 'loadVendorConfig', channel: 'config:load-vendor-config', args: ['anthropic'] },
  {
    method: 'saveVendorConfig',
    channel: 'config:save-vendor-config',
    args: ['anthropic', { endpoint: { baseUrl: 'https://x' } }]
  },
  // opencode engine-native settings + the raw (schema-driven) pair.
  { method: 'loadOpencodeSettings', channel: 'config:load-opencode-settings', args: [] },
  {
    method: 'saveOpencodeSettings',
    channel: 'config:save-opencode-settings',
    args: [{ theme: 'dark' }, { theme: 'light' }]
  },
  { method: 'readOpencodeNativeRaw', channel: 'config:read-opencode-native-raw', args: [] },
  {
    method: 'patchOpencodeNative',
    channel: 'config:patch-opencode-native',
    args: [[{ path: ['model'], value: 'anthropic/x' }]]
  },
  {
    method: 'setOpencodeToolDisabled',
    channel: 'config:set-opencode-tool-disabled',
    args: ['shell', true]
  },
  // pi's raw trio — the in-file precedent this pass extended to its neighbours.
  { method: 'readPiNativeRaw', channel: 'config:read-pi-native-raw', args: [] },
  {
    method: 'patchPiNative',
    channel: 'config:patch-pi-native',
    args: [[{ path: ['thinking'], value: 'high' }]]
  },
  { method: 'writePiNativeText', channel: 'config:write-pi-native-text', args: ['{}\n'] },
  // pi's models.json pair — the same raw shape for the model catalog file.
  { method: 'readPiModelsRaw', channel: 'config:read-pi-models-raw', args: [] },
  {
    method: 'patchPiModels',
    channel: 'config:patch-pi-models',
    args: [[{ path: ['providers', 'my-api', 'models', 0, 'contextWindow'], value: 200_000 }]]
  },
  // ADR-074 §2: one provider's model allowlist; `null` = All models.
  {
    method: 'setProviderModelAllowlist',
    channel: 'models:set-provider-allowlist',
    args: ['pi', 'openrouter', ['z-ai/glm-5.3']]
  },
  // ADR-094: the agent types an engine can spawn (read-only).
  { method: 'listAgentTypes', channel: 'config:list-agent-types', args: ['claude', '/repo/app'] },
  // opencode agent CRUD — five `config` verbs plus one `chat` verb.
  { method: 'listOpencodeAgents', channel: 'opencode-agents:list', args: ['/repo/app'] },
  {
    method: 'readOpencodeAgent',
    channel: 'opencode-agents:read',
    args: ['reviewer', 'global', '/repo/app']
  },
  {
    method: 'saveOpencodeAgent',
    channel: 'opencode-agents:save',
    args: [{ name: 'reviewer', scope: 'global' }, '/repo/app']
  },
  {
    method: 'deleteOpencodeAgent',
    channel: 'opencode-agents:delete',
    args: ['reviewer', 'project', '/repo/app']
  },
  {
    method: 'setOpencodeAgentDisabled',
    channel: 'opencode-agents:set-disabled',
    args: ['reviewer', 'global', '/repo/app', true]
  },
  {
    method: 'generateOpencodeAgent',
    channel: 'opencode-agents:generate',
    args: ['an agent that reviews diffs', '/repo/app']
  },
  // Engine-routed per-vendor auth (S4, ADR-057) — the other block that used to
  // be stubbed here, kept in the table so the two cannot regress separately.
  { method: 'vendorAuthProbe', channel: 'vendor-auth:probe', args: ['opencode'] },
  { method: 'vendorAuthListOptions', channel: 'vendor-auth:list-options', args: ['pi'] },
  { method: 'vendorAuthListKeys', channel: 'vendor-auth:list-keys', args: ['pi'] },
  { method: 'vendorAuthSetKey', channel: 'vendor-auth:set-key', args: ['pi', 'openai', 'sk-x'] },
  {
    method: 'vendorAuthOauthAuthorize',
    channel: 'vendor-auth:oauth-authorize',
    args: ['pi', 'openai-codex', 0, { team: 'x' }]
  },
  {
    method: 'vendorAuthDeviceCodeStart',
    channel: 'vendor-auth:device-code-start',
    args: ['pi', 'openai-codex']
  },
  {
    method: 'vendorAuthDeviceCodeStatus',
    channel: 'vendor-auth:device-code-status',
    args: ['pi']
  },
  {
    method: 'vendorAuthOauthCallback',
    channel: 'vendor-auth:oauth-callback',
    args: ['pi', 'openai-codex', 0, 'code-1']
  },
  { method: 'vendorAuthRemove', channel: 'vendor-auth:remove', args: ['pi', 'openai'] },
  { method: 'vendorAuthOauthCancel', channel: 'vendor-auth:oauth-cancel', args: ['pi'] },

  // Worktrees — `capability: 'git'`, the same one the `git:*` mutations ride.
  // These threw "Worktrees not available in remote mode".
  {
    method: 'getWorktreeStatus',
    channel: 'worktree:status',
    args: ['/repo/app-feature-x', 'abc1234']
  },
  // `createWorktree` and `removeWorktree` ride the progress path (`withProgress` server-side): see
  // the worktree manager describe, they do not reach `connection.invoke`.

  // Automations — one frozen declaration shared by both transports
  // (`core/ipc/automation-commands.ts`, `config`). Plain handlers, so preload
  // uses a bare invoke and so does the adapter.
  { method: 'listAutomations', channel: 'automation:list', args: [] },
  {
    method: 'saveAutomation',
    channel: 'automation:save',
    args: [{ id: 'nightly', name: 'Nightly review', schedule: '0 3 * * *' }]
  },
  { method: 'deleteAutomation', channel: 'automation:delete', args: ['nightly'] },
  { method: 'runAutomationNow', channel: 'automation:run-now', args: ['nightly'] },
  { method: 'toggleAutomation', channel: 'automation:toggle', args: ['nightly', false] },
  { method: 'listAutomationRuns', channel: 'automation:list-runs', args: ['nightly'] },
  {
    method: 'loadAutomationRunHistory',
    channel: 'automation:load-run-history',
    args: ['nightly', 'run-1']
  },
  { method: 'cancelAutomationRun', channel: 'automation:cancel', args: ['nightly'] },
  { method: 'dismissAutomationRun', channel: 'automation:dismiss-run', args: ['nightly', 'run-1'] },
  {
    method: 'sendAutomationMessage',
    channel: 'automation:send-message',
    args: ['nightly', 'stop after this step']
  },

  // MCP writes — `config`, both transports. The three LIVE verbs (a running
  // session) are safeHandler-wrapped; the three FILE verbs are plain handlers.
  { method: 'mcpToggleServer', channel: 'mcp:toggle', args: ['sess-1', 'lsphub', false] },
  { method: 'mcpReconnectServer', channel: 'mcp:reconnect', args: ['sess-1', 'lsphub'] },
  {
    method: 'mcpSetServers',
    channel: 'mcp:set-servers',
    args: ['sess-1', { lsphub: { command: 'lsphub' } }]
  },
  {
    method: 'saveMcpServers',
    channel: 'mcp:save-servers',
    args: ['project', { lsphub: { command: 'lsphub' } }, '/repo/app']
  },
  {
    method: 'removeMcpServer',
    channel: 'mcp:remove-server',
    args: ['project', 'lsphub', '/repo/app']
  },
  {
    method: 'mcpToggleDisabled',
    channel: 'mcp:toggle-disabled',
    args: ['/repo/app', 'lsphub', true]
  },
  // McpDialog's native writes and catalog-backed list: the browser client drives the same
  // channels as the desktop. The reload verb is safeHandler-wrapped (unwrapped); the rest are plain.
  { method: 'loadMcpCatalog', channel: 'mcp:load-catalog', args: ['/repo/app'] },
  {
    method: 'mcpCliAdd',
    channel: 'mcp:cli-add',
    args: ['user', 'lsphub', { command: 'lsphub' }, '/repo/app']
  },
  { method: 'mcpCliRemove', channel: 'mcp:cli-remove', args: ['project', 'lsphub', '/repo/app'] },
  {
    method: 'mcpReloadServers',
    channel: 'mcp:reload',
    args: ['sess-1', { name: 'lsphub', present: true }]
  },

  // The unified provider list (ADR-065 phase 6) — a READ, declared in the same
  // shared module as the writes below so the phone gets it too, and unwrapped
  // because its handler is safeHandler-wrapped.
  { method: 'listProviderRegistry', channel: 'provider-registry:list', args: [] },

  // Shared-provider writes — `config` since ADR-056, registered beside the three
  // reads that were already wired (`core/ipc/auth-commands.ts`).
  {
    method: 'saveSharedProvider',
    channel: 'shared-provider:save',
    args: [{ id: 'local', name: 'Local', kind: 'custom', models: [{ id: 'local-1' }] }]
  },
  {
    method: 'probeSharedEndpoint',
    channel: 'shared-provider:probe',
    args: [{ baseUrl: 'http://127.0.0.1:8000/v1', providerId: 'local' }]
  },
  { method: 'removeSharedProvider', channel: 'shared-provider:remove', args: ['local'] },
  {
    method: 'setSharedProviderRoute',
    channel: 'shared-provider:set-route',
    args: ['local', 'pi', true]
  },
  {
    method: 'setSharedProviderApiKey',
    channel: 'shared-provider:set-key',
    args: ['local', 'sk-local']
  },
  {
    method: 'setSharedProviderApiKey',
    channel: 'shared-provider:set-key',
    args: ['openrouter', 'sk-or', ['pi']]
  },
  {
    method: 'adoptSharedProviderNativeKey',
    channel: 'shared-provider:adopt-native',
    args: ['openrouter', 'pi']
  },
  {
    method: 'setSharedProviderCuration',
    channel: 'shared-provider:set-curation',
    args: ['openrouter', { linked: true, models: ['a/b'] }]
  },
  {
    method: 'setSharedProviderDisabled',
    channel: 'shared-provider:set-disabled',
    args: ['openrouter-work', false, ['opencode']]
  },
  { method: 'syncSharedProvider', channel: 'shared-provider:sync', args: ['local'] },
  {
    method: 'useSharedProviderStoredKey',
    channel: 'shared-provider:use-stored-key',
    args: ['openrouter', 'pi']
  },
  {
    method: 'getSharedProviderOwnKeyHolders',
    channel: 'shared-provider:own-key-holders',
    args: ['openrouter']
  },
  { method: 'disconnectSharedProvider', channel: 'shared-provider:disconnect', args: ['local'] },
  {
    method: 'setSharedProviderDefaultModel',
    channel: 'shared-provider:set-default',
    args: ['local', 'pi', 'local-1']
  },

  // The singletons. `saveSlashCommands` is the slash-menu cache write (plain
  // handler, bare invoke); `loadSkillDetails` addresses a session by routing id.
  // The other two are safeHandler-wrapped and both act on
  // the HOST rather than this browser — `proxy:test-connection` dials through the
  // host's proxy settings, `usage:refresh-prices` refreshes the host's price
  // cache — which is exactly why running them there is the right answer for a
  // remote caller, not a compromise.
  {
    method: 'saveSlashCommands',
    channel: 'config:save-slash-commands',
    args: [[{ name: 'review', description: 'Review the diff' }]]
  },
  {
    method: 'loadSkillDetails',
    channel: 'config:load-skill-details',
    args: ['route-1', '/repo']
  },
  {
    method: 'testProxyConnection',
    channel: 'proxy:test-connection',
    args: [{ type: 'http', hostname: '127.0.0.1', port: 8080 }]
  },
  { method: 'refreshPrices', channel: 'usage:refresh-prices', args: [] },

  // The OpenRouter tab: safeHandler-wrapped `config` queries, so `unwrap`.
  { method: 'openrouterStatus', channel: 'openrouter:status', args: [] },
  { method: 'openrouterOverview', channel: 'openrouter:overview', args: [] },
  { method: 'openrouterModels', channel: 'openrouter:models', args: ['user'] },
  {
    method: 'openrouterModelEndpoints',
    channel: 'openrouter:model-endpoints',
    args: ['deepseek/deepseek-v4.1-flash']
  },

  // The REDACTED remote status (owner ruling, 2026-08-28). A `config` query,
  // declared for both transports in `core/ipc/remote-view-commands.ts`. Its
  // full-fat sibling `getRemoteStatus` stays a stub below, and must: the object
  // it answers carries the LAN / tunnel channel keys.
  { method: 'getRemoteStatusView', channel: 'remote:status-view', args: [] }
]

describe('web api-adapter — wired methods reach the channel they claim', () => {
  it.each(WIRED)('$method → $channel', async ({ method, channel, args }) => {
    await callMethod(method, args)
    expect(connection.invoke).toHaveBeenCalledWith(channel, ...args)
  })

  it('the SAVES surface a refusal instead of resolving — envelope half (GUARD)', async () => {
    // The half of the drift that mattered most: a stubbed mutation resolved
    // `undefined`, so a denied or failed save looked identical to a successful
    // one. These channels are safeHandler-wrapped server-side, so the envelope is
    // what carries the reason back — and `unwrap` is what turns it into a throw.
    // One representative per family the wiring pass covered.
    const mutations = WIRED.filter(({ method }) =>
      [
        'saveOpencodeSettings',
        'patchOpencodeNative',
        'saveOpencodeAgent',
        'deleteOpencodeAgent',
        'setOpencodeAgentDisabled',
        'generateOpencodeAgent',
        'mcpToggleServer',
        'saveSharedProvider'
      ].includes(method)
    )
    expect(mutations).toHaveLength(8)
    for (const { method, args } of mutations) {
      connection.invoke.mockResolvedValueOnce({ ok: false, error: 'permission denied' })
      await expect(callMethod(method, args)).rejects.toThrow('permission denied')
    }
  })

  it('the SAVES surface a refusal instead of resolving — plain-handler half (GUARD)', async () => {
    // Not every channel this family reaches is safeHandler-wrapped: the
    // automation table and the MCP *file* verbs are plain handlers, so a refusal
    // arrives as a rejected invoke rather than an `{ ok: false }` envelope, and
    // preload uses a bare `ipcRenderer.invoke` for them. The property is the same
    // one and it is the one the stubs broke — the method must RETURN the
    // connection's promise, not fire-and-forget it and resolve.
    //
    // The MCP family is deliberately split across the two guards: three of its
    // six writes are wrapped and three are not, and mirroring that split is
    // exactly what "mirror preload 1:1" means here.
    const mutations = WIRED.filter(({ method }) =>
      ['saveAutomation', 'saveMcpServers', 'saveSlashCommands'].includes(method)
    )
    expect(mutations).toHaveLength(3)
    for (const { method, args } of mutations) {
      connection.invoke.mockRejectedValueOnce(new Error('permission denied'))
      await expect(callMethod(method, args)).rejects.toThrow('permission denied')
    }
  })

  it('the four engine/vendor channels are NOT unwrapped — their handlers are plain', async () => {
    // `config:load-engine-config` and its three siblings are the only members of
    // this family registered without `safeHandler`, so their reply is the config
    // object itself. Routing them through `unwrap()` would be harmless only for
    // as long as no config gains an `ok` field; mirroring preload keeps that
    // accident impossible.
    connection.invoke.mockResolvedValueOnce({ ok: true, autoMode: { enabled: false } })
    await expect(api.loadEngineConfig('opencode')).resolves.toEqual({
      ok: true,
      autoMode: { enabled: false }
    })
  })
})

/**
 * The REVERSE direction: everything the adapter answers WITHOUT the connection.
 *
 * Membership here is a decision, not an accident — a stub is invisible at the
 * call site, which is exactly how the config family stayed inert for a whole
 * release cycle. Adding a method that never touches the wire fails this test
 * until someone writes down why, and wiring one that used to be local fails it
 * until the row comes out.
 *
 * This table used to hold TWO kinds of row, and the distinction was the whole
 * point of writing it down:
 *
 *  - **No channel to invoke.** The desktop verb is a raw `ipcMain.handle` (or a
 *    `host`-capability registration) with no remote twin, so a stub is the only
 *    possible answer. Nothing to decide.
 *  - **Registered, unwired.** The channel IS declared for both transports, so
 *    the client could reach it and chose not to. That was a live question, and
 *    the rows carrying it spelled the channel out so the next reader could weigh
 *    it instead of assuming, as the config family was assumed, that no twin
 *    exists.
 *
 * **The second kind is now empty**, and that is the state this file pins. The
 * thirty rows that carried it — worktrees, automations, the MCP writes, the
 * shared-provider writes, `config:save-slash-commands`, `proxy:test-connection`,
 * `usage:refresh-prices` — were the pre-registry stubs the everything-remote
 * ruling (2026-08-17) outran, and they are all in {@link WIRED} now. So every
 * remaining row means the SAME thing: there is no channel to invoke, on either
 * transport. If a future change ever needs the second kind back, it owes this
 * table the channel name, the capability, and the reason a reachable channel is
 * being answered locally anyway — the shape the retired rows used.
 */

const HOST_PHYSICAL =
  'host-physical (dialog/window/native shell) — capability `host`, no remote registration'
const NO_REMOTE_CHANNEL = 'no remote registration at all — desktop-only `ipcMain.handle`'
const DESKTOP_ANCHOR_ONLY =
  'no remote registration: a remote client must never reconfigure the transport it rides (ADR-042/054)'
const QUIT_HANDSHAKE =
  'no remote registration — the quit handshake is the host shell talking to itself'
const NO_MAIN_LOG_FILE =
  'a `log:*` send, not an invoke — no main-process log file here, so both relays hit the console'
const RELAUNCH_RESTORE =
  "no remote registration — the relaunch's restore record is the desktop window's; a web client stashes its own in sessionStorage (build-reload.ts)"

const NOT_ON_THE_WIRE: Readonly<Record<string, string>> = {
  pickFolder: HOST_PHYSICAL,
  openInVSCode: HOST_PHYSICAL,
  minimizeWindow: HOST_PHYSICAL,
  maximizeWindow: HOST_PHYSICAL,
  closeWindow: HOST_PHYSICAL,
  confirmQuit: QUIT_HANDSHAKE,
  cancelQuit: QUIT_HANDSHAKE,
  ackQuitPrompt: QUIT_HANDSHAKE,
  acquireSyncPort:
    'no port to acquire — the connection installed its sync client before `window.api` existed (web/main.tsx)',
  killTerminalsByCwd:
    'no remote registration: the cold-session sweep is off the remote surface so a web client never mass-kills the operator’s shells',
  getSentFilePreview:
    'real client-side implementation: the src IS an authenticated same-origin /sent-file URL, so no RPC',
  getMockupPreviewUrl:
    'real client-side implementation: a same-origin URL built from `__MOCKUP_TOKEN__`',
  getNetworkInterfaces: DESKTOP_ANCHOR_ONLY,
  startRemoteServer: DESKTOP_ANCHOR_ONLY,
  stopRemoteServer: DESKTOP_ANCHOR_ONLY,
  getRemoteStatus: `${DESKTOP_ANCHOR_ONLY}; its lanUrl/tunnelUrl carry channel keys — the readable half is the redacted \`remote:status-view\` (getRemoteStatusView, wired above)`,
  onRemoteStatus: `${DESKTOP_ANCHOR_ONLY}; \`remote:status\` is a host-local EVENT, so the web view polls \`remote:status-view\` instead of subscribing`,
  setRemoteConfig:
    'no remote registration: the only writer that can reach the `off` master switch, so refusing locally is what lets the pane say why',
  setRemotePassword: DESKTOP_ANCHOR_ONLY,
  clearRemotePassword: DESKTOP_ANCHOR_ONLY,
  detectTailscale: DESKTOP_ANCHOR_ONLY,
  forceReserve: DESKTOP_ANCHOR_ONLY,
  logError: NO_MAIN_LOG_FILE,
  logRelay: NO_MAIN_LOG_FILE,
  openLogViewer: NO_REMOTE_CHANNEL,
  listPlugins: NO_REMOTE_CHANNEL,
  reloadPlugin: NO_REMOTE_CHANNEL,
  getPluginViews: NO_REMOTE_CHANNEL,
  getPluginPreloadPath: NO_REMOTE_CHANNEL,
  onPluginViewsChanged: NO_REMOTE_CHANNEL,
  takeRestore: RELAUNCH_RESTORE,
  restoreState: RELAUNCH_RESTORE,
  onCollectRestore: RELAUNCH_RESTORE,
  onRelaunchRequested:
    'no remote registration — the app menu is the desktop host’s own window chrome',
  onCheckUpdatesRequested:
    'no remote registration — the app menu is the desktop host’s own window chrome'
}

describe('web api-adapter — the local surface is an explicit list', () => {
  /**
   * A member is ON THE WIRE if it is built from the shared invoke / event tables
   * (`API_INVOKES`, `API_EVENTS`: every one of those goes through the connection by
   * construction), or if its hand-written body reaches the connection (directly, or
   * through this module's `unwrap` helper).
   */
  function localSurface(): string[] {
    return Object.entries(api as unknown as Record<string, unknown>)
      .filter(([, value]) => typeof value === 'function')
      .filter(([name]) => !(name in API_INVOKES) && !(name in API_EVENTS))
      .filter(([, value]) => {
        const source = (value as AnyFn).toString()
        return !/\bconnection\./.test(source) && !/\bunwrap(WithProgress)?\(/.test(source)
      })
      .map(([name]) => name)
      .sort()
  }

  it('the classifier actually separates the two halves (non-vacuity)', () => {
    const local = new Set(localSurface())
    // Wired through `connection.invoke`, through `unwrap`, and through `on()`.
    expect(local.has('gitCommit')).toBe(false)
    expect(local.has('loadEngineConfig')).toBe(false)
    expect(local.has('readPiNativeRaw')).toBe(false)
    expect(local.has('onVoiceState')).toBe(false)
    expect(local.size).toBeGreaterThan(20)
  })

  it('every method that never touches the connection is listed with a reason', () => {
    expect(localSurface()).toEqual(Object.keys(NOT_ON_THE_WIRE).sort())
    for (const [name, reason] of Object.entries(NOT_ON_THE_WIRE)) {
      expect(reason.length, `${name} needs a real reason`).toBeGreaterThan(20)
    }
  })
})
