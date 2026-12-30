/**
 * The config / worktree command surface — ONE declaration, both transports.
 *
 * Every entry here used to be an inline `handleIpc({...})` in `session.ipc.ts`
 * with no remote twin, which made it desktop-only by omission rather than by
 * decision. The headless ruling (2026-08-17) is that **everything is changeable
 * from the remote UI** except host-PHYSICAL verbs, so these had to reach the
 * WebSocket transport — and the ADR-008/051 one-implementation rule says they
 * must reach it as the SAME function, not a mirrored copy.
 *
 * So they moved here, as transport-agnostic registrations in the
 * `stream-watch.ts` / `git-watch.ts` shape: `session.ipc.ts` spreads them with
 * `handleIpc`, `remote-handlers.ts` with `handleRemote`, and both spread the SAME
 * DECLARATION — one factory, one body per channel, written once. (The factory is
 * called once per registrar, so the two transports hold distinct closures over
 * the same code; unlike `AUTOMATION_COMMANDS`, which is a module constant and
 * therefore literally the same handler object. What guarantees they cannot
 * DISAGREE is the registry's declaration-conflict throw, and this file is why
 * that throw stays unreachable rather than merely un-triggered.)
 *
 * Six families, and why each one is remote-reachable:
 *
 *  - `worktree:*` (`git`) — creating/removing a worktree is `git` work on the
 *    host's repos, exactly like the `git:*` mutations that have been remote for
 *    a while. Nothing here opens a picker or a window.
 *  - `config:*` engine/vendor/opencode settings (`config`) — the same class of
 *    setting as `config:save-settings`, which has always been on both surfaces.
 *  - `opencode-agents:*` (`config`, except `generate`) — agent files under the
 *    opencode config dirs. `generate` is `chat`: it spends model tokens.
 *  - `mcp:*` writes (`config`) — MCP server config and the live per-session
 *    toggles. The read half (`mcp:load-servers`, `mcp:read-disabled`,
 *    `mcp:status`) was already remote; splitting read from write across
 *    transports was the accident.
 *  - `proxy:test-connection` (`config`) — a probe, not a mutation, but it is
 *    the button next to the proxy fields and those are remote-editable.
 *  - `usage:refresh-prices` (`config` since ADR-056) — spawns a LOCAL opencode
 *    server to read its price table. Host-side work, but not host-PHYSICAL: no
 *    window, no dialog, no console.
 *
 * **Transport-agnostic, and free of the transport half of Electron.**
 * `remote-handlers.ts` imports this module and the src/core extraction (S2)
 * carries it into a headless server, so nothing here touches `ipcMain`, `dialog`,
 * `BrowserWindow` or an `IpcMainInvokeEvent` — the envelope wrapper lives in
 * `safe-handler.ts` for the same reason. It is NOT Electron-free at runtime,
 * though, and saying so would be a lie the S2 seam work would trip over: two
 * imports still reach `app` transitively — `opencode/OpencodeServerManager` and
 * `pi/model-discovery` → `pi/pi-locate`, both for `app.getPath`-class lookups of
 * the vendored binaries. Those are S2's seam to cut, not this series'.
 *
 * **Caller-supplied ids are validated HERE, at the perimeter** (`engineId`,
 * `vendorId`, agent `name`) — see {@link assertSafeIdSegment}. The services that
 * build the paths re-check containment themselves; this is the first of the two
 * layers, and it is the one that turns a traversal into a refusal before any
 * service is entered at all.
 *
 * NOT here, deliberately: `session:pick-folder`, `app:open-in-vscode`,
 * `window:*` — host-physical, capability `host`, no remote registration at all.
 *
 * The vendor/account credential surfaces (`auth:*`, `account:*`,
 * `vendor-auth:*`, `shared-provider:*` writes) are not here either, but they are
 * no longer desktop-only: the "later series" this header once deferred them to
 * is S4 (ADR-057), and they now live in the sibling `auth-commands.ts` under the
 * same one-declaration-both-transports rule. They are a separate file rather
 * than a separate surface, because they need the desktop auth subsystem injected
 * (`AuthCommandDeps`) and this family does not.
 */

