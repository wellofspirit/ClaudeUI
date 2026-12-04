/**
 * The Antigravity approval gate of one `agy acp` process (ADR-126): everything the session needs
 * to put ClaudeUI's rules in front of agy, and to stop agy when they are not.
 *
 * `start()`, before agy is spawned (any failure and the session does not start, naming the cause):
 *  1. writes the hook script to ClaudeUI's own data folder, version-keyed;
 *  2. chooses the hook's runtime (`node-choice.ts`): Electron as Node in the desktop app, else a
 *     Node the process can run (this one when it is Node, else one on the search path); none, and
 *     the session refuses to start rather than run without the gate;
 *  3. writes and reads back the `claudeui` entry of agy's global `hooks.json`
 *     (`<gemini-dir>/config/hooks.json`);
 *  4. listens on loopback (`AgyGateHost`) and watches the global and the workspace `hooks.json`
 *     (H5: a file that stops parsing, or an entry that changes, trips the session);
 *  5. returns agy's extra arguments (`--gemini-dir` when ClaudeUI chose the folder) and the
 *     environment the hook needs, which the session puts on agy's spawn only.
 *
 * Per hook request: mark the call for the tripwire on receipt (H1), decide with the adapter and
 * the session's LIVE state (the mode the user asked for, whether agy's auto mode is really on, the
 * root conversation, which follows the ACP session id; the session's rules and its "allow for this
 * session" set, which outlive this process), record the decision (H4). The records are the
 * tripwire's only. The conversations `send_message` may reach are learned from ACP (a child's
 * `<conversation>:call_n` ids), never from a hook request: the gate's token is in every agent
 * shell. Cards re-run the same evaluation on the ACP request (S11) and re-check the path facts at
 * the answer (R15).
 */
import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { chooseNode, currentElectron, type NodeChoice } from '../harness/detect/node-choice'
import type { MergedClaudeRules } from '../pi/permission-engine'
import { logger } from '../services/logger'
import { AgyGateHost } from './AgyGateHost'
import {
  AGY_HOOK_ENV,
  AGY_HOOK_FILE,
  AGY_HOOK_SOURCE,
  AGY_HOOK_VERSION,
  agyHooksEntry
} from './agy-hook-source'
import {
  agyHooksPath,
  agyHooksProblem,
  installAgyHooksEntry,
  readAgyHooks,
  watchAgyHooks
} from './agy-hooks-file'
import { isRecord, type AgyGateContext } from './agy-ladder-adapter'
import {
  agyCallFromPermissionRequest,
  agyCardInfo,
  agyFactsHold,
  decideAgyPreTool,
  type AgyCardInfo,
  type AgyFactsSnapshot,
  type AgyGateAnswer
} from './agy-gate-verdict'
import { acpToolCallId, AgyTripwire, type AgyToolEvent } from './agy-tripwire'

const LOG = 'AgyGate'

/** The gate could not start: the session must not either. */
export class AgyGateError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AgyGateError'
  }
}

/** The session's state the gate reads on every call. */
export interface AgyGateLive {
  /** The permission mode the user asked for (never one adopted from agy's reports). */
  mode: string
  /** agy reports its own `auto` mode as the session's mode. */
  agyAuto: boolean
  /** agy's session mode as it reports it (H4's allowlist depends on it); null before it has. */
  agyMode: string | null
  /** The ACP session id (the root conversation); null before agy has given one. */
  rootConversationId: string | null
  mcpServers: readonly string[]
}

export interface AgyGateLaunch {
  /** Extra `agy acp` arguments. */
  args: string[]
  /** The hook's environment, for agy's spawn only. */
  env: Record<string, string>
}

/** What the session uses of a gate (tests give it a fake). */
export interface AgySessionGate {
  readonly active: boolean
  start(): Promise<AgyGateLaunch>
  /** Why the global `hooks.json` does not carry the entry now, or undefined. */
  verify(): string | undefined
  /** Live traffic from here on (H2). */
  arm(): void
  setStopping(stopping: boolean): void
  toolEvent(event: AgyToolEvent): void
  /** False: the gate never saw this call (answer deny, then trip). */
  permissionRequested(acpToolCallId: string): boolean
  /** Undefined: the request cannot be read (answer deny). */
  cardFor(toolCall: unknown): AgyCardInfo | undefined
  factsHold(facts: AgyFactsSnapshot): boolean
  dispose(): void
}

