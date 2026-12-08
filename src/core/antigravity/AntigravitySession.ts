/**
 * The Antigravity engine session (ADR-124): one unmodified `agy acp` child per ClaudeUI
 * session, spoken to over the Agent Client Protocol (`src/core/acp/`). It runs on the user's own
 * agy data (`~/.gemini/antigravity-cli`): an agy session is the user's own agy conversation.
 * pi's session (`src/core/pi/PiSession.ts`) is the template; the wire facts are agy 1.5.22's.
 *
 * - Spawn, lazily on the first `run()`: `agy acp --disable-telemetry` in the session's cwd
 *   (`agy-locate.ts` says how), `initialize`, then `session/new`, or `session/resume` for a
 *   session that has an agy id (a reopened one, or this one after its process went away).
 *   `-32000` there is a sign-in agy needs (`session:auth-required`). A conversation agy no
 *   longer has (`-32002`), or one that never took a prompt, is replaced by a new one. The
 *   process claims its conversation in `agy-activity.ts` before `session/resume` (or right after
 *   `session/new`) until it really exits: a delete's lock refuses the start (never a replacement),
 *   and ClaudeUI's history reader (`agy-aux.ts`) is ended first when it holds the conversation.
 *   agy inherits no `ANTIGRAVITY_*` variable (`agy-data-dirs.ts`). A turn's end is announced
 *   (`noteAgyConversationChanged`) so the session list refreshes. Every end of the process goes
 *   through `AcpConnection.dispose` (tree read, EOF, SIGKILL of agy, its group and its tree);
 *   tearing down a running turn kills the tree at once.
 * - Mode (ADR-125), model and effort are applied after every new/resume: agy can report a model
 *   it does not run (a known agy bug), so the selection is re-sent each time and a later report
 *   that disagrees is logged. What agy reports is what the session reports; a refused change
 *   leaves it on what agy still runs.
 * - A turn is one `session/prompt`. A prompt sent while one is outstanding (a queued item
 *   forwarded at a root tool call's end, ADR-053) makes agy answer the earlier prompt at once and
 *   carry the rest of the turn on the new one: the turn ends when every prompt it took has been
 *   answered, each counted from the moment `run()` takes it.
 * - Stop (ADR-090) is `session/cancel`, then the open cards answered `cancelled`; agy fails the
 *   running call and answers `cancelled`. Until that turn ends nothing queued joins it.
 * - ClaudeUI's rules reach agy through its PreToolUse hook (ADR-126, `agy-gate.ts`): the gate is
 *   started before agy is spawned (no gate, no session), every hook call is decided by the rule
 *   ladder on the session's live mode, and a runtime tripwire stops agy (the process tree) the
 *   moment a call shows the gate was bypassed. The session then stays unsafe until it is opened
 *   again. `full` (agy's auto mode) is offered only while the gate runs.
 * - agy's `session/request_permission` becomes an approval card (ADR-038), with an edit's diff,
 *   the rule or reason the gate asked for, "always allow" suggestions and a session allow; a call
 *   the gate never saw, or now refuses, is answered deny with no card, and a card's paths are
 *   re-checked at the answer (R15). Every card is withdrawn when its call ends, its turn ends, the
 *   turn stops or the process goes.
 * - Every exit path ends in `disconnected` (ADR-045), and nothing queued survives it.
 */