import type { SessionManager } from '../services/session-manager'
import type { ISession } from '../providers/ISession'
import { safeHandler } from './safe-handler'
import { logger } from '../services/logger'
import type { CommandRegistration } from './command-registry'
import {
  saveSlashCommands,
  loadEngineConfig,
  saveEngineConfig,
  loadVendorConfig,
  saveVendorConfig,
  loadSharedAutoModeConfig,
  saveSharedAutoModeConfig
} from '../services/ui-config'
import type { SlashCommandCache } from '../services/ui-config'
import {
  saveMcpServers,
  removeClaudeUiLegacyMcpServer,
  removeMcpServer,
  readDisabledMcpServers,
  writeDisabledMcpServers
} from '../services/claude-mcp'
import {
  addMcpServerNative,
  removeMcpServerNative,
  type NativeMcpScope
} from '../services/claude-mcp-cli'
import {
  createWorktree,
  getWorktreeStatus,
  removeWorktree,
  inventoryWorktrees,
  inspectWorktree,
  measureWorktree,
  removeWorktrees
} from '../services/worktree'
import * as path from 'path'
import { forgetWorktreeEntries, isCreatedWorktreePath } from '../services/worktree-detect'
import { closeMockupWatchersUnder } from '../services/mockup-watch-registry'
import { createHolderSources } from '../services/live-holder-sources'
import type { HolderSources } from '../services/worktree-holders'
import { emitEvent, syncCore } from '../services/sync-host'
import { refreshCanonicalDirectories } from '../services/sync-seed'
import { crossEngineDispatcher } from '../services/cross-engine-dispatcher'
import { liveDispatchTargets } from '../services/dispatch-target-ledger'
import { terminalService } from '../services/terminal-service'
import type { ProgressReporter } from '../../shared/remote-protocol'
import { invalidateOpencodeModelCache } from '../opencode/model-discovery'
import { invalidatePiModelCache } from '../pi/model-discovery'
import { opencodeServerManager } from '../opencode/OpencodeServerManager'
import {
  readOpencodeNativeConfig,
  writeOpencodeNativeConfig,
  migrateOpencodeConfigToNative,
  setOpencodeToolDisabled
} from '../opencode/opencode-config'
import { readOpencodeNativeRaw, patchOpencodeNativeRaw } from '../opencode/opencode-native-raw'
import { readPiNativeRaw, patchPiNativeRaw, writePiNativeRawText } from '../pi/pi-native-raw'
import { readPiModelsRaw, patchPiModelsRaw } from '../pi/pi-models-raw'
import {
  listAgents,
  readAgent,
  saveAgent,
  deleteAgent,
  setAgentDisabled
} from '../opencode/opencode-agents'
import type { OpencodeAgentInput } from '../opencode/opencode-agents'
import { generateAgent } from '../opencode/agent-generate'
import { listAgentTypesChecked } from '../services/agent-type-catalog'
import { ENGINE_META } from '../../shared/engine-meta'
import { skipsPermissionJudge } from '../../shared/types/engine-config'
import { refreshPrices } from '../services/opencode-pricing'
import { socks5Connect } from '../services/socks-bridge'
import { assertSafeIdSegment } from '../services/path-containment'
import { setProviderModelAllowlist } from '../services/provider-model-allowlist'
import {
  JUDGE_GUIDANCE_MAX_ENTRIES,
  JUDGE_GUIDANCE_MAX_ENTRY_CHARS,
  codePointLength,
  hasPromptBreakingChar
} from '../../shared/judge-guidance'
import type {
  EngineConfig,
  EngineId,
  VendorConfig,
  SharedAutoModeConfig,
  OpencodeConfigSettings,
  ProxySettings,
  RawConfigPatch,
  McpServerConfig
} from '../../shared/types'

// ---------------------------------------------------------------------------
// Proxy connectivity probe
// ---------------------------------------------------------------------------

/**
 * Test proxy connectivity by making a real HTTPS request through the proxy
 * to api.anthropic.com. A 401 (Unauthorized) proves the proxy works — we're
 * testing the tunnel, not the API key.
 */
async function testProxyConnection(
  proxy: ProxySettings
): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
  const http = await import('node:http')
  const tls = await import('node:tls')

  const start = Date.now()
  const TARGET_HOST = 'api.anthropic.com'
  const TARGET_PORT = 443
  const TIMEOUT_MS = 10_000

  /** Upgrade a raw socket to TLS, send a GET, and check the HTTP status. */
  function verifyThroughTls(
    rawSocket: import('node:net').Socket
  ): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        tlsSocket.destroy()
        resolve({ ok: false, latencyMs: Date.now() - start, error: 'TLS handshake timed out' })
      }, TIMEOUT_MS)

      const tlsSocket = tls.connect({ socket: rawSocket, servername: TARGET_HOST }, () => {
        // TLS established — send a minimal HTTP request
        tlsSocket.write(
          `GET /v1/models HTTP/1.1\r\nHost: ${TARGET_HOST}\r\nConnection: close\r\n\r\n`
        )
      })

      tlsSocket.once('data', (chunk: Buffer) => {
        clearTimeout(timer)
        tlsSocket.destroy()
        const head = chunk.toString('utf8', 0, Math.min(chunk.length, 128))
        const statusMatch = head.match(/^HTTP\/\d\.\d (\d{3})/)
        if (statusMatch) {
          // Any HTTP response (even 401) means the proxy routed traffic successfully
          resolve({ ok: true, latencyMs: Date.now() - start })
        } else {
          resolve({
            ok: false,
            latencyMs: Date.now() - start,
            error: 'Unexpected response from server'
          })
        }
      })

      tlsSocket.on('error', (err) => {
        clearTimeout(timer)
        resolve({ ok: false, latencyMs: Date.now() - start, error: `TLS error: ${err.message}` })
      })
    })
  }

  if (proxy.type === 'socks5') {
    // SOCKS5 handshake (RFC 1928) → connect to target → TLS verify.
    // LOW-RW5: the handshake is socks-bridge.ts's socks5Connect. The hand-rolled
    // copy that used to live here assumed one SOCKS5 message per TCP chunk, so a
    // split greeting/CONNECT reply failed the proxy test spuriously.
    return new Promise((resolve) => {
      let settled = false
      // The outer 10s budget stays authoritative (socks5Connect's own 15s
      // internal timeout would otherwise outlive it).
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        resolve({ ok: false, latencyMs: Date.now() - start, error: 'Connection timed out (10s)' })
      }, TIMEOUT_MS)

      socks5Connect(
        {
          socksHost: proxy.hostname,
          socksPort: proxy.port,
          username: proxy.username,
          password: proxy.password
        },
        TARGET_HOST,
        TARGET_PORT
      )
        .then(async ({ socket, leftover }) => {
          if (settled) {
            // Outer timeout already answered — drop the late tunnel.
            socket.destroy()
            return
          }
          settled = true
          clearTimeout(timer)
          // For TLS the client speaks first, so the proxy should not have sent
          // anything past the CONNECT reply — but never drop bytes if it did.
          if (leftover.length > 0) socket.unshift(leftover)
          resolve(await verifyThroughTls(socket))
        })
        .catch((err: Error) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve({ ok: false, latencyMs: Date.now() - start, error: err.message })
        })
    })
  }

  // HTTP proxy: CONNECT tunnel → TLS verify
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      req.destroy()
      resolve({ ok: false, latencyMs: Date.now() - start, error: 'Connection timed out (10s)' })
    }, TIMEOUT_MS)

    const authHeader = proxy.username
      ? {
          'Proxy-Authorization':
            'Basic ' + Buffer.from(`${proxy.username}:${proxy.password}`).toString('base64')
        }
      : {}

    const req = http.request({
      host: proxy.hostname,
      port: proxy.port || 8080,
      method: 'CONNECT',
      path: `${TARGET_HOST}:${TARGET_PORT}`,
      headers: authHeader
    })

    req.on('connect', async (res, socket) => {
      clearTimeout(timer)
      if (res.statusCode !== 200) {
        socket.destroy()
        resolve({
          ok: false,
          latencyMs: Date.now() - start,
          error: `Proxy returned HTTP ${res.statusCode}`
        })
        return
      }
      // Tunnel open — verify with TLS
      const result = await verifyThroughTls(socket)
      resolve(result)
    })

    req.on('error', (err) => {
      clearTimeout(timer)
      resolve({ ok: false, latencyMs: Date.now() - start, error: err.message })
    })

    req.end()
  })
}