export interface AgyGateOptions {
  cwd: string
  /** agy's data folder (absolute). */
  geminiDir: string
  /** ClaudeUI chose the folder: agy gets `--gemini-dir`. */
  passGeminiDir: boolean
  live: () => AgyGateLive
  onTrip: (reason: string) => void
  /** A card is open (the tripwire's early check waits). */
  cardsOpen?: () => boolean
  /** The session's merged rules (cached by the session, which outlives this gate). */
  rules: () => MergedClaudeRules
  /** The session's "allow for this session" keys. */
  sessionAllows: ReadonlySet<string>
  /** Where the hook script is written; default `~/.claude/ui/agy-hook`. */
  hookBaseDir?: string
  chooseRuntime?: () => Promise<NodeChoice>
  graceMs?: number
  /** The hooks files' stat poll (`watchAgyHooks`). */
  pollMs?: number
  /**
   * Replaces the rule ladder for every hook request, for a process that must run no tool at all
   * (the history reader, `agy-aux.ts`: a fixed deny). The tripwire keeps no record of such a
   * request (it is never armed there). Everything else about the gate is unchanged: the hook
   * script, its runtime, the `hooks.json` entry, the listener and its watch.
   */
  decide?: (payload: unknown) => Pick<AgyGateAnswer, 'decision' | 'reason'>
}

/** `~/.claude/ui/agy-hook`: the per-user ClaudeUI root, never world-writable like the temp folder. */
export function defaultAgyHookBaseDir(): string {
  return path.join(homedir(), '.claude', 'ui', 'agy-hook')
}

/**
 * agy's data folder: ClaudeUI's choice (`CLAUDEUI_AGY_GEMINI_DIR` or a dependency), else agy's own
 * default. Every spawn takes it through `agyDataDirs()` (`agy-data-dirs.ts`).
 */
export function resolveAgyGeminiDir(chosen: string | undefined): {
  geminiDir: string
  passGeminiDir: boolean
} {
  if (chosen !== undefined && chosen !== '') {
    if (!path.isAbsolute(chosen)) {
      throw new AgyGateError(`The Antigravity data folder must be an absolute path: ${chosen}`)
    }
    return { geminiDir: path.resolve(chosen), passGeminiDir: true }
  }
  return { geminiDir: path.join(homedir(), '.gemini'), passGeminiDir: false }
}

/**
 * Write the version-keyed hook script (rewritten when its content differs: a hand edit or a
 * broken write), through a temp file and a rename so agy never runs a half-written file.
 */
