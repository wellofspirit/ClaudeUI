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
 *     (`<gemini-dir>/config/hooks.json`); on Windows, runs the entry as agy does and refuses the
 *     session when its answer is not exactly the hook's (`agy-entry-selftest.ts`);
 *  4. listens on loopback (`AgyGateHost`) and watches the global and the workspace `hooks.json`
 *     (H5: a file that stops parsing, or an entry that changes, trips the session);
 *  5. returns agy's extra arguments (`--gemini-dir` when ClaudeUI chose the folder) and the
 *     environment the hook needs, which the session puts on agy's spawn only.
 *
 * Per hook request: mark the call for the tripwire on receipt (H1), decide with the adapter and
 * the session's LIVE state (the mode the user asked for, whether agy's auto mode is really on, the
 * root conversation, which follows the ACP session id; the session's rules and its "allow for this
 * session" set, which outlive this process), record the decision (H4). The records are the
 * tripwire's; a hosted record additionally binds to a matching live ACP frame at consumption. The conversations `send_message` may reach are learned from ACP (a child's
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
import { AgyHostedRecordOverflow, AgyHostedRecords, argsHash } from './agy-hosted-records'
import { AGY_REC_FILE, AGY_REC_SOURCE, AGY_REC_VERSION } from './agy-record-source'
import {
  AgyKnownServers,
  agyMcpConfigPath,
  readAgyGlobalMcpNames,
  type AgyKnownServer
} from './agy-mcp-config'
import { AgyGateHost } from './AgyGateHost'
import {
  AGY_HOOK_ENV,
  AGY_HOOK_FILE,
  AGY_HOOK_SOURCE,
  AGY_HOOK_VERSION,
  agyHookCommand,
  agyHooksEntry
} from './agy-hook-source'
import { runAgyEntrySelfTest, type AgyEntrySelfTest } from './agy-entry-selftest'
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
  mcpServers: readonly AgyKnownServer[]
  nonUserInput: boolean
  hostedReady: boolean
  target?: AgyGateContext['target']
  sessionToolsGate?: AgyGateContext['sessionToolsGate']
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
  readonly records: AgyHostedRecords
  approveHosted(acpId: string): boolean
  start(): Promise<AgyGateLaunch>
  /** Why the global `hooks.json` does not carry the entry now, or undefined. */
  verify(): string | undefined
  /** Live traffic from here on (H2). */
  arm(): void
  setStopping(stopping: boolean): void
  toolEvent(event: AgyToolEvent): void
  /** Optional for substitute gates; without these the queued-cancellation exception stays off. */
  rejectAnswered?(): void
  promptAnswered?(): void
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
  /** Untrusted hook observation, for display only; never use it for permissions. */
  onConversationSeen?: (conv: string, payload: Readonly<Record<string, unknown>>) => void
  /** Untrusted recorder observation, for display only; never use it for permissions. */
  onRecord?: (event: 'PostToolUse' | 'Stop', payload: Readonly<Record<string, unknown>>) => void
  /** The session's merged rules (cached by the session, which outlives this gate). */
  rules: () => MergedClaudeRules
  /** The session's "allow for this session" keys. */
  sessionAllows: ReadonlySet<string>
  /** Where the hook script is written; default `~/.claude/ui/agy-hook`. */
  hookBaseDir?: string
  /** Override when the persistent hosted shim is written outside its default directory. */
  hostedBaseDir?: string
  chooseRuntime?: () => Promise<NodeChoice>
  /** The platform whose hook entries are written and checked (default `process.platform`; tests). */
  platform?: NodeJS.Platform
  /** Windows only: the entry self-test (`agy-entry-selftest.ts`); tests inject a runner. */
  entrySelfTest?: AgyEntrySelfTest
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
  return writeScript(baseDir, AGY_HOOK_VERSION, AGY_HOOK_FILE, AGY_HOOK_SOURCE)
}