// ---------------------------------------------------------------------------
// Shared trust lists (ADR-065 phase 4) + judge guidance (ADR-083 §4)
// ---------------------------------------------------------------------------

/** The trust lists `config:save-shared-automode` may carry. */
const SHARED_TRUST_KEYS = ['trustedDomains', 'trustedRegistries', 'protectedPatterns'] as const

/** The judge guidance lists — same file, a stricter entry rule (see below). */
const JUDGE_GUIDANCE_KEYS = ['judgeAllow', 'judgeBlock'] as const

/**
 * Validate the shared auto-mode payload AT THE PERIMETER, for the same reason
 * `engineId` is validated here: this is a remotely reachable `config` write, and
 * what it writes is fed verbatim into the judge's prompt on the next session.
 * Garbage in that file is not a crash — it is a silently mis-specified
 * classifier environment, which is exactly the failure nobody notices.
 *
 * The shape is narrow on purpose: five OPTIONAL string arrays, each entry a
 * non-empty trimmed string, one optional boolean (`readOnlyBypass`, ADR-084's
 * opt-out), one optional finite number (`blockHoldSeconds`, ADR-091 part 6,
 * clamped by the service), one optional boolean (`captureJudgeReplies`, the judge-reply
 * capture switch), and no other keys. An empty list is expressed by
 * omitting the key (see {@link SharedAutoModeConfig}) — `[]` is accepted from a
 * caller and normalised away by the service, so an older client cannot create a
 * second encoding of "nothing is trusted".
 *
 * The two guidance lists (`judgeAllow` / `judgeBlock`) are held to more. They
 * are not host names or patterns but free text written straight into the
 * judge's SYSTEM PROMPT — each entry becomes one `- ` bullet line under a
 * User-Specified rule — and this channel is reachable from any remote client
 * holding the `config` capability. So an entry may carry no line break or other
 * control character (an embedded newline could forge a `### Rule` heading or a
 * fake Environment line and rewrite the policy), and each list is capped at
 * {@link JUDGE_GUIDANCE_MAX_ENTRIES} entries of at most
 * {@link JUDGE_GUIDANCE_MAX_ENTRY_CHARS} characters, so no caller can bloat
 * every judged call's prompt. The limits and the character rule live in
 * `shared/judge-guidance.ts`, the one definition the environment builder (which
 * applies them again on read, for a hand-edited file that never came through
 * here) and the settings UI (which refuses such an entry before saving) share.
 */