export function writeAgyHookScript(baseDir: string): string {
  const dir = path.join(baseDir, AGY_HOOK_VERSION)
  const file = path.join(dir, AGY_HOOK_FILE)
  try {
    if (readFileSync(file, 'utf8') === AGY_HOOK_SOURCE) return file
  } catch {
    /* absent or unreadable: written below */
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const temp = path.join(dir, `.${AGY_HOOK_FILE}.${process.pid}-${randomBytes(6).toString('hex')}`)
  writeFileSync(temp, AGY_HOOK_SOURCE, { mode: 0o600, flag: 'wx' })
  renameSync(temp, file)
  return file
}

/**
 * The runtime the hook runs on: Electron as Node in the desktop app (the hook's own exec sets
 * `ELECTRON_RUN_AS_NODE`); elsewhere this process when it is Node (not Bun, whose compiled server
 * binary cannot run a script), else a Node on the search path.
 */
export function chooseAgyHookRuntime(): Promise<NodeChoice> {
  const electron = currentElectron()
  if (electron) return chooseNode([], { electron, pathEntries: [] })
  const self = process.versions.bun === undefined ? [process.execPath] : []
  const pathEntries = (process.env.PATH ?? '').split(path.delimiter).filter((dir) => dir !== '')
  return chooseNode(self, { electron: null, pathEntries })
}

function realpathOrSelf(p: string): string {
  try {
    return realpathSync.native(p)
  } catch {
    return p
  }
}

/** The hook payload's ids, when usable. */
function payloadIds(
  payload: unknown
): { conversationId: string; rootConversationId: string; toolCallId: string } | undefined {
  if (!isRecord(payload) || !isRecord(payload.toolCall)) return undefined
  const { conversationId, rootConversationId } = payload
  const toolCallId = payload.toolCall.id
  if (
    typeof conversationId !== 'string' ||
    conversationId === '' ||
    typeof rootConversationId !== 'string' ||
    rootConversationId === '' ||
    typeof toolCallId !== 'string' ||
    toolCallId === ''
  ) {
    return undefined
  }
  return { conversationId, rootConversationId, toolCallId }
}

export class AgyGate implements AgySessionGate {
  private host: AgyGateHost | null = null
  private stopWatching: (() => void) | null = null
  private readonly tripwire: AgyTripwire
  private readonly entry = agyHooksEntry()
  private readonly hooksFile: string
  private readonly workspaceHooksFile: string
  private readonly hookBaseDir: string
  private canonicalGeminiDir: string
  /** Child conversations agy reported over ACP under this root (`<conversation>:call_n`). */
  private readonly conversations = new Set<string>()
  private recheckTimer: ReturnType<typeof setTimeout> | null = null
  private started = false
  private disposed = false
  private tripped = false

  constructor(private readonly opts: AgyGateOptions) {
    this.hooksFile = agyHooksPath(opts.geminiDir)
    this.workspaceHooksFile = path.join(opts.cwd, '.agents', 'hooks.json')
    this.hookBaseDir = opts.hookBaseDir ?? defaultAgyHookBaseDir()
    this.canonicalGeminiDir = opts.geminiDir
    this.tripwire = new AgyTripwire({
      onTrip: (reason) => this.trip(reason),
      verify: () => this.verify(),
      ...(opts.cardsOpen ? { cardsOpen: opts.cardsOpen } : {}),
      ...(opts.graceMs === undefined ? {} : { graceMs: opts.graceMs })
    })
  }

  get active(): boolean {
    return this.started && !this.disposed
  }

  async start(): Promise<AgyGateLaunch> {
    if (this.started || this.disposed)
      throw new AgyGateError('The permission gate was already used')
    const script = writeAgyHookScript(this.hookBaseDir)
    const runtime = await (this.opts.chooseRuntime ?? chooseAgyHookRuntime)()
    if (runtime.kind === 'none') {
      throw new AgyGateError(
        `Antigravity's approval hook needs a Node runtime and none was found (${runtime.reason})`
      )
    }
    if (this.disposed) throw new AgyGateError('The permission gate was stopped while starting')
    // Canonicalised once (`~/.gemini` may be a link), after the folder may have been created.
    installAgyHooksEntry(this.hooksFile, this.entry)
    this.canonicalGeminiDir = realpathOrSelf(this.opts.geminiDir)
    const host = new AgyGateHost((payload) => this.decide(payload))
    this.host = host
    const { url, token } = await host.start()
    if (this.disposed) {
      host.dispose()
      throw new AgyGateError('The permission gate was stopped while starting')
    }
    this.stopWatching = watchAgyHooks(
      [this.hooksFile, this.workspaceHooksFile],
      () => this.scheduleRecheck(),
      this.opts.pollMs
    )
    this.started = true
    logger.info(LOG, `gate listening; hook ${script} on ${runtime.kind} ${runtime.path}`)
    return {
      args: this.opts.passGeminiDir ? ['--gemini-dir', this.opts.geminiDir] : [],
      env: {
        [AGY_HOOK_ENV.hook]: script,
        [AGY_HOOK_ENV.node]: runtime.path,
        [AGY_HOOK_ENV.url]: url,
        [AGY_HOOK_ENV.token]: token
      }
    }
  }

  verify(): string | undefined {
    const problem = agyHooksProblem(this.hooksFile, this.entry)
    if (problem) return problem
    const workspace = readAgyHooks(this.workspaceHooksFile)
    if (workspace.state === 'unparsable') return `${this.workspaceHooksFile} ${workspace.why}`
    return undefined
  }

  arm(): void {
    this.tripwire.arm()
  }

  setStopping(stopping: boolean): void {
    this.tripwire.setStopping(stopping)
  }

  toolEvent(event: AgyToolEvent): void {
    if (typeof event.toolCallId === 'string') this.learnConversation(event.toolCallId)
    this.tripwire.toolEvent(event)
  }

  permissionRequested(acpToolCallId: string): boolean {
    this.learnConversation(acpToolCallId)
    return this.tripwire.permissionRequested(acpToolCallId)
  }

  /** A child's ACP id names its conversation: `<conversation>:call_n`. */
  private learnConversation(acpToolCallId: string): void {
    const sep = acpToolCallId.indexOf(':')
    if (sep > 0) this.conversations.add(acpToolCallId.slice(0, sep))
  }

  cardFor(toolCall: unknown): AgyCardInfo | undefined {
    const context = this.context()
    if (!context) return undefined
    const call = agyCallFromPermissionRequest(toolCall, context.rootConversationId)
    return call ? agyCardInfo(call, context) : undefined
  }

  factsHold(facts: AgyFactsSnapshot): boolean {
    const context = this.context()
    return context !== undefined && agyFactsHold(facts, context)
  }

  /** Trip: once, from the tripwire, a watched file, or the session (it found the bypass). */
  trip(reason: string): void {
    if (this.disposed || this.tripped) return
    this.tripped = true
    this.tripwire.dispose()
    this.opts.onTrip(reason)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.tripwire.dispose()
    this.stopWatching?.()
    this.stopWatching = null
    if (this.recheckTimer) clearTimeout(this.recheckTimer)
    this.recheckTimer = null
    this.host?.dispose()
    this.host = null
  }

  /** One hook request: marked on receipt (H1), decided on the live state, the answer recorded (H4). */
  decide(payload: unknown): AgyGateAnswer {
    const fixed = this.opts.decide
    if (fixed) {
      const answer = fixed(payload)
      return {
        decision: answer.decision,
        ...(answer.reason === undefined ? {} : { reason: answer.reason })
      }
    }
    const live = this.opts.live()
    const root = live.rootConversationId
    const ids = payloadIds(payload)
    const ours = ids !== undefined && root !== null && ids.rootConversationId === root
    const acpId = ours ? acpToolCallId(ids.conversationId, root, ids.toolCallId) : undefined
    if (acpId !== undefined) this.tripwire.received(acpId)
    const context = this.context(live)
    const answer: AgyGateAnswer = context
      ? decideAgyPreTool(payload, context)
      : {
          decision: 'deny',
          reason:
            "ClaudeUI's permission gate refused the call: the session has no conversation yet.",
          source: 'agy-payload'
        }
    if (acpId !== undefined) this.tripwire.decided(acpId, answer.decision)
    if (logger.isEnabled(LOG, 'debug')) {
      logger.debug(LOG, `${acpId ?? '?'} → ${answer.decision} (${answer.source ?? ''})`)
    }
    return {
      decision: answer.decision,
      ...(answer.reason === undefined ? {} : { reason: answer.reason })
    }
  }

  private context(live = this.opts.live()): AgyGateContext | undefined {
    if (live.rootConversationId === null) return undefined
    return {
      mode: live.mode,
      agyAuto: live.agyAuto,
      agyMode: live.agyMode,
      cwd: this.opts.cwd,
      rules: this.opts.rules(),
      sessionAllows: this.opts.sessionAllows,
      geminiDir: { spelled: this.opts.geminiDir, canonical: this.canonicalGeminiDir },
      rootConversationId: live.rootConversationId,
      mcpServers: live.mcpServers,
      gateFiles: [this.hooksFile, this.hookBaseDir, this.workspaceHooksFile],
      knownConversations: this.conversations
    }
  }

  /** A watched file changed: check it once the writer is done (H5). */
  private scheduleRecheck(): void {
    if (this.disposed || this.recheckTimer) return
    this.recheckTimer = setTimeout(() => {
      this.recheckTimer = null
      if (this.disposed) return
      const problem = this.verify()
      if (problem) this.trip(problem)
    }, 50)
    this.recheckTimer.unref?.()
  }
}