function writeScript(baseDir: string, version: string, filename: string, source: string): string {
  const dir = path.join(baseDir, version)
  const file = path.join(dir, filename)
  try {
    if (readFileSync(file, 'utf8') === source) return file
  } catch {
    /* absent or unreadable: written below */
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const temp = path.join(dir, `.${filename}.${process.pid}-${randomBytes(6).toString('hex')}`)
  writeFileSync(temp, source, { mode: 0o600, flag: 'wx' })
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
  readonly records = new AgyHostedRecords()
  private readonly knownServers = new AgyKnownServers()
  private mcpGlobalsUnknown = false
  private readonly childAsks = new Set<string>()
  private readonly recordTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private stopping = false
  private host: AgyGateHost | null = null
  private stopWatching: (() => void) | null = null
  private readonly tripwire: AgyTripwire
  private readonly platform: NodeJS.Platform
  private readonly entry: Record<string, unknown>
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
    this.platform = opts.platform ?? process.platform
    this.entry = agyHooksEntry(this.platform)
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
    const recorder = writeScript(
      this.hookBaseDir,
      `rec-${AGY_REC_VERSION}`,
      AGY_REC_FILE,
      AGY_REC_SOURCE
    )
    const runtime = await (this.opts.chooseRuntime ?? chooseAgyHookRuntime)()
    if (runtime.kind === 'none') {
      throw new AgyGateError(
        `Antigravity's approval hook needs a Node runtime and none was found (${runtime.reason})`
      )
    }
    if (this.disposed) throw new AgyGateError('The permission gate was stopped while starting')
    // Canonicalised once (`~/.gemini` may be a link), after the folder may have been created.
    installAgyHooksEntry(this.hooksFile, this.entry, this.platform)
    if (this.platform === 'win32') {
      const problem = await (this.opts.entrySelfTest ?? runAgyEntrySelfTest)({
        command: agyHookCommand(this.platform),
        script,
        runtime: runtime.path
      })
      if (problem) {
        throw new AgyGateError(
          `Antigravity's approval hook does not run on this PC, so the session did not start: ${problem}`
        )
      }
      if (this.disposed) throw new AgyGateError('The permission gate was stopped while starting')
    }
    this.canonicalGeminiDir = realpathOrSelf(this.opts.geminiDir)
    const watched = [this.hooksFile, this.workspaceHooksFile]
    // The auxiliary history reader has a fixed deny-all policy and never resolves MCP names.
    if (!this.opts.decide) watched.push(agyMcpConfigPath(this.opts.geminiDir))
    const host = new AgyGateHost(
      (payload) => this.decide(payload),
      undefined,
      (payload) => this.record(payload)
    )
    this.host = host
    const { url, token } = await host.start()
    if (this.disposed) {
      host.dispose()
      throw new AgyGateError('The permission gate was stopped while starting')
    }
    this.stopWatching = watchAgyHooks(watched, () => this.scheduleRecheck(), this.opts.pollMs)
    // Snapshot after subscribing: no lost edit between the initial read and the watch.
    if (!this.opts.decide) this.refreshGlobalNames()
    this.started = true
    logger.info(LOG, `gate listening; hook ${script} on ${runtime.kind} ${runtime.path}`)
    return {
      args: this.opts.passGeminiDir ? ['--gemini-dir', this.opts.geminiDir] : [],
      env: {
        [AGY_HOOK_ENV.hook]: script,
        [AGY_HOOK_ENV.recorder]: recorder,
        [AGY_HOOK_ENV.node]: runtime.path,
        [AGY_HOOK_ENV.url]: url,
        [AGY_HOOK_ENV.token]: token
      }
    }
  }

  verify(): string | undefined {
    const problem = agyHooksProblem(this.hooksFile, this.entry, this.platform)
    if (problem) return problem
    const workspace = readAgyHooks(this.workspaceHooksFile)
    if (workspace.state === 'unparsable') return `${this.workspaceHooksFile} ${workspace.why}`
    return undefined
  }

  arm(): void {
    this.tripwire.arm()
  }

  setStopping(stopping: boolean): void {
    this.stopping = stopping
    if (stopping) this.clearPending()
    this.tripwire.setStopping(stopping)
  }

  toolEvent(event: AgyToolEvent): void {
    if (typeof event.toolCallId === 'string') {
      this.learnConversation(event.toolCallId)
      if (event.status === 'completed' || event.status === 'failed')
        this.records.revoke(event.toolCallId)
    }
    this.tripwire.toolEvent(event)
  }

  rejectAnswered(): void {
    this.tripwire.rejectAnswered()
  }

  promptAnswered(): void {
    this.tripwire.promptAnswered()
  }

  permissionRequested(acpToolCallId: string): boolean {
    this.learnConversation(acpToolCallId)
    this.childAsks.delete(acpToolCallId)
    return this.tripwire.permissionRequested(acpToolCallId)
  }

  approveHosted(acpId: string): boolean {
    return this.records.approve(acpId)
  }

  private clearPending(): void {
    this.records.clear()
    this.childAsks.clear()
    for (const timer of this.recordTimers.values()) clearTimeout(timer)
    this.recordTimers.clear()
  }

  private refreshGlobalNames(): void {
    try {
      const names = readAgyGlobalMcpNames(this.opts.geminiDir)
      this.knownServers.add(names.map((name) => ({ name, origin: 'agy' })))
      this.mcpGlobalsUnknown = false
    } catch {
      this.mcpGlobalsUnknown = true
      this.records.clear()
    }
  }

  /** /record never updates grants or the set of ACP-authenticated conversations. */
  private record(payload: unknown): void {
    if (
      this.disposed ||
      this.tripped ||
      this.stopping ||
      !isRecord(payload) ||
      !payload.rootConversationId ||
      this.opts.live().rootConversationId !== payload.rootConversationId ||
      typeof payload.conversationId !== 'string'
    )
      return
    const event = payload.hookEventName
    if (event !== 'Stop' && event !== 'PostToolUse') return
    const ids = event === 'PostToolUse' ? payloadIds(payload) : undefined
    if (ids && ids.conversationId !== ids.rootConversationId) {
      const id = acpToolCallId(ids.conversationId, ids.rootConversationId, ids.toolCallId)
      if (this.childAsks.has(id) && !this.recordTimers.has(id)) {
        const timer = setTimeout(() => {
          this.recordTimers.delete(id)
          if (this.childAsks.has(id))
            this.trip(`${id} completed without the approval ClaudeUI required`)
        }, 250)
        this.recordTimers.set(id, timer)
        timer.unref?.()
      }
    }
    this.tap(() => this.opts.onRecord?.(event, payload))
  }

  private tap(observe: () => void): void {
    try {
      observe()
    } catch {
      logger.warn(LOG, 'An Antigravity observation callback failed')
    }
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
    this.clearPending()
    this.tripwire.dispose()
    this.opts.onTrip(reason)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.clearPending()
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
    const stopped = {
      decision: 'deny',
      reason: 'The Antigravity permission gate is stopped.'
    } as const
    if (this.tripped || this.disposed) return stopped
    const fixed = this.opts.decide
    if (fixed) {
      if (this.stopping) return stopped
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
    if (this.stopping) {
      // A terminal ACP frame may arrive after the stop ends. H1 and H4 still apply.
      if (acpId !== undefined) {
        this.tripwire.received(acpId)
        this.tripwire.decided(acpId, 'deny')
      }
      return stopped
    }
    const seen = acpId !== undefined && this.tripwire.seen(acpId)
    if (acpId !== undefined && this.records.has(acpId)) return this.duplicate(acpId)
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
    if (acpId !== undefined && ids && isRecord(payload)) {
      if (answer.hostedBare) {
        // A reject/interrupt/terminal revokes the live record. A later hook must not revive it
        // while an ACP frame can still be seen (the tripwire remembers ids until process exit).
        if (seen) return this.duplicate(acpId)
        const stepIdx = payload.stepIdx
        if (
          typeof stepIdx !== 'number' ||
          !Number.isSafeInteger(stepIdx) ||
          stepIdx < 0 ||
          acpId.includes(':') ||
          !isRecord(payload.toolCall)
        ) {
          answer.decision = 'deny'
          answer.reason = 'Cannot bind this hosted call to a live Antigravity step.'
        } else {
          try {
            this.records.note({
              id: acpId,
              conversationId: ids.conversationId,
              stepIdx,
              bare: answer.hostedBare,
              argsHash: argsHash(payload.toolCall.args ?? {}),
              decision: answer.decision
            })
          } catch (err) {
            if (!(err instanceof AgyHostedRecordOverflow)) throw err
            return this.tampering(err.message)
          }
        }
      }
      if (ids.conversationId !== ids.rootConversationId && answer.decision === 'force_ask')
        this.childAsks.add(acpId)
      this.tripwire.decided(acpId, answer.decision)
      this.tap(() => this.opts.onConversationSeen?.(ids.conversationId, payload))
    }
    if (logger.isEnabled(LOG, 'debug')) {
      logger.debug(LOG, `${acpId ?? '?'} → ${answer.decision} (${answer.source ?? ''})`)
    }
    return {
      decision: answer.decision,
      ...(answer.reason === undefined ? {} : { reason: answer.reason })
    }
  }

  private duplicate(id: string): AgyGateAnswer {
    return this.tampering(`Duplicate Antigravity hosted tool call id: ${id}`)
  }

  private tampering(reason: string): AgyGateAnswer {
    logger.warn(LOG, reason)
    this.trip(reason)
    return { decision: 'deny', reason }
  }

  private context(live = this.opts.live()): AgyGateContext | undefined {
    if (live.rootConversationId === null) return undefined
    this.knownServers.add(live.mcpServers)
    return {
      mode: live.mode,
      agyAuto: live.agyAuto,
      agyMode: live.agyMode,
      cwd: this.opts.cwd,
      rules: this.opts.rules(),
      sessionAllows: this.opts.sessionAllows,
      geminiDir: { spelled: this.opts.geminiDir, canonical: this.canonicalGeminiDir },
      rootConversationId: live.rootConversationId,
      mcpServers: this.knownServers.list(),
      mcpGlobalsUnknown: this.mcpGlobalsUnknown,
      hostedReady: live.hostedReady,
      nonUserInput: live.nonUserInput,
      target: live.target,
      sessionToolsGate: live.sessionToolsGate,
      gateFiles: [
        this.hooksFile,
        this.hookBaseDir,
        this.workspaceHooksFile,
        this.opts.hostedBaseDir ?? path.join(homedir(), '.claude', 'ui', 'agy-mcp')
      ],
      knownConversations: this.conversations
    }
  }

  /** A watched file changed: check it once the writer is done (H5). */
  private scheduleRecheck(): void {
    if (this.disposed || this.recheckTimer) return
    this.recheckTimer = setTimeout(() => {
      this.recheckTimer = null
      if (this.disposed) return
      if (!this.opts.decide) this.refreshGlobalNames()
      const problem = this.verify()
      if (problem) this.trip(problem)
    }, 50)
    this.recheckTimer.unref?.()
  }
}