import { v4 as uuid } from 'uuid'
import type { HostWindowHandle } from '../host'
import type {
  ApprovalDecision,
  AttachmentUpload,
  ChatMessage,
  PendingApproval,
  PermissionSuggestion,
  QueuedItem,
  SessionStatus,
  SkillInfo,
  SlashCommandInfo,
  StatusLineData
} from '../../shared/types'
import { engineMeta } from '../../shared/engine-meta'
import {
  resolveAntigravityCapabilities,
  type ResolvedCapabilities
} from '../../shared/model-capabilities'
import { BaseSession } from '../providers/BaseSession'
import type { EngineSpawnOptions, NonUserItem, NonUserOutcome } from '../providers/ISession'
import { voicePackPlatformKey } from '../../shared/voice-pack'
import { buildSessionMessageWrapper, wrapperSender } from '../../shared/session-message-wrapper'
import { sessionMessageNote } from '../services/agent-note'
import { HELD_INBOX_CAP } from '../services/session-delivery'
import {
  crossEngineDispatcher,
  crossEngineDispatchAvailable
} from '../services/cross-engine-dispatcher'
import { mediaJobs } from '../services/media-jobs'
import { sessionToolsGate, sessionToolsAvailable, runSessionTool } from '../services/session-tools'
import {
  resolveClaudeSkillCatalog,
  type ClaudeSkillCatalog
} from '../services/claude-skill-catalog'
import { getAgyConversationMeta, incrementAgyTokenTotals, unionAgyMcpNames } from '../services/db'
import { recordUsageEvent } from '../services/usage-recorder'
import { agySkillCommands, agySkillListing, agySkillInfos, expandAgyTypedSkill } from './agy-skills'
import { agySessionToolsGuidance, type AgyHostedDeps } from './agy-hosted-tools'
import { collectClaudeMcpForAgy, type AgyMcpCatalog } from './agy-mcp-bridge'
import { readAgyGlobalMcpNames, type AgyKnownServer } from './agy-mcp-config'
import { AgySubagentTracker } from './agy-subagents'
import { readAgyChildInvokeId } from './agy-brain'
import { agyDataDirs } from './agy-data-dirs'
import { agyUsageEvent, agyUsageAccount } from './agy-usage-row'
import { AcpConnectionClosedError, type AcpIncomingRequestContext } from '../acp/AcpConnection'
import type {
  AcpContentBlock,
  AcpPermissionOption,
  AcpRequestPermissionOutcome,
  AcpRequestPermissionRequest,
  AcpStopReason,
  AcpUsage
} from '../acp/acp-protocol'
import { toolFileDiffs, type AcpMapperOutput } from '../acp/acp-event-mapper'
import { persistAllowSuggestions } from '../opencode/permission-compiler'
import { mergedClaudeRulesFor, type MergedClaudeRules } from '../pi/permission-engine'
import { authErrorTranscriptMessage } from '../services/api-error'
import { logger } from '../services/logger'
import { recordSessionEffort } from '../services/session-effort'
import { noteAgySignedOut } from './agy-probe'
import { agyEffortLevels, peekAgyModels } from './model-discovery'
import { AGY_AUTH_PROVIDER_ID, agyModelId, agyModelValue } from './agy-session-config'
import type { AgyCardInfo, AgyFactsSnapshot } from './agy-gate-verdict'
import { noteAgyConversationChanged } from './agy-activity'
import { AgyRunner, type AgyRunnerDeps, StartSuperseded, rejectOutcome } from './agy-runner'
import { agyStatusLine, AGY_ZERO_TOTALS, agyPromptTokens } from './agy-status-line'

export {
  AGY_AUTO_UNAVAILABLE,
  AGY_CONVERSATION_GONE,
  AGY_CONVERSATION_BUSY,
  AGY_CONVERSATION_DELETING,
  AGY_TEARDOWN_CANCEL_WAIT_MS
} from './agy-runner'

const LOG = 'AntigravitySession'

/** A turn that ended for a reason the user should hear about (`end_turn` and `cancelled` say nothing). */
const STOP_NOTICES: Partial<Record<AcpStopReason, string>> = {
  max_tokens: 'Antigravity stopped: the model reached its output limit.',
  max_turn_requests: 'Antigravity stopped: the turn reached its limit of model requests.',
  refusal: 'Antigravity stopped: the model refused to continue.'
}

export { AGY_GEMINI_DIR_ENV } from './agy-data-dirs'

export interface AntigravitySessionDeps extends AgyRunnerDeps {
  /** Override agy's own data dir for this session. */
  geminiDir?: string
  /**
   * Record the level the session runs on under its routing id (null: the model takes none), so
   * a reopen restores it (`recordSessionEffort`, `session_meta.effort`).
   */
  recordEffort?: (routingId: string, effort: string | null) => void
}

/** Said when the gate stops the session (H1–H5). */
export function agyTripMessage(reason: string): string {
  return `Antigravity was stopped because ClaudeUI's permission checks may have been bypassed: ${reason}. Close this session and open it again to continue.`
}