function assertSharedAutoModeConfig(value: unknown): asserts value is SharedAutoModeConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid shared auto-mode config: expected an object')
  }
  const lists = new Set<string>([...SHARED_TRUST_KEYS, ...JUDGE_GUIDANCE_KEYS])
  for (const key of Object.keys(value)) {
    if (
      !lists.has(key) &&
      key !== 'readOnlyBypass' &&
      key !== 'blockHoldSeconds' &&
      key !== 'captureJudgeReplies'
    ) {
      throw new Error(`Invalid shared auto-mode config: unknown key "${key}"`)
    }
  }
  const record = value as Record<string, unknown>
  // ADR-084 §1's opt-out: a boolean or nothing.
  if (record.readOnlyBypass !== undefined && typeof record.readOnlyBypass !== 'boolean') {
    throw new Error('Invalid shared auto-mode config: "readOnlyBypass" must be a boolean')
  }
  // The judge-reply capture switch: a boolean or nothing.
  if (record.captureJudgeReplies !== undefined && typeof record.captureJudgeReplies !== 'boolean') {
    throw new Error('Invalid shared auto-mode config: "captureJudgeReplies" must be a boolean')
  }
  // ADR-091 part 6's hold window: a number or nothing. The service clamps it
  // to whole seconds in [0, 600]; a string or NaN never reaches the file.
  if (
    record.blockHoldSeconds !== undefined &&
    (typeof record.blockHoldSeconds !== 'number' || !Number.isFinite(record.blockHoldSeconds))
  ) {
    throw new Error('Invalid shared auto-mode config: "blockHoldSeconds" must be a number')
  }
  const guidance = new Set<string>(JUDGE_GUIDANCE_KEYS)
  for (const key of lists) {
    const list = record[key]
    if (list === undefined) continue
    if (!Array.isArray(list)) {
      throw new Error(`Invalid shared auto-mode config: "${key}" must be an array of strings`)
    }
    for (const entry of list) {
      if (typeof entry !== 'string' || entry.trim() !== entry || entry === '') {
        throw new Error(
          `Invalid shared auto-mode config: "${key}" entries must be non-empty trimmed strings`
        )
      }
    }
    if (!guidance.has(key)) continue
    if (list.length > JUDGE_GUIDANCE_MAX_ENTRIES) {
      throw new Error(
        `Invalid shared auto-mode config: "${key}" holds at most ${JUDGE_GUIDANCE_MAX_ENTRIES} entries`
      )
    }
    for (const entry of list as string[]) {
      if (hasPromptBreakingChar(entry)) {
        throw new Error(
          `Invalid shared auto-mode config: "${key}" entries must not contain line breaks or control characters`
        )
      }
      // Code points, not UTF-16 units: the cap is "characters" to the user.
      if (codePointLength(entry) > JUDGE_GUIDANCE_MAX_ENTRY_CHARS) {
        throw new Error(
          `Invalid shared auto-mode config: "${key}" entries must be at most ${JUDGE_GUIDANCE_MAX_ENTRY_CHARS} characters`
        )
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Worktree manager wiring (ADR-112)
// ---------------------------------------------------------------------------

/** One call removes at most this many worktrees (a crafted array cannot queue unbounded git work). */
const MAX_REMOVE_IDS = 500
/** How often `worktree:create` reports progress, so the web client's invoke timeout keeps sliding. */
const WORKTREE_CREATE_HEARTBEAT_MS = 5_000

/** The directory a manager call works from: a non-empty absolute path (a relative one would resolve against the host's cwd). */
function assertAbsoluteCwd(cwd: unknown, channel: string): asserts cwd is string {
  if (typeof cwd !== 'string' || cwd === '' || !path.isAbsolute(cwd)) {
    throw new Error(`${channel} needs an absolute directory`)
  }
}

/** The real holder sources: live sessions, canonical cold sessions, X-Agents, terminals. */
function worktreeHolderSources(manager: SessionManager): HolderSources {
  return createHolderSources({
    liveSessions: () => {
      const out: ISession[] = []
      manager.forEach((s) => out.push(s))
      return out
    },
    canonical: () => syncCore.getCanonicalState(),
    liveTargets: () => crossEngineDispatcher.liveTargetCwds(),
    ledgerRows: () => liveDispatchTargets(),
    terminals: () => terminalService.liveTerminals()
  })
}

/**
 * Drop the recorded worktree entries of removed directories, server-side, and tell every client.
 * Nothing else: the quit-time removal uses exactly this, because re-listing the directories
 * would reach for an engine process after the teardown.
 */
export function forgetEntriesQuiet(worktreePaths: string[]): void {
  forgetWorktreeEntries(worktreePaths, (channel, args) => emitEvent(channel, args))
}

/**
 * {@link forgetEntriesQuiet}, then re-list the directories so a worktree marker the removal
 * invalidated (C-S10) does not outlive the folder. The refresh is coalesced and throttled by the
 * sync seed.
 */
export function forgetEntriesAndEmit(worktreePaths: string[]): void {
  forgetEntriesQuiet(worktreePaths)
  // Best effort: the sidebar catches up on its next poll anyway.
  refreshCanonicalDirectories().catch((err) =>
    logger.warn('IPC', `directories refresh after a worktree removal failed: ${err}`)
  )
}

// ---------------------------------------------------------------------------
// The registrations
// ---------------------------------------------------------------------------

/**
 * Every channel in this family, transport-agnostic.
 *
 * Takes the `SessionManager` explicitly (the three live MCP verbs address a
 * running session) rather than closing over module state, so each transport
 * registrar passes the manager it owns — the same convention `handlers-core.ts`
 * follows.
 */
export function configCommands(
  manager: SessionManager
): Array<Omit<CommandRegistration, 'transport'>> {
  return [
    // -----------------------------------------------------------------------
    // Worktrees
    // -----------------------------------------------------------------------
    {
      channel: 'worktree:create',
      capability: 'git',
      kind: 'command',
      // A fetch, a checkout and the include copy can outlast the web client's 30 s invoke
      // timeout: `withProgress` slides it, and the heartbeat keeps frames coming between phases.
      withProgress: true,
      handler: safeHandler(
        async (
          progress: ProgressReporter,
          cwd: string,
          name: string,
          opts?: { base?: 'head' | 'default' } | null
        ) => {
          const beat = (): void => progress({ done: 0, total: null, phase: 'creating' })
          beat()
          const timer = setInterval(beat, WORKTREE_CREATE_HEARTBEAT_MS)
          try {
            return await createWorktree(cwd, name, opts ?? undefined)
          } finally {
            clearInterval(timer)
          }
        }
      )
    },
    {
      channel: 'worktree:status',
      capability: 'git',
      kind: 'query',
      handler: safeHandler(async (worktreePath: string, originalHead: string) => {
        return await getWorktreeStatus(worktreePath, originalHead)
      })
    },
    {
      // Legacy single-path entry point (session-delete cleanup modal): the same mechanics as
      // `worktree:remove-many`, holders ENFORCED (the modal does not stop the session), and
      // the per-entry result goes back to the caller (`refused` names the holder). It walks a
      // whole tree too, so it declares `withProgress` like `remove-many`: the web client's
      // invoke timeout then slides (C-S5) instead of cutting off a slow removal.
      channel: 'worktree:remove',
      capability: 'git',
      kind: 'command',
      withProgress: true,
      handler: safeHandler(
        async (
          progress: ProgressReporter,
          worktreePath: string,
          branch: string,
          gitRoot: string
        ) => {
          // N3: a renderer/remote-supplied path: absolute, or nothing resolves against the host's cwd.
          assertAbsoluteCwd(worktreePath, 'worktree:remove')
          return await removeWorktree(worktreePath, branch, gitRoot, {
            progress: (p) => progress(p),
            sources: worktreeHolderSources(manager),
            forgetEntries: forgetEntriesAndEmit,
            beforeWalk: closeMockupWatchersUnder,
            // C-S11: this modal only ever offers what ClaudeUI created, so that is all it removes.
            createdOnly: isCreatedWorktreePath
          })
        }
      )
    },
    {
      channel: 'worktree:inventory',
      capability: 'git',
      kind: 'query',
      handler: safeHandler(async (cwd: string) => {
        assertAbsoluteCwd(cwd, 'worktree:inventory')
        return await inventoryWorktrees(cwd, worktreeHolderSources(manager))
      })
    },
    {
      channel: 'worktree:inspect',
      capability: 'git',
      kind: 'query',
      handler: safeHandler(async (cwd: string, id: string) => {
        assertAbsoluteCwd(cwd, 'worktree:inspect')
        return await inspectWorktree(cwd, id)
      })
    },
    {
      // A big tree takes seconds: a QUERY with progress so the web client's invoke timeout
      // slides (C-S5); the reporter leads the args (ADR-102).
      channel: 'worktree:measure',
      capability: 'git',
      kind: 'query',
      withProgress: true,
      handler: safeHandler(async (progress: ProgressReporter, cwd: string, id: string) => {
        assertAbsoluteCwd(cwd, 'worktree:measure')
        return await measureWorktree(cwd, id, (p) =>
          progress({ done: p.files, total: null, phase: 'measuring' })
        )
      })
    },
    {
      channel: 'worktree:remove-many',
      capability: 'git',
      kind: 'command',
      withProgress: true,
      handler: safeHandler(async (progress: ProgressReporter, cwd: string, ids: string[]) => {
        assertAbsoluteCwd(cwd, 'worktree:remove-many')
        if (
          !Array.isArray(ids) ||
          ids.length > MAX_REMOVE_IDS ||
          ids.some((i) => typeof i !== 'string')
        ) {
          throw new Error(`worktree:remove-many takes up to ${MAX_REMOVE_IDS} string ids`)
        }
        return await removeWorktrees(cwd, ids, (p) => progress(p), {
          enforceHolders: true,
          sources: worktreeHolderSources(manager),
          forgetEntries: forgetEntriesAndEmit,
          beforeWalk: closeMockupWatchersUnder
        })
      })
    },

    // -----------------------------------------------------------------------
    // UI / engine / vendor config (~/.claude/ui/)
    // -----------------------------------------------------------------------
    {
      channel: 'config:save-slash-commands',
      capability: 'config',
      kind: 'command',
      handler: (commands: SlashCommandCache[]) => saveSlashCommands(commands)
    },
    {
      channel: 'config:load-engine-config',
      capability: 'config',
      kind: 'query',
      handler: (engineId: string) => {
        assertSafeIdSegment(engineId, 'engineId')
        return loadEngineConfig(engineId, engineId === 'pi' || engineId === 'opencode')
      }
    },
    {
      channel: 'config:save-engine-config',
      capability: 'config',
      kind: 'command',
      handler: (engineId: string, cfg: EngineConfig, intent?: 'enableSkipJudge') => {
        assertSafeIdSegment(engineId, 'engineId')
        // A whole-file save from another pane/device must not restore a revoked opt-in.
        if ((engineId === 'opencode' || engineId === 'pi') && cfg?.autoMode?.skipJudge === true) {
          if (!skipsPermissionJudge(cfg.autoMode)) {
            cfg = { ...cfg, autoMode: { ...cfg.autoMode, skipJudge: false } }
          } else if (
            intent !== 'enableSkipJudge' &&
            !skipsPermissionJudge(loadEngineConfig(engineId).autoMode)
          ) {
            throw new Error('Auto mode changed. Reopen settings before saving.')
          }
        }
        // The Claude sandbox lives in Claude Code's settings file now (ADR-009): a client that
        // still holds the old object cannot write the private copy back. A copy still waiting
        // for its migration (the file could not be parsed) stays as the disk has it.
        if (engineId === 'claude' && cfg) {
          const { sandbox: _dropped, ...rest } = cfg as EngineConfig & { sandbox?: unknown }
          const waiting = (loadEngineConfig('claude') as { sandbox?: unknown }).sandbox
          cfg = waiting === undefined ? rest : ({ ...rest, sandbox: waiting } as EngineConfig)
        }
        saveEngineConfig(engineId, cfg)
        // Provider enable/disable + custom-provider edits change which models the
        // discovery server returns. Drop the cache so the next getEngineModels()
        // re-discovers (otherwise a disabled/re-enabled provider only reflects after
        // an app restart).
        if (engineId === 'opencode') invalidateOpencodeModelCache()
        if (engineId === 'pi') invalidatePiModelCache()
      }
    },
    // The engine-SHARED classifier trust lists. One file, no id in the path, so
    // there is no traversal surface here — the payload shape is what needs
    // guarding instead (see assertSharedAutoModeConfig).
    {
      channel: 'config:load-shared-automode',
      capability: 'config',
      kind: 'query',
      handler: () => loadSharedAutoModeConfig()
    },
    {
      channel: 'config:save-shared-automode',
      capability: 'config',
      kind: 'command',
      handler: (cfg: SharedAutoModeConfig) => {
        assertSharedAutoModeConfig(cfg)
        saveSharedAutoModeConfig(cfg)
      }
    },
    {
      channel: 'config:load-vendor-config',
      capability: 'config',
      kind: 'query',
      handler: (vendorId: string) => {
        assertSafeIdSegment(vendorId, 'vendorId')
        return loadVendorConfig(vendorId)
      }
    },
    {
      channel: 'config:save-vendor-config',
      capability: 'config',
      kind: 'command',
      handler: (vendorId: string, cfg: VendorConfig) => {
        assertSafeIdSegment(vendorId, 'vendorId')
        saveVendorConfig(vendorId, cfg)
      }
    },

    // opencode engine-native settings — read/write opencode's OWN config file.
    // The load handler triggers the one-time migration from the private store when
    // the opencode binary is available. modelAllowlist stays ClaudeUI-private: the
    // load reports it (read-only), and only `models:set-provider-allowlist` writes it.
    {
      channel: 'config:load-opencode-settings',
      capability: 'config',
      kind: 'query',
      handler: safeHandler(async () => {
        if (opencodeServerManager.isBinaryAvailable()) {
          migrateOpencodeConfigToNative()
        }
        const native = readOpencodeNativeConfig()
        const privCfg = loadEngineConfig('opencode')
        const modelAllowlist = privCfg.opencodeConfig?.modelAllowlist
        const result: OpencodeConfigSettings = {
          ...native,
          ...(modelAllowlist !== undefined ? { modelAllowlist } : {})
        }
        return result
      })
    },
    {
      channel: 'config:save-opencode-settings',
      capability: 'config',
      kind: 'command',
      handler: safeHandler(async (settings: OpencodeConfigSettings, base?: unknown) => {
        // Write the six native fields to opencode's own config file — and
        // NOTHING else. `modelAllowlist` is dropped on the floor, never routed
        // into `engines/opencode.json`: its one writer is
        // `models:set-provider-allowlist` (ADR-074 §2). Settings panes save
        // the whole object they loaded at mount, allowlist included, so honouring
        // it here let a stale pane put back curation the Manage sheet had just
        // changed.
        const { modelAllowlist: _ignored, ...nativeFields } = settings
        // `base` is the snapshot the pane edited: with it, only what the pane
        // changed lands on the file as it is now (ADR-097 S8, review F11).
        const snapshot =
          base && typeof base === 'object'
            ? (({ modelAllowlist: _b, ...rest }) => rest)(base as OpencodeConfigSettings)
            : undefined
        writeOpencodeNativeConfig(nativeFields, snapshot)
        // Provider changes affect the discoverable model set.
        invalidateOpencodeModelCache()
      })
    },

    // One provider's model allowlist, for either engine (ADR-074 §2): `null`
    // deletes the key (All models), a list sets it. The Manage sheet's curation
    // writes through this and nothing else, so it can never clobber a sibling
    // provider's list or any other field of the engine file.
    {
      channel: 'models:set-provider-allowlist',
      capability: 'config',
      kind: 'command',
      handler: safeHandler(
        async (engine: unknown, providerId: unknown, models: unknown): Promise<void> => {
          if (engine !== 'opencode' && engine !== 'pi') {
            throw new Error(`Invalid engine for a model allowlist: ${JSON.stringify(engine)}`)
          }
          assertSafeIdSegment(providerId, 'providerId')
          if (
            models !== null &&
            !(Array.isArray(models) && models.every((id) => typeof id === 'string'))
          ) {
            throw new Error('Invalid model allowlist: expected null or an array of model ids')
          }
          setProviderModelAllowlist(engine, providerId, models as string[] | null)
        }
      )
    },

    // Raw (non-lossy) opencode config access for the schema-driven settings editor.
    // Reads opencode's own config file verbatim; patches literal opencode field
    // names as jsonc leaf edits (comment-safe). Unlike save-opencode-settings this
    // never projects — it writes exactly the paths the UI names.
    {
      channel: 'config:read-opencode-native-raw',
      capability: 'config',
      kind: 'query',
      handler: safeHandler(async () => readOpencodeNativeRaw())
    },
    {
      channel: 'config:patch-opencode-native',
      capability: 'config',
      kind: 'command',
      handler: safeHandler(async (patches: RawConfigPatch[]) => {
        patchOpencodeNativeRaw(patches)
        // Capability edits (attachment/modalities/…) change model discovery.
        invalidateOpencodeModelCache()
      })
    },
    // The Tools pane's built-in tool switch (opencode 2.x top-level
    // `permissions`, which the raw writer refuses): off appends ClaudeUI's
    // `{action,*,deny}`, on removes it.
    {
      channel: 'config:set-opencode-tool-disabled',
      capability: 'config',
      kind: 'command',
      handler: safeHandler(async (action: unknown, disabled: unknown) => {
        if (typeof action !== 'string' || typeof disabled !== 'boolean')
          throw new Error('Invalid opencode tool switch')
        setOpencodeToolDisabled(action, disabled)
      })
    },

    // The same raw pair for pi's OWN global settings file (~/.pi/agent/settings.json).
    // Global scope only — pi's project-local .pi/settings.json is not ours to edit.
    // No cache invalidation on the write: pi model discovery reads auth.json (and
    // the shared-provider models.json), never settings.json.
    {
      channel: 'config:read-pi-native-raw',
      capability: 'config',
      kind: 'query',
      handler: safeHandler(async () => readPiNativeRaw())
    },
    {
      channel: 'config:patch-pi-native',
      capability: 'config',
      kind: 'command',
      handler: safeHandler(async (patches: RawConfigPatch[]) => {
        patchPiNativeRaw(patches)
      })
    },
    // The Raw config pane's whole-file write. pi has no config schema, so the
    // pane is a text editor and this takes the user's text verbatim — the
    // validity check inside the writer is what stops a broken file reaching pi.
    {
      channel: 'config:write-pi-native-text',
      capability: 'config',
      kind: 'command',
      handler: safeHandler(async (text: string) => {
        writePiNativeRawText(text)
      })
    },

    // The same raw pair for pi's MODEL CATALOG (~/.pi/agent/models.json). Unlike
    // settings.json this file has a second writer — the shared-provider
    // projection — so the read also reports which provider entries that writer
    // owns, and the patch refuses them. Cache invalidation lives inside
    // patchPiModelsRaw (models.json IS the model catalog, so an edit the picker
    // cannot see would look broken), not here.
    {
      channel: 'config:read-pi-models-raw',
      capability: 'config',
      kind: 'query',
      handler: safeHandler(async () => readPiModelsRaw())
    },
    {
      channel: 'config:patch-pi-models',
      capability: 'config',
      kind: 'command',
      handler: safeHandler(async (patches: RawConfigPatch[]) => {
        patchPiModelsRaw(patches)
      })
    },

    // -----------------------------------------------------------------------
    // opencode agent CRUD — list/read/save/delete/disable custom + built-in agents
    // -----------------------------------------------------------------------
    {
      channel: 'opencode-agents:list',
      capability: 'config',
      kind: 'query',
      handler: safeHandler(async (cwd?: string) => listAgents(cwd))
    },
    // The agent types an engine can spawn, with their native colours (ADR-094):
    // read-only, and engine-neutral, so it is not an `opencode-agents:*` verb.
    {
      channel: 'config:list-agent-types',
      capability: 'config',
      kind: 'query',
      handler: safeHandler(async (engine: string, cwd?: string) => {
        // The engine table's own keys: a new engine is accepted the moment it has a meta.
        if (typeof engine !== 'string' || !Object.hasOwn(ENGINE_META, engine)) {
          throw new Error(`Unknown engine: ${engine}`)
        }
        return listAgentTypesChecked(
          engine as EngineId,
          typeof cwd === 'string' && cwd ? cwd : undefined
        )
      })
    },
    {
      channel: 'opencode-agents:read',
      capability: 'config',
      kind: 'query',
      handler: safeHandler(async (name: string, scope: string, cwd?: string) => {
        assertSafeIdSegment(name, 'agent name')
        return readAgent(name, scope as 'global' | 'project', cwd)
      })
    },
    {
      channel: 'opencode-agents:save',
      capability: 'config',
      kind: 'command',
      handler: safeHandler(async (input: OpencodeAgentInput, cwd?: string) => {
        assertSafeIdSegment(input?.name, 'agent name')
        return saveAgent(input, cwd)
      })
    },
    {
      channel: 'opencode-agents:delete',
      capability: 'config',
      kind: 'command',
      handler: safeHandler(async (name: string, scope: string, cwd?: string) => {
        assertSafeIdSegment(name, 'agent name')
        return deleteAgent(name, scope as 'global' | 'project', cwd)
      })
    },
    {
      channel: 'opencode-agents:set-disabled',
      capability: 'config',
      kind: 'command',
      handler: safeHandler(
        async (name: string, scope: string, cwd: string | undefined, disabled: boolean) => {
          assertSafeIdSegment(name, 'agent name')
          return setAgentDisabled(name, scope as 'global' | 'project', cwd, disabled)
        }
      )
    },
    // `chat`, not `config`: this one spends model tokens.
    {
      channel: 'opencode-agents:generate',
      capability: 'chat',
      kind: 'command',
      handler: safeHandler(async (description: string, cwd?: string) =>
        generateAgent(description, cwd)
      )
    },

    // -----------------------------------------------------------------------
    // MCP writes (Claude-only for the live verbs: capabilities.hostedMcp AND
    // method presence — opencode advertises hostedMcp:true but does not
    // implement the MCP methods)
    // -----------------------------------------------------------------------
    {
      channel: 'mcp:toggle',
      capability: 'config',
      kind: 'command',
      sessionIdArg: 0,
      handler: safeHandler(async (routingId: string, serverName: string, enabled: boolean) => {
        const session = manager.get(routingId)
        if (!session) throw new Error('No active session')
        if (!session.capabilities.hostedMcp || !session.mcpToggleServer)
          throw new Error('Provider does not support hosted MCP')
        await session.mcpToggleServer(serverName, enabled)
      })
    },
    {
      channel: 'mcp:reconnect',
      capability: 'config',
      kind: 'command',
      sessionIdArg: 0,
      handler: safeHandler(async (routingId: string, serverName: string) => {
        const session = manager.get(routingId)
        if (!session) throw new Error('No active session')
        if (!session.capabilities.hostedMcp || !session.mcpReconnectServer)
          throw new Error('Provider does not support hosted MCP')
        await session.mcpReconnectServer(serverName)
      })
    },
    {
      channel: 'mcp:set-servers',
      capability: 'config',
      kind: 'command',
      sessionIdArg: 0,
      handler: safeHandler(async (routingId: string, servers: Record<string, unknown>) => {
        const session = manager.get(routingId)
        if (!session) throw new Error('No active session')
        if (!session.capabilities.hostedMcp || !session.mcpSetServers)
          throw new Error('Provider does not support hosted MCP')
        return await session.mcpSetServers(servers)
      })
    },
    // MCP config file writes (direct file access, no session needed)
    {
      channel: 'mcp:save-servers',
      capability: 'config',
      kind: 'command',
      handler: (scope: string, servers: Record<string, unknown>, cwd?: string) =>
        saveMcpServers(scope as 'user' | 'project' | 'local', servers as never, cwd)
    },
    {
      channel: 'mcp:remove-server',
      capability: 'config',
      kind: 'command',
      // Legacy layer only (McpDialog's own files): cli.js's scopes go through `mcp:cli-remove`.
      // `claudeui` = every legacy scope; a native scope name keeps the old per-scope meaning.
      handler: (scope: string, serverName: string, cwd?: string) => {
        if (scope === 'claudeui') return removeClaudeUiLegacyMcpServer(serverName, cwd)
        removeMcpServer(scope as 'user' | 'project' | 'local', serverName, cwd, {
          legacyLayer: true
        })
      }
    },
    // Native writes: cli.js's own `mcp add-json` / `mcp remove` (claude-mcp-cli.ts)
    {
      channel: 'mcp:cli-add',
      capability: 'config',
      kind: 'command',
      handler: (scope: string, name: string, config: McpServerConfig, cwd?: string) =>
        addMcpServerNative(scope as NativeMcpScope, name, config, cwd)
    },
    {
      channel: 'mcp:cli-remove',
      capability: 'config',
      kind: 'command',
      handler: (scope: string, name: string, cwd?: string) =>
        removeMcpServerNative(scope as NativeMcpScope, name, cwd)
    },
    {
      channel: 'mcp:reload',
      capability: 'config',
      kind: 'command',
      sessionIdArg: 0,
      handler: safeHandler(
        async (routingId: string, expect?: { name: string; present: boolean }) => {
          const session = manager.get(routingId)
          if (!session) throw new Error('No active session')
          if (!session.capabilities.hostedMcp || !session.mcpReloadServers)
            throw new Error('Provider does not support hosted MCP')
          await session.mcpReloadServers(expect)
        }
      )
    },
    // MCP disabled state (direct ~/.claude.json access, no session needed)
    {
      channel: 'mcp:toggle-disabled',
      capability: 'config',
      kind: 'command',
      handler: async (cwd: string, serverName: string, enabled: boolean) => {
        const disabled = readDisabledMcpServers(cwd)
        let updated: string[]
        if (enabled) {
          updated = disabled.filter((n) => n !== serverName)
        } else {
          updated = disabled.includes(serverName) ? disabled : [...disabled, serverName]
        }
        writeDisabledMcpServers(cwd, updated)
      }
    },

    // -----------------------------------------------------------------------
    // Proxy probe + opencode price refresh
    // -----------------------------------------------------------------------
    {
      channel: 'proxy:test-connection',
      capability: 'config',
      kind: 'command',
      handler: safeHandler(async (proxy: ProxySettings) => {
        return await testProxyConnection(proxy)
      })
    },
    // Phase 9b: fetch the models.dev price catalog (ADR-071 §5), persist + register.
    // Host-side work, not host-physical, so it rides the everything-remote
    // ruling like the rest of this file.
    {
      channel: 'usage:refresh-prices',
      capability: 'config',
      kind: 'command',
      handler: safeHandler(async () => refreshPrices())
    }
  ]
}