/** One open approval card: the ACP request it answers. */
interface PendingAgyApproval {
  ours: boolean
  toolCallId: string
  options: AcpPermissionOption[]
  answer: (outcome: AcpRequestPermissionOutcome) => void
  /** The path facts the card was raised on (R15). */
  facts: AgyFactsSnapshot
  /** What "allow for this session" adds. */
  sessionAllowKey?: string
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export class AntigravitySession extends BaseSession {
  readonly engineId = 'antigravity' as const

  private readonly runner: AgyRunner
  /** "Allow for this session" keys: the session's, so they outlive a respawn (handed to each gate). */
  private readonly sessionAllows = new Set<string>()
  /** The user's merged permission rules, read again after a settings change or a saved rule. */
  private cachedRules: MergedClaudeRules | null = null

  private disconnected = false
  private turnStartMs = 0
  private accTotalDurationMs = 0
  private pendingApprovals = new Map<string, PendingAgyApproval>()
  /** The last slash-command list sent (agy repeats it at every turn start). */
  private commandsKey = ''

  private totals = { ...AGY_ZERO_TOTALS }
  private nonUserInput = false
  private deliveryEpoch = 0
  private hookModelName: string | null = null
  private tracker: AgySubagentTracker | null = null
  private readonly invokes = new Map<string, Record<string, unknown>>()
  private processDir = ''
  private nativeCommands: SlashCommandInfo[] = []
  private catalog: ClaudeSkillCatalog = { entries: [], skipped: [] }
  private contextUsed = 0
  private contextSize = 0

  constructor(
    routingId: string,
    win: HostWindowHandle | null,
    cwd: string,
    opts: EngineSpawnOptions,
    deps: AntigravitySessionDeps = {}
  ) {
    super(routingId, win, cwd)
    const recordEffortFn =
      deps.recordEffort ??
      ((id: string, effort: string | null) => recordSessionEffort(id, 'antigravity', effort))
    const hosted: AgyHostedDeps = {
      profile: 'session',
      cwd,
      context: () => ({
        fromRoutingId: this.routingId,
        cwd: this.cwd,
        getAutonomyMode: () => this.getAutonomyMode(),
        getMessages: () => this.messageHistory,
        getQueuedUserTurns: () => this.queuedUserTurns(),
        blockedCalls: this.blockedCalls,
        emit: (c, d) => this.send(c, d),
        addDispatchedCost: (e, m, c) => this.addDispatchedCost(e, m, c)
      }),
      media: (args) => mediaJobs.start(args)
    }
    let skipWarning = ''
    let catalog: AgyMcpCatalog,
      known: AgyKnownServer[] = [],
      stored: AgyKnownServer[] = [],
      storedId: string | null = null
    this.runner = new AgyRunner(
      {
        cwd,
        geminiDir: deps.geminiDir,
        resumeId: opts.resumeSessionId,
        model: () => opts.model,
        effort: () => opts.effort,
        mode: () => opts.permissionMode,
        gateLive: (actual) => ({
          ...actual,
          nonUserInput: this.nonUserInput,
          mcpServers: [...known, ...stored],
          sessionToolsGate: (name, args) =>
            hosted.sessionTools && sessionToolsAvailable()
              ? sessionToolsGate(
                  {
                    routingId: this.routingId,
                    cwd: this.cwd,
                    engine: this.engineId,
                    permissionMode: actual.mode
                  },
                  name,
                  args,
                  {}
                )
              : { behavior: 'deny', message: 'Session tools are unavailable.' }
        }),
        rules: () => this.currentRules(),
        sessionAllows: this.sessionAllows,
        cardsOpen: () => this.pendingApprovals.size > 0,
        hostedProfile: 'session',
        hostedDeps: hosted,
        prepareStart: (geminiDir) => {
          if (crossEngineDispatchAvailable(this.engineId)) {
            hosted.dispatch = (req, ctx) => crossEngineDispatcher.dispatch(req, ctx)
          } else delete hosted.dispatch
          hosted.sessionTools = sessionToolsAvailable() ? runSessionTool : undefined
          this.processDir = geminiDir
          const globals = readAgyGlobalMcpNames(geminiDir)
          catalog = collectClaudeMcpForAgy(this.cwd, { globalNames: globals })
          known = [
            ...globals.map((name) => ({ name, origin: 'agy' as const })),
            ...[...catalog.names, ...catalog.globalCollisions].map((name) => ({
              name,
              origin: 'claudeui' as const
            }))
          ]
          // The gate is installed before session/resume. Never give it a window
          // with an old conversation's persisted servers missing from the known list.
          storedId = this.runner.sessionId
          const prior = storedId ? getAgyConversationMeta(storedId) : undefined
          stored = (prior?.mcpNames ?? []).map((name) => ({ name, origin: 'stored' }))
          this.catalog = resolveClaudeSkillCatalog(this.cwd)
          this.nativeCommands = []
          const skipped = catalog.skipped.map((s) => `${s.name}: ${s.reason}`).join('; ')
          if (skipped && skipped !== skipWarning)
            this.send('session:warning', `Antigravity skipped MCP servers: ${skipped}`)
          skipWarning = skipped
        },
        onConversationOpened: (id) => {
          const meta = getAgyConversationMeta(id)
          const names = new Set([
            ...(storedId === id ? stored.map((s) => s.name) : []),
            ...(meta?.mcpNames ?? [])
          ])
          stored = Array.from(names, (name) => ({ name, origin: 'stored' }))
          this.totals = { ...(meta?.totals ?? AGY_ZERO_TOTALS) }
          unionAgyMcpNames(id, catalog.names)
        },
        mcp: () => catalog.servers,
        systemPromptAppend: () =>
          [agySessionToolsGuidance(hosted), agySkillListing(this.catalog, this.nativeCommands)]
            .filter(Boolean)
            .join('\n\n'),
        onConversationSeen: (id, payload) => {
          if (id === this.runner.sessionId && typeof payload.modelName === 'string')
            this.hookModelName = payload.modelName
          this.tracker?.onConversationSeen(id, payload)
        },
        onRecord: (event, payload) => this.tracker?.onRecord(event, payload),
        onOutputs: (outputs) => this.dispatchOutputs(outputs),
        onPermissionRequest: (request, ctx, info) => this.askPermission(request, ctx, info),
        onPromptAnswer: (usage) => this.addUsage(usage),
        onWithdrawApprovals: () => this.withdrawAllApprovals(),
        onTrip: (reason) => this.send('session:error', agyTripMessage(reason)),
        onClose: (info) => {
          if (!info.disposed)
            this.send(
              'session:error',
              `Antigravity stopped: ${new AcpConnectionClosedError(info).message}`
            )
        },
        onDisconnect: () => this.markDisconnected(),
        onAuthRequired: (message) => this.reportAuthRequired(message),
        onError: (message) => this.send('session:error', message),
        onPromptError: (message) => {
          if (!this.suppressedAfterUserStop(LOG, message)) this.send('session:error', message)
        },
        onWarning: (message) => this.send('session:warning', message),
        onMode: (mode) => this.send('session:permission-mode', mode),
        onConfig: (patch) => this.send('session:config-changed', patch),
        onEffort: (level) => recordEffortFn(this.routingId, level),
        onConversationChanged: (id) => noteAgyConversationChanged(id),
        onReady: () => {
          this.disconnected = false
          if (this.runner.processing) this.startTracker()
          this.sendCommands()
          this.sendStatus()
          this.sendStatusLine()
        },
        onStateChanged: () => this.sendStatus(),
        onIntermediateAnswer: () => this.sendStatusLine(),
        onTurnStart: () => {
          this.disconnected = false
          this.hookModelName = null
          if (this.runner.live) this.startTracker()
          this.turnStartMs = Date.now()
          this.endUserStop()
        },
        onTurnEnd: (reason) => this.endTurn(reason)
      },
      deps
    )
    this.seedDispatchedCosts()
  }

  private startTracker(): void {
    const id = this.runner.sessionId
    if (!id || this.runner.stopping || this.tracker) return
    const dirs = agyDataDirs(this.processDir)
    this.tracker = new AgySubagentTracker({
      rootConversationId: id,
      readInvokeId: (child) => readAgyChildInvokeId(dirs, id, child),
      emit: (c, d) => this.send(c, d),
      log: (msg) => logger.debug(LOG, msg)
    })
  }

  private stopTracker(): void {
    this.tracker?.stop()
    this.tracker = null
    this.invokes.clear()
  }

  protected override onDispatchedCostsChanged(): void {
    this.sendStatusLine()
  }

  // ---------------------------------------------------------------------------
  // Identity and status
  // ---------------------------------------------------------------------------

  /**
   * `full` (agy's own auto mode, ADR-125) only once agy has said it offers it, and only while the
   * permission gate runs: without the gate nothing would hold the user's rules in auto mode. The
   * effort levels are the running model's from the catalog (`model-discovery.ts`), else the
   * engine-wide set.
   */
  get capabilities(): ResolvedCapabilities {
    const levels = agyEffortLevels(
      agyModelId(this.runner.lastReportedModel ?? this.runner.currentModel)
    )
    const caps = resolveAntigravityCapabilities(levels ?? undefined)
    return {
      ...caps,
      ...(this.runner.autoAvailable
        ? { autonomyModes: [...caps.autonomyModes, 'full' as const] }
        : {}),
      voice: caps.voice && voicePackPlatformKey() !== null,
      crossEngineDispatch: caps.crossEngineDispatch && crossEngineDispatchAvailable('antigravity')
    }
  }

  get willQueue(): boolean {
    return this.runner.processing
  }

  get status(): SessionStatus {
    const { billingType, accountLabel } = agyUsageAccount()
    return {
      state: this.disconnected ? 'disconnected' : this.runner.processing ? 'running' : 'idle',
      sessionId: this.runner.sessionId,
      model: engineMeta('antigravity').decodeModelValue(this.runner.currentModel),
      cwd: this.cwd,
      // agy reports no prices; a subscription's usage is not billed per token.
      totalCostUsd: null,
      account: {
        engineId: this.engineId,
        vendorId: 'google',
        billingType,
        authState: this.runner.live ? 'authenticated' : 'unknown',
        label: accountLabel ?? undefined
      },
      ...this.baseStatusFields()
    }
  }

  getSessionId(): string | null {
    return this.runner.sessionId
  }

  getAutonomyMode(): string {
    return this.runner.currentMode
  }

  isEngineLive(): boolean {
    return this.runner.live
  }

  /** What agy said about itself at `initialize` (the sign-in slice reads them). */
  get agentInfo() {
    return this.runner.agentInfo
  }

  private currentRules(): MergedClaudeRules {
    if (!this.cachedRules) this.cachedRules = mergedClaudeRulesFor(this.cwd)
    return this.cachedRules
  }

  /** ADR-045: no engine behind the session; nothing queued can be served (ADR-053). */
  private markDisconnected(): void {
    this.stopTracker()
    this.turnStartMs = 0
    this.endUserStop()
    this.disconnected = true
    this.recallQueuedOnEngineLoss()
    this.sendStatus()
  }

  protected readonly liveConfig = {
    model: (value: string) => this.runner.setModel(value),
    permissionMode: (value: string) => this.runner.setMode(value),
    effort: (value: string) => this.runner.setEffort(value),
    thinkingMode: null,
    reasoningVariant: null
  }

  async run(prompt: string | null, attachments?: AttachmentUpload[]): Promise<void> {
    if (this.runner.isDisposed) return
    if (this.runner.tripReason !== null) {
      this.send('session:error', agyTripMessage(this.runner.tripReason))
      return
    }
    this.clearInactivityTimer()

    // Warm-up only: spawn and handshake ahead of the first prompt; a failure surfaces then.
    if (prompt === null) {
      this.runner.start().catch((err: unknown) => {
        if (!(err instanceof StartSuperseded)) {
          logger.warn(LOG, `eager start failed: ${errorMessage(err)}`)
        }
      })
      this.resetInactivityTimer()
      return
    }

    return this.sendUser(prompt, attachments)
  }

  protected override forwardQueuedItem(item: QueuedItem): Promise<void> {
    return this.sendUser(item.text, this.queuedUploads(item), item)
  }

  private async sendUser(
    prompt: string,
    attachments: AttachmentUpload[] | undefined,
    queued?: QueuedItem
  ): Promise<void> {
    const user = queued
      ? queued.origin !== 'host-instruction' && !this.queue.isBrief(queued)
      : !this.originLedger.hostInstructionTurn && !this.originLedger.agentCreated
    let sent!: () => void
    const submitted = new Promise<void>((r) => {
      sent = r
    })
    const row: ChatMessage = {
      id: uuid(),
      role: 'user',
      content: this.userMessageContent(prompt, attachments),
      timestamp: Date.now()
    }
    let blocks: AcpContentBlock[] | undefined
    let epoch = 0
    const accepted = this.runner.prompt(
      () => (blocks ??= this.promptBlocks(prompt, attachments)),
      sent,
      {
        nonWake: false,
        active: () => !queued || queued.state === 'queued',
        // Never relax a delivery's gate on
        // the write of a steer that a question could still refuse. The user starts
        // a fresh turn at this one boundary instead, clearing the flag on that send.
        holdSteer: () => user && this.nonUserInput,
        onHeld: () => {
          if (queued) this.queue.unmarkForwarded(queued)
        },
        // An unrecognized refusal still surfaces as a prompt error. Leave the
        // item queued: BaseSession makes it recallable and retries at a boundary.
        onAttempt: () => {
          if (queued) this.queue.markForwarded(queued)
          epoch = this.deliveryEpoch
          this.nonUserInput = !user
        },
        onAccepted: () => {
          this.remember(row)
          if (queued && this.queue.consumeById(queued.itemId)) {
            // The user spoke at acceptance, but a later delivery's write is still agent text.
            if (epoch !== this.deliveryEpoch) this.originLedger.nonUserDelivered()
            this.queue.emit()
          }
        }
      }
    )
    if (queued) await accepted
    else await Promise.race([submitted, accepted])
  }

  async deliverNonUser(item: NonUserItem): Promise<NonUserOutcome> {
    const busy = this.runner.processing
    if (
      !this.runner.live ||
      this.pendingNonUser.size >= HELD_INBOX_CAP ||
      this.runner.stopping ||
      (!busy && !item.wake && item.origin !== 'session-message')
    )
      return 'unavailable'
    this.clearInactivityTimer()
    const from = wrapperSender(item)
    // Do not hold the sender's hosted session_message or the inbox delivery chain
    // open while waiting for a card or a steer acknowledgement. Own it until taken.
    let tried = false
    const id = uuid()
    this.pendingNonUser.set(id, item)
    const accepted = this.runner.prompt(
      [{ type: 'text', text: buildSessionMessageWrapper(from, item.text) }],
      undefined,
      {
        nonWake: busy,
        onAttempt: () => {
          tried = true
          this.deliveryEpoch++
          this.nonUserInput = true
        },
        onHeld: () => {
          tried = false
        }, // Expected backpressure, not a delivery failure.
        onAccepted: () => {
          this.pendingNonUser.delete(id)
          this.originLedger.nonUserDelivered()
          const note = sessionMessageNote({
            id,
            fromTitle: from.title,
            fromKey: from.key,
            text: item.text,
            timestamp: Date.now()
          })
          this.remember(note)
          this.send('session:message', note)
        }
      }
    )
    void accepted.then((ok) => {
      if (!ok)
        this.reholdNonUser(
          id,
          'Antigravity did not take the message',
          this.runner.isDisposed || !tried
        )
    })
    return busy ? 'queued' : 'started'
  }

  async discoverSkills(cwd: string): Promise<SkillInfo[]> {
    return agySkillInfos(
      resolveClaudeSkillCatalog(cwd),
      cwd === this.cwd ? this.nativeCommands : []
    )
  }

  private sendCommands(): void {
    const commands = agySkillCommands(this.catalog, this.nativeCommands)
    const key = JSON.stringify(commands)
    if (key !== this.commandsKey && (commands.length || this.commandsKey))
      this.send('session:slash-commands', commands)
    this.commandsKey = key
  }

  /** Text, then the images agy takes; any other attachment is named, not sent. */
  private promptBlocks(prompt: string, attachments?: AttachmentUpload[]): AcpContentBlock[] {
    const blocks: AcpContentBlock[] = []
    if (prompt) {
      let text = prompt
      try {
        text = expandAgyTypedSkill(prompt, this.catalog, this.nativeCommands, {
          cwd: this.cwd,
          sessionId: this.runner.sessionId ?? undefined
        })
      } catch (err) {
        logger.warn(LOG, `Could not expand skill, sending as typed: ${errorMessage(err)}`)
      }
      blocks.push({ type: 'text', text })
    }
    const notSent: string[] = []
    for (const attachment of attachments ?? []) {
      if (attachment.mediaType.startsWith('image/')) {
        blocks.push({ type: 'image', data: attachment.base64Data, mimeType: attachment.mediaType })
      } else {
        notSent.push(attachment.fileName || attachment.mediaType)
      }
    }
    if (notSent.length > 0) {
      const names = notSent.map((name) => `"${name}"`).join(', ')
      blocks.push({
        type: 'text',
        text: `[The user attached ${names}; Antigravity sessions take image attachments only, so it was not sent.]`
      })
      this.send('session:warning', `Antigravity takes image attachments only: ${names} not sent.`)
    }
    if (blocks.length === 0) blocks.push({ type: 'text', text: '' })
    return blocks
  }

  private endTurn(stopReason: AcpStopReason | null): void {
    this.tracker?.endTurn()
    this.tracker = null
    this.invokes.clear()
    const durationMs = this.turnStartMs > 0 ? Math.max(0, Date.now() - this.turnStartMs) : 0
    this.turnStartMs = 0
    this.accTotalDurationMs += durationMs
    const notice = stopReason ? STOP_NOTICES[stopReason] : undefined
    if (notice) this.send('session:warning', notice)
    this.sendStatusLine()
    // A cancelled turn is the user's stop (ADR-090): an ordinary end, never an error.
    this.send('session:result', {
      totalCostUsd: null,
      durationMs,
      result: '',
      sessionId: this.runner.sessionId
    })
    this.sendStatus()
    this.resetInactivityTimer()
    this.endUserStop()
    if (this.runner.sessionId) noteAgyConversationChanged(this.runner.sessionId)
    // ADR-053: a turn's end is a boundary; what is still held starts the next turn.
    void this.flushQueuedItems()
  }

  async interrupt(): Promise<void> {
    this.stopTracker()
    if (this.runner.processing) this.beginUserStop()
    return this.runner.interrupt()
  }

  cancel(): void {
    this.clearInactivityTimer()
    this.runner.cancel()
  }

  dispose(): void {
    this.clearInactivityTimer()
    this.runner.dispose()
  }

  // ---------------------------------------------------------------------------
  // Approvals (the card path; who decides is ADR-126's hook)
  // ---------------------------------------------------------------------------

  private askPermission(
    request: AcpRequestPermissionRequest,
    ctx: AcpIncomingRequestContext,
    info: AgyCardInfo
  ): Promise<AcpRequestPermissionOutcome> {
    const toolCall = request?.toolCall ?? { toolCallId: '' }
    const toolCallId = typeof toolCall?.toolCallId === 'string' ? toolCall.toolCallId : ''
    const options = Array.isArray(request?.options) ? request.options : []
    const input = toolCall.rawInput ?? toolCall.args
    const requestId = uuid()
    // An edit's ask carries its diff: the card shows it before the call runs.
    const fileDiffs = toolFileDiffs(toolCall)
    const approval: PendingApproval = {
      requestId,
      ours: info.ours,
      ...(toolCallId.includes(':')
        ? {
            agent: this.tracker?.agentFor(toolCallId.split(':')[0]) ?? {
              agentId: toolCallId.split(':')[0],
              label: 'Subagent',
              subagentType: 'subagent'
            }
          }
        : {}),
      ...(toolCallId ? { toolUseId: toolCallId } : {}),
      toolName: toolCall.name || toolCall.title || 'tool',
      input:
        typeof input === 'object' && input !== null && !Array.isArray(input)
          ? (input as Record<string, unknown>)
          : {},
      ...(fileDiffs ? { fileDiffs } : {}),
      ...(info.decisionReason ? { decisionReason: info.decisionReason } : {}),
      ...(info.suggestions ? { suggestions: info.suggestions } : {})
    }
    return new Promise((resolve) => {
      this.pendingApprovals.set(requestId, {
        ours: info.ours,
        toolCallId,
        options,
        answer: resolve,
        facts: info.facts,
        ...(info.sessionAllowKey ? { sessionAllowKey: info.sessionAllowKey } : {})
      })
      // agy withdrew the request, or the connection closed.
      ctx.signal.addEventListener('abort', () => this.withdrawApproval(requestId), { once: true })
      this.send('session:approval-request', approval)
    })
  }

  resolveApproval(
    requestId: string,
    decision: ApprovalDecision,
    _answers?: Record<string, string>,
    updatedPermissions?: PermissionSuggestion[]
  ): void {
    const pending = this.pendingApprovals.get(requestId)
    if (!pending) {
      logger.warn(LOG, `resolveApproval(${requestId}): no such pending approval`)
      return
    }
    this.pendingApprovals.delete(requestId)
    if (decision === 'deny') {
      this.runner.sessionGate?.records.revoke(pending.toolCallId)
      pending.answer(rejectOutcome(pending.options))
      return
    }
    const gate = this.runner.sessionGate
    if (!gate) {
      logger.warn(LOG, `approval for ${pending.toolCallId} refused: the permission gate stopped`)
      this.send(
        'session:warning',
        "ClaudeUI's permission gate stopped while the approval card was open, so ClaudeUI refused the call."
      )
      pending.answer(rejectOutcome(pending.options))
      return
    }
    // R15: a path that changed while the card was open is not the path that was approved.
    if (!gate.factsHold(pending.facts)) {
      gate.records.revoke(pending.toolCallId)
      logger.warn(LOG, `approval for ${pending.toolCallId} refused: its paths changed`)
      this.send(
        'session:warning',
        'A path changed while the approval card was open, so ClaudeUI refused the call.'
      )
      pending.answer(rejectOutcome(pending.options))
      return
    }
    // agy offers only allow-once and reject-once: a session allow and a saved rule are ClaudeUI's,
    // read by the gate on the next call (and by the gate of a later process).
    const option = pending.options.find((candidate) => candidate.kind === 'allow_once')
    if (!option) {
      gate.records.revoke(pending.toolCallId)
      logger.warn(LOG, `agy offered no allow_once option for ${pending.toolCallId}: cancelled`)
      pending.answer({ outcome: 'cancelled' })
      return
    }
    if (pending.ours && !gate.approveHosted(pending.toolCallId)) {
      pending.answer(rejectOutcome(pending.options))
      return
    }
    if (!pending.ours) gate.records.revoke(pending.toolCallId)
    if (decision === 'allowForSession' && pending.sessionAllowKey)
      this.sessionAllows.add(pending.sessionAllowKey)
    if (updatedPermissions?.length && persistAllowSuggestions(updatedPermissions, this.cwd, LOG))
      this.cachedRules = null
    pending.answer({ outcome: 'selected', optionId: option.optionId })
  }

  /** The user's permission files changed: the gate reads them again on its next call. */
  async notifySettingsChanged(): Promise<void> {
    this.cachedRules = null
  }

  /** Answer one card `cancelled` and take it off every client (ADR-038). */
  private withdrawApproval(requestId: string): void {
    const pending = this.pendingApprovals.get(requestId)
    if (!pending) return
    this.pendingApprovals.delete(requestId)
    this.runner.sessionGate?.records.revoke(pending.toolCallId)
    pending.answer({ outcome: 'cancelled' })
    if (!this.runner.isDisposed) this.send('session:approval-dismiss', { requestId })
  }

  private withdrawAllApprovals(): void {
    for (const requestId of [...this.pendingApprovals.keys()]) this.withdrawApproval(requestId)
  }

  private withdrawApprovalsFor(toolCallId: string): void {
    for (const [requestId, pending] of [...this.pendingApprovals]) {
      if (pending.toolCallId === toolCallId) this.withdrawApproval(requestId)
    }
  }

  // ---------------------------------------------------------------------------
  // Session updates
  // ---------------------------------------------------------------------------

  private dispatchOutputs(outputs: AcpMapperOutput[]): void {
    for (const output of outputs) this.dispatchOutput(output)
  }

  private dispatchOutput(output: AcpMapperOutput): void {
    switch (output.kind) {
      case 'item_open':
        this.remember(output.message)
        this.send('session:item-open', {
          target: output.target,
          message: output.message,
          ...(output.startedAt === undefined ? {} : { startedAt: output.startedAt })
        })
        break
      case 'item_delta':
        this.remember(output.message)
        this.send('session:item-delta', { target: output.target, chunk: output.chunk })
        break
      case 'item_seal':
        this.remember(output.message)
        this.send('session:item-seal', { message: output.message, target: output.target })
        break
      case 'message': {
        for (const block of output.message.content) {
          if (block.type !== 'tool_use') continue
          if (block.toolUseId.includes(':')) {
            this.tracker?.routeChild(block.toolUseId.split(':')[0], (toolUseId) =>
              this.send('session:subagent-message', { toolUseId, message: output.message })
            )
            return
          }
          if (block.toolName === 'invoke_subagent' && this.tracker)
            this.invokes.set(block.toolUseId, block.toolInput ?? {})
        }
        this.remember(output.message)
        this.send('session:message', output.message)
        break
      }
      case 'tool_result': {
        if (output.toolUseId.includes(':')) {
          this.withdrawApprovalsFor(output.toolUseId)
          this.tracker?.routeChild(output.toolUseId.split(':')[0], (toolUseId) =>
            this.send('session:subagent-tool-result', {
              toolUseId,
              toolResultToolUseId: output.toolUseId,
              result: output.result,
              isError: output.isError,
              ...(output.fileDiffs ? { fileDiffs: output.fileDiffs } : {}),
              ...(output.images ? { images: output.images } : {})
            })
          )
          break
        }
        const invoke = this.invokes.get(output.toolUseId)
        if (invoke && !output.isError) this.tracker?.spawn(output.toolUseId, invoke)
        this.invokes.delete(output.toolUseId)
        this.send('session:tool-result', {
          toolUseId: output.toolUseId,
          result: output.result,
          isError: output.isError,
          ...(output.fileDiffs ? { fileDiffs: output.fileDiffs } : {}),
          ...(output.images ? { images: output.images } : {})
        })
        // The call is over: its card (if still open) answers nothing now.
        this.withdrawApprovalsFor(output.toolUseId)
        // ADR-053 sub-turn boundary: one of the agent's OWN calls ended (a child's id is
        // `<conversation>:call_n`), so a held item may join the running turn.
        // Not while a stop is pending: agy fails the running call on a cancel, and that is no
        // place to start the next prompt (the turn's end forwards it as the next turn).
        if (this.runner.processing && !this.runner.stopping) {
          void this.flushQueuedItems()
        }
        break
      }
      case 'context':
        this.contextUsed = output.used
        this.contextSize = output.size
        this.sendStatusLine()
        break
      case 'commands': {
        this.nativeCommands = output.commands
        this.sendCommands()
        break
      }
      case 'config':
      case 'mode':
        // Already reflected in the runner's live configuration.
        break
      case 'title':
        // No engine-neutral live title path yet; the session list reads agy's titles.
        logger.debug(LOG, 'session title reported')
        break
      case 'ignore':
        if (logger.isEnabled(LOG, 'debug')) logger.debug(LOG, `update ignored: ${output.reason}`)
        break
    }
  }

  private remember(message: ChatMessage): void {
    const index = this.messageHistory.findIndex((candidate) => candidate.id === message.id)
    if (index >= 0) this.messageHistory[index] = message
    else this.messageHistory.push(message)
  }

  /** A credential agy needs: one event (before the status leaves `running`) and a transcript row. */
  private reportAuthRequired(message: string): void {
    // The account state every agy reader shares (S6 Part D); spawns nothing.
    noteAgySignedOut(message)
    this.send('session:auth-required', { providerId: AGY_AUTH_PROVIDER_ID, message })
    const row = authErrorTranscriptMessage(uuid(), message, AGY_AUTH_PROVIDER_ID)
    this.remember(row)
    this.send('session:message', row)
  }

  // ---------------------------------------------------------------------------
  // Usage and the status line
  // ---------------------------------------------------------------------------

  /** One prompt's token usage (agy answers each prompt with its own share of the turn). */
  private addUsage(usage: AcpUsage | null | undefined): void {
    const id = this.runner.sessionId
    if (!usage || !id) return
    const delta = agyPromptTokens(usage)
    for (const key of Object.keys(delta) as (keyof typeof delta)[]) this.totals[key] += delta[key]
    try {
      incrementAgyTokenTotals(id, delta)
    } catch (err) {
      logger.warn(LOG, `Could not record agy totals: ${errorMessage(err)}`)
    }
    // A hook payload is forgeable. Prefer ACP; without a reported model a hook
    // may supply a known catalog id, never invent a model or vendor for the ledger.
    const reported = this.runner.lastReportedModel
    const hookId = this.hookModelName
    const hook =
      !reported &&
      hookId &&
      peekAgyModels()?.some((g) => g.models.some((m) => m.value === agyModelValue(hookId)))
        ? hookId
        : null
    const row = agyUsageEvent(usage, {
      conversationId: id,
      hookModelName: hook,
      reportedModel: reported ?? this.runner.currentModel
    })
    if (row) recordUsageEvent(row)
  }

  /** The session's tokens so far; thought tokens are part of agy's output count. */
  get tokenTotals(): {
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
    thought: number
  } {
    return { ...this.totals }
  }

  /** The live line; a cold load builds its own through the same `agyStatusLine`. */
  private buildStatusLine(): StatusLineData {
    const size = this.contextSize > 0 ? this.contextSize : this.capabilities.contextWindow
    return agyStatusLine({ used: this.contextUsed, size }, this.tokenTotals, {
      totalDurationMs: this.accTotalDurationMs,
      turnStartedAtMs: this.runner.processing && this.turnStartMs > 0 ? this.turnStartMs : null,
      modelCosts: this.dispatchedCostEntries()
    })
  }

  private sendStatus(): void {
    this.send('session:status', this.status)
  }

  private sendStatusLine(): void {
    this.send('session:status-line', this.buildStatusLine())
  }
}
