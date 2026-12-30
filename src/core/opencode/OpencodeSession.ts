/**
 * One ClaudeUI chat on opencode 2.x (ADR-097 S5).
 *
 * Lifecycle. A lease from the S2 manager (a turn-running `acquire`, so the
 * `claudeui-xeng` permission guard is probed and a missing plugin surfaces as
 * `OpencodePermissionGuardError`), an `OpencodeClient` scoped to the chat's
 * directory, ONE `OpencodeEventMapper` for the chat's opencode session and the
 * S3 event feed. A new session is created with its ruleset, agent and model
 * in the body (`location` = the chat's cwd); a resumed one is read once
 * (cold history → the transcript the judge reads, the status-line seed, and
 * `mapper.seed`) and caught up with `reconcileAfterReconnect` on its first
 * `connected`, exactly as after any feed gap. Every mapper output is
 * dispatched to the engine-neutral channels in {@link dispatch}.
 *
 * Prompts and the queue (ADR-097 §9). Every prompt ClaudeUI posts carries a
 * ClaudeUI-chosen inbox id (`msg_claudeui_…`). A prompt typed while a turn
 * runs is still ADR-053's queue item (the queue card, take-back on ArrowUp),
 * but the engine holds it: the item is posted to opencode's inbox at once
 * with `delivery: 'steer'` — ADR-053 §1's timing, the next step boundary of
 * the running turn — and stays cancellable until opencode delivers it.
 * Delivered → the item is consumed; cancelled → recalled; take-back →
 * `DELETE …/inbox/:id`, then the stored row decides who won the race.
 * `setQueuedItemDelivery` switches an item between steer and queue (`PATCH`).
 * The host-held forward of 1.x is gone for opencode.
 *
 * Permissions (ADR-097 §3, S6). The session ruleset is
 * `buildSessionRuleset` (created with it, PATCHed when it changes; PATCH
 * replaces), the plan agent is `switchAgent`. Every `permission.asked` goes
 * through the host pre-check, the session-allow set, the auto-mode judge or
 * the card, as in 1.x; the reply goes to the ASKING session (a subagent child
 * answers its own asks). Every reject and every form cancel carries a
 * message (a messageless one ends the turn and keeps its execution claim).
 * Subagent children get `childSessionRuleset(parent, agent)` PATCHed on
 * `session.created`, again on every parent re-apply and on an agent switch;
 * `evaluateChildCall` refuses a child ask its own agent denies (the window
 * before that PATCH lands).
 *
 * Synthetic inbox items (`synthetic`: plan-mode reminders, background
 * completion notices, "continue" nudges, and since opencode 2.3.0 a child's
 * `<subagent … state="…">` report after each of its idle rounds) are neither
 * rendered live nor cold: the cold converter skips the stored `synthetic` rows,
 * and live they only reach the queue bookkeeping, which ignores every non-user
 * item. A report's news is the run's own task notification (the child's end);
 * the turn it wakes renders as an ordinary turn.
 */
import type { HostWindowHandle } from '../host'
import { v4 as uuid } from 'uuid'
import { existsSync, realpathSync } from 'node:fs'
import * as path from 'node:path'
import { randomBytes } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { opencodeServerManager, OpencodePermissionGuardError } from './OpencodeServerManager'
import type { ServerConnection } from './OpencodeServerManager'
import { isOpencodeApiError, OpencodeClient, type PermissionReply } from './OpencodeClient'
import { parseOpencodeGoal, toGoalState } from './opencode-goal'
import type { GoalState } from '../../shared/goal'
import { isCatalogEvent, type CatalogEvent, type OpencodeEvent } from './protocol-v2/events'
import type { Agent_Info, Form_Answer, Model_Ref, Session_Info } from './protocol-v2/openapi'
import {
  OpencodeEventMapper,
  type OpencodeApprovalRoute,
  type OpencodeMapperOutput,
  type OpencodeStepUsage,
  type OpencodeStopReason
} from './event-mapper'
import type { OpencodeFormField, OpencodeToolResult } from './content'
import { reconcileAfterReconnect } from './reconnect'
import { convertOpencodeHistory, readOpencodeHistory } from './history'
import { ShellOutputPoller } from './shell-output-poller'
import type { BackgroundShell } from './background-shells'
import { BaseSession } from '../providers/BaseSession'
import type {
  EngineSpawnOptions,
  NonUserItem,
  NonUserOutcome,
  WorktreeToolResult
} from '../providers/ISession'
import { buildSessionMessageWrapper, wrapperSender } from '../../shared/session-message-wrapper'
import { sessionMessageNote } from '../services/agent-note'
import type { ResolvedCapabilities } from '../../shared/model-capabilities'
import type { AccountIdentity } from '../../shared/account-key'
import { resolveOpencodeCapabilities } from '../../shared/model-capabilities'
import { voicePackPlatformKey } from '../../shared/voice-pack'
import type {
  AttachmentUpload,
  ChatMessage,
  SessionStatus,
  ApprovalDecision,
  PermissionSuggestion,
  PendingApproval,
  PermissionDenialBlock,
  AccountRef,
  MeteringSnapshot,
  AskUserQuestion,
  StatusLineData,
  SkillInfo,
  ModelCostEntry,
  QueuedItem,
  ToolReviewBlock,
  WorktreeInfo
} from '../../shared/types'
import { opencodeModel } from '../../shared/types'
import {
  getOpencodeModelContextWindow,
  getOpencodeModelCapabilities,
  discoverOpencodeModels,
  peekOpencodeModels,
  parseModelString
} from './model-discovery'
import { equivalentCostUsd } from '../../shared/pricing'
import { totalCosts, type TotalCosts } from '../../shared/cost-rule'
import { opencodeCostInputs, resolveOpencodeCosts, type OpencodeCostInputs } from './message-cost'
import { opencodeHistorySeed, type OpencodeHistoryTokens } from './history-status-line'
import { mediaOffered } from '../services/media-availability'
import { logger } from '../services/logger'
import { applySessionMoved, vetDetectedWorktree } from '../services/worktree-detect'
import { resolveRepoRoot, samePath } from '../services/worktree-root'
import {
  createWorktree,
  getManagedWorktreesRoot,
  managedWorktreeRepo,
  validateWorktreeName
} from '../services/worktree'
import { generateWorktreeName } from '../../shared/worktree-start'
import { isCreatedWorktree } from '../../shared/linked-worktree'
import { emitEvent, syncSubscriberCount } from '../services/sync-host'
import { authErrorTranscriptMessage } from '../services/api-error'
import { opencodeAuthHooks } from './opencode-auth-hooks'
import { providerAuthSource } from './vendor-auth-methods'
import type { ItemStreamTarget } from '../shared/sync/item-stream'
import { BashStreamGate } from './bash-stream-gate'
import { discoverOpencodeSkills } from './command-skill-discovery'
import { safeSkillCatalog } from './claude-skill-bridge'
import { claudeSkillSlashCommands, mergeSlashCommandLists } from '../services/claude-skill-info'
import { expandClaudeSkillInvocation, parseSkillInvocation } from '../services/claude-skill-invoke'
import { opencodeAuthProvider } from '../auth/OpencodeAuthProvider'
import { recordUsageEvent } from '../services/usage-recorder'
import { loadClaudePermissions } from '../services/claude-settings'
import {
  persistAllowSuggestions,
  sanitizeMcpName,
  suggestOpencodeAllowRule
} from './permission-compiler'
import type { OpencodePermissionRule } from './permission-compiler'
import {
  asHostPrecheckRules,
  buildSessionRuleset,
  CLAUDEUI_MCP_SERVER,
  compileClaudeRulesV2,
  THROWAWAY_RULESET,
  type V2Rule
} from './permission-v2'
import { defaultPowerShellAvailable, opencodeAllowRuleAction } from './allow-rule-action'
import { powershellCoverage } from '../automode/powershell-coverage'
import { ChildRulesetKeeper } from './child-rulesets'
import { resolveOpencodeOwnDirAllows } from './own-dirs'
import { locationWorktree, stopOpencodeSessions } from './session-support'
import { hostPrecheck, type HostPrecheckContext } from './host-precheck'
import {
  auditSessionToolDenial,
  sessionToolsGate,
  type SessionToolCaller
} from '../services/session-tools'
import { sessionToolBareName, type SessionToolName } from '../../shared/session-tools-description'
import { OpencodeSessionAllows } from './session-allows'
import { reviewRationale } from '../shared/tool-review'
import {
  type ClassifyResult,
  type EnvironmentInfo,
  type JudgeTransport
} from '../automode/classifier'
import { runJudgePipeline } from '../automode/judge-pipeline'
import type { JudgeContext } from '../automode/classifier'
import { handoffContext } from './judge-context'
import { armBlockHold, blockHoldMs } from '../automode/block-hold'
import { blockGrantKey } from '../automode/blocked-calls'
import { cleanAgentLabel } from '../automode/agent-label'
import { inTimeOrder } from '../automode/trajectory'
import { ChildJudgeStates } from './child-judge-state'
import { refreshChatgptAccounts } from '../automode/judge-accounts'
import { JudgeSetup } from '../automode/judge-setup'
import { buildClassifierEnvironment } from '../automode/environment'
import {
  allowRuleReviewBlock,
  AutoModeDenialTracker,
  autoModeReviewBlock,
  readOnlyReviewBlock
} from '../automode/denial-tracker'
import { captureShellActionMeta, opencodeShellFor } from '../automode/action-meta'
import type { AllowSkipAction } from '../automode/allow-rule-skip'
import { isShellToolName } from '../automode/shell-lexical'
import { recordToolOutcome, shellCommandOf, type ToolOutcome } from '../automode/ground-truth'
import { loadSessionConfig } from '../services/ui-config'
import type { ClaudePermissions, PermissionScope } from '../../shared/types'
import { blockUsageService } from '../services/block-usage'
import {
  authRequiredProviderId,
  opencodeAuthRequiredProviderId
} from '../shared-providers/chatgpt-route'
import {
  crossEngineDispatcher,
  crossEngineDispatchAvailable
} from '../services/cross-engine-dispatcher'
import { editClearsAgentControl } from './agent-control-gate'
import { collectClaudeMcpForOpencode } from './claude-mcp-bridge'
import { PLAN_MODE_DENY_REASON_NO_EXIT_TOOL, sessionToolUserRule } from '../pi/permission-engine'
import { OPENCODE_SIDE_QUESTION_TITLE } from '../../shared/dispatch-session'

/** `/goal <arg>` that starts no turn when it succeeds (the other forms kick off a synthetic one). */
const GOAL_NO_TURN_ARGS: ReadonlySet<string> = new Set(['pause', 'clear'])

const DEFAULT_MODEL = 'opencode/mimo-v2.5-free'

/**
 * The inbox delivery of a ClaudeUI queue item. ADR-053 §1 (Claude Code
 * parity): a message typed while a turn runs is live feedback, folded in at
 * the agent's next sub-turn boundary — opencode's `steer` (`queue` would hold
 * it until the turn ends, which ADR-053 rejected). `setQueuedItemDelivery`
 * moves a single item to `queue` and back.
 */
export const QUEUE_ITEM_DELIVERY = 'steer' as const

/** The prefix of every inbox id ClaudeUI chooses (2.x requires `msg_`). */
export const CLAUDEUI_INBOX_PREFIX = 'msg_claudeui_'

/** A fresh ClaudeUI inbox id (`^msg_`, unique; opencode orders by sequence, not id). */
function newInboxId(): string {
  return `${CLAUDEUI_INBOX_PREFIX}${uuid().replaceAll('-', '')}`
}

/** The reason a host-sent reject carries when nothing better is known (never empty). */
const DEFAULT_REJECT_MESSAGE = 'The user denied this tool call'

/** A form the user dismissed (every cancel carries a message, ADR-097 §3). */
const FORM_DISMISSED_MESSAGE = 'The user dismissed the question without answering'

// The child-PATCH test seam lives with the keeper; re-exported for the contract.
export { __holdChildPatchesForTests } from './child-rulesets'

/** Child sessions a resumed chat reads, at most (nested ones included). */
const MAX_ADOPTED_CHILD_READS = 50

/** Why a turn that opencode stopped on its own ended (ADR-090: a user stop shows nothing). */
const STOP_NOTICES: Partial<Record<OpencodeStopReason, string>> = {
  shutdown:
    'opencode stopped this turn while shutting down; it resumes the turn on its next start.',
  superseded: 'opencode stopped this turn: another execution of this session took over.',
  inactivity: 'opencode stopped this turn after a period of inactivity.',
  unknown: 'The opencode turn was stopped.'
}

/** One permission ask waiting for its answer, keyed by request id. */
interface PendingAsk {
  /** The call the ask is about (undefined when opencode named none). */
  toolUseId?: string
  approval: PendingApproval
  /** The location when the ask arrived: where an "always allow" it earns is persisted. */
  location: string
  /** Managed asks, session tools, user ask rules and held blocks are never swept. */
  sweepable: boolean
  /** Set while the card holds an auto-mode judge block (ADR-091 §3). */
  hold?: { reason: string; cancel: () => void }
}

/** One pending form (AskUserQuestion). */
interface PendingForm {
  questionCall?: NonNullable<OpencodeApprovalRoute['form']>['questionCall']
  sessionID: string
  formID: string
  fields: readonly OpencodeFormField[]
  questions: readonly AskUserQuestion[]
}

/** One metered request of this process (a step, a compaction's own request, overhead). */
interface LiveUsage {
  readonly inputs: OpencodeCostInputs
  readonly modelId: string
  readonly engineCostUsd: number
  readonly tokens: OpencodeHistoryTokens
}

function tokensOf(t: {
  input: number
  output: number
  reasoning: number
  cache: { read: number; write: number }
}): OpencodeHistoryTokens {
  // Reasoning is billed as output (the fold every opencode figure applies).
  return {
    input: t.input,
    output: t.output + t.reasoning,
    cacheWrite: t.cache.write,
    cacheRead: t.cache.read
  }
}

/**
 * The identity directory of a session constructed at `cwd`. A cold listing groups a
 * moved session by its location, so a resume may be handed the worktree it moved
 * into: when this session's recorded worktree entry is a detected one for exactly
 * that directory, its `originalCwd` is the identity (Claude keeps the first cwd).
 */
function identityCwd(routingId: string, cwd: string): string {
  try {
    const info = loadSessionConfig().worktreeInfoMap?.[routingId]
    if (info && !isCreatedWorktree(info) && info.originalCwd && samePath(info.worktreePath, cwd))
      return info.originalCwd
  } catch {
    // an unreadable record leaves the identity as given
  }
  return cwd
}

/**
 * The refusal for a session whose directory is gone and that has no recorded directory to
 * return to — Claude Code's answer too ("The current directory no longer exists"): never a
 * silent relocation, e.g. into the main checkout of a removed worktree.
 */
const goneDirectoryMessage = (dir: string): string =>
  `This session's directory ${dir} no longer exists (a removed worktree?). Start a new session from an existing directory.`

/** A tool-call id safe to quote in a host note (provider-stream data is not trusted). */
const SAFE_CALL_ID = /^[A-Za-z0-9_.:-]{1,128}$/

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/** The card's explanation when the call's input was not known yet (it could not be scoped). */
const UNSCOPED_SESSION_TOOL_REASON =
  "ClaudeUI could not see this call's arguments yet, so it cannot check which session it targets. Approve only if you expect it."

/** The session tool an opencode permission ask (`claudeui_session_*`) is for, or null. */
function sessionToolOfAsk(action: string): SessionToolName | null {
  return action.startsWith('claudeui_') ? sessionToolBareName(action) : null
}

export class OpencodeSession extends BaseSession {
  readonly engineId = 'opencode' as const

  private _capabilities: ResolvedCapabilities
  get capabilities(): ResolvedCapabilities {
    return this._capabilities
  }

  private conn: ServerConnection | null = null
  private client: OpencodeClient | null = null
  private openSessionId: string | null = null
  /** The chat's mapper; created with the opencode session, kept across feed gaps and reconnects. */
  private mapper: OpencodeEventMapper | null = null
  /** The next `connected` must re-read state (a resumed session, a restarted feed). */
  private needsCatchUp = false
  private feedAbort: AbortController | null = null
  /** Resolves at the feed's first `connected` (after its catch-up). */
  private feedReady: Promise<void> | null = null
  private isProcessing = false
  /** Drives the `'disconnected'` status (the renderer's only signal to clear `sdkActive`). */
  private disconnected = false
  private unsubscribeServerExit: (() => void) | null = null
  /** ClaudeUI changed opencode's config (S8): the agent list is re-read. */
  private unsubscribeConfigChanged: (() => void) | null = null
  /** The catalog refill this session started, while it runs. */
  private catalogRefresh: Promise<void> | null = null
  /** The last window the catalog reported for a model this session ran. */
  private knownContextWindow: { model: string; size: number } | null = null
  /** The context window the last status line carried (null before the first). */
  private shownContextWindow: number | null = null

  // ── Cost and context (history base + this process) ─────────────────────────
  private costBase: OpencodeCostInputs[] = []
  private modelCostBase = new Map<string, number>()
  private rawCostBaseUsd = 0
  private tokenBase: OpencodeHistoryTokens = { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 }
  /** Every request this process metered: own and child steps, compactions, overhead (S4's rule). */
  private liveUsage: LiveUsage[] = []
  private startTimeMs = 0
  private accTotalDurationMs = 0
  /** The last OWN step's prompt size (input + cache read) — the context meter. */
  private lastContextLength = 0

  private _model: string
  private permissionMode: string
  private reasoningVariant: string | null = null
  /** The `provider/model#variant` the opencode session was last set to. */
  private appliedModelKey: string | null = null
  /** The opencode session's current agent (create, `switchAgent`, `agent-selected`). */
  private currentAgent: string | null = null

  private pendingApprovals = new Map<string, PendingAsk>()
  private pendingForms = new Map<string, PendingForm>()
  private readonly judgeAnswers: Array<
    NonNullable<JudgeContext['answers']>[number] & { sessionID: string }
  > = []
  /** request/form id → the session that asked (replies go there). Until `approval-resolved`. */
  private routes = new Map<string, string>()
  private readonly sessionAllows = new OpencodeSessionAllows()

  /** Inbox ids of prompts THIS chat posted directly (their user rows are already shown). */
  private ownInboxIds = new Set<string>()
  /** inbox id → queue item id, for items posted to the inbox and not settled. */
  private inboxToItem = new Map<string, string>()
  private itemToInbox = new Map<string, string>()
  /** Queue items whose POST is in flight: a take-back waits for it (else its DELETE could land first). */
  private posting = new Map<string, Promise<void>>()
  /** Commands posted (`runCommand` takes no id): their expansion's user row is ours too. */
  private pendingCommandEchoes = 0
  /** The goal last sent as `session:goal`, and when its id was first seen (its `setAt`). */
  private goal: GoalState | null = null
  private goalSeen: { id: string; setAt: number } | null = null
  /** Posts go out one at a time, in call order (a queued item never overtakes its turn's prompt). */
  private postChain: Promise<void> = Promise.resolve()
  /** The inbox may hold ClaudeUI items nothing stands behind (after a teardown or a resume). */
  private needsPurge = false

  /** call id → tool input, from the tool_use blocks the mapper emitted (own and child). */
  private toolInputs = new Map<string, Record<string, unknown>>()
  /** Open item streams, so a teardown can seal them with what streamed so far. */
  private openItems = new Map<string, { target: ItemStreamTarget; message: ChatMessage }>()

  private bashStreamGate = new BashStreamGate((toolUseId, output) => {
    this.send('session:bash-output', {
      toolUseId,
      output,
      totalLines: output.split('\n').length,
      totalBytes: Buffer.byteLength(output, 'utf-8')
    })
  })
  /** 2.x pushes no shell output: own shell calls are followed by polling (S4). */
  private shellPoller = new ShellOutputPoller({
    onOutput: (toolUseId, output) => this.bashStreamGate.update(toolUseId, output)
  })
  /**
   * The output panel of a background shell (`watchBackground`, ADR-073 §7): followed from the
   * first watch until the shell ends. The last tail is kept, because a watch (re)opened on a quiet
   * shell gets nothing from the poll until it prints again (Claude re-sends its file's tail).
   */
  private backgroundOutput = new ShellOutputPoller({
    onOutput: (toolUseId, tail, end) => this.sendBackgroundOutput(toolUseId, tail, end, false),
    onEnd: (toolUseId, tail, end) => this.sendBackgroundOutput(toolUseId, tail, end, true),
    // It runs until the shell ends (the host has no per-client watch count), maybe for hours.
    intervalMs: 1_000
  })
  private readonly backgroundTails = new Map<
    string,
    { tail: string; totalSize: number; done: boolean }
  >()
  /** Watches that arrived before their shell's call settled as backgrounded. */
  private readonly pendingBackgroundWatches = new Set<string>()

  // ── Permissions ────────────────────────────────────────────────────────────
  /** The ruleset last applied to the opencode session (create or PATCH). */
  private applied: { sessionId: string; rules: V2Rule[]; key: string } | null = null
  /** The user's compiled rules (all tiers) of the last build — the pre-check's provenance set. */
  private lastUserRules: V2Rule[] | null = null
  /** Subagent children's rulesets (S6; shared with the dispatcher's targets). */
  private readonly childKeeper = new ChildRulesetKeeper({
    client: () => this.client,
    rootSessionId: () => this.openSessionId,
    rootRules: () => this.applied?.rules,
    rootLocation: () => this.location,
    loadAgents: () => this.loadAgents(),
    agentInfo: (id) => this.agentInfo(id),
    logSource: 'OpencodeSession'
  })
  /** A resumed chat lists its stored children on the next connect. */
  private adoptChildrenOnConnect = false
  /** Permission applies run one at a time (see applyPermissionMode). */
  private applyChain: Promise<void> = Promise.resolve()
  private knownMcpServers: string[] | null = null
  private mcpStatusWarned = false
  /** `GET /api/agent` (cached per connection; a failure is not cached). */
  private agentList: Agent_Info[] | null = null
  private agentsWarned = false
  /** opencode's own-directory `external_directory` allows (cached per connection). */
  private ownDirAllows: V2Rule[] | null = null
  /** The location's git worktree root (`GET /api/location` project directory); null = none/unknown. */
  private worktree: string | null | undefined = undefined
  /**
   * The directory opencode runs this session in (D1). `cwd` stays the identity
   * directory; the permission inputs read this. It changes only on `session.moved`
   * and on resume. Per ask, read it ONCE on arrival and use that snapshot —
   * never after an await.
   */
  private location: string
  /** Held leases by directory, all on the ONE server of `conn` (D2). */
  private leases = new Map<string, ServerConnection>()
  /** The re-root a `session.moved` started, while it runs: asks wait for it. */
  private reroot: Promise<void> | null = null
  /**
   * The target of a move this session is making (enter/exit tool) that `session.moved` has not
   * confirmed yet. While set, EVERY ruleset apply carries the transition rules for it (the user's
   * deny/ask rules compiled for that base), so a mode switch or a settings refresh in the window
   * does not drop them. Cleared on `session.moved`, on a failure, on a resume and on teardown.
   */
  private pendingMove: string | null = null
  /** A tool call has claimed the move before its target is known (parallel calls must not both move). */
  private moveClaimed = false

  private clearMove(): void {
    this.pendingMove = null
    this.moveClaimed = false
  }
  /** Resume has just read the server's location: the first catch-up need not read it again. */
  private locationReadAtResume = false

  // ── Auto mode (ADR-023) ────────────────────────────────────────────────────
  /** The judge setup: memoized configs, git facts, the stale-model and route banners, the fallback judge. */
  private readonly judge = new JudgeSetup({
    engine: 'opencode',
    logSource: 'OpencodeSession',
    // The spawn cwd (not `location`) on purpose: the git facts describe where the session started.
    cwd: this.cwd,
    model: () => this._model,
    sessionId: () => this.openSessionId,
    routingId: () => this.routingId,
    report: (message) => this.send('session:error', message),
    catalogValues: () => this.modelValues()
  })
  private autoDenials = new AutoModeDenialTracker()
  private toolOutcomes = new Map<string, ToolOutcome>()
  /** Per-subagent-child judge context (trajectory, outcomes, denial caps) by child session id. */
  private readonly childJudge = new ChildJudgeStates()

  private knownCommandNames = new Set<string>()
  /** Catalog names opencode's own skill of that id won (set by `publishCommands`). */
  private engineWonSkills = new Set<string>()
  /** The connection `establishSession` last published the menu on: once per connection, not per turn. */
  private publishedOn: ServerConnection | null = null
  /** A catalog-driven menu refresh (`onCatalogUpdated`) is running; `again`: another was asked meanwhile. */
  private menuRefresh: { again: boolean } | null = null
  private _cancelled = false
  private connectingPromise: Promise<void> | null = null
  private establishingPromise: Promise<void> | null = null
  private resuming: Promise<void> | null = null
  private replayInFlight: Promise<void> | null = null
  private replayedSessionId: string | null = null
  private resumeSessionId: string | undefined
  /** The last turn was held before sending for a ChatGPT sign-in (ADR-097 §5). */
  private authHeld = false
  /** Location-scoped credential decision for this turn, including its terminal events. */
  private turnAuth?: {
    providerID: string
    modelKey: string
    directory: string
    bypassVendor: boolean
  }

  /** Construction time: redirect mtimes at or after it are `modifiedSinceSessionStart`.
   *  A resumed session restarts the clock — deliberately conservative. */
  private readonly sessionStartMs = Date.now()

  constructor(
    routingId: string,
    win: HostWindowHandle | null,
    cwd: string,
    opts: EngineSpawnOptions = {}
  ) {
    super(routingId, win, identityCwd(routingId, cwd))
    this.location = cwd
    this._model = opts.model ?? DEFAULT_MODEL
    this.permissionMode = opts.permissionMode ?? 'default'
    this.reasoningVariant = opts.reasoningVariant ?? null
    this.resumeSessionId = opts.resumeSessionId || undefined
    this._capabilities = this.resolveCapsForModel()
    this.sendStatus()
    this.sendStatusLine()
    opencodeAuthProvider
      .warmCache()
      .then(() => {
        this.sendStatus()
        this.sendStatusLine()
      })
      .catch(() => {})
  }

  /**
   * Re-read the session model's catalog entry: re-send the status when its
   * capabilities changed, and the status line when they did or when the
   * catalog's window is not the one the line shows (a refill after a miss).
   */
  private adoptCatalogCaps(): void {
    if (this._cancelled) return
    const next = this.resolveCapsForModel()
    const capsChanged =
      next.vision !== this._capabilities.vision ||
      next.contextWindow !== this._capabilities.contextWindow
    if (capsChanged) {
      this._capabilities = next
      this.sendStatus()
    }
    const { providerID, modelID } = parseModelString(this._model)
    const catalogWindow = getOpencodeModelContextWindow(providerID, modelID)
    const windowChanged =
      this.shownContextWindow !== null &&
      catalogWindow > 0 &&
      catalogWindow !== this.shownContextWindow
    if (capsChanged || windowChanged) this.sendStatusLine()
  }

  /**
   * The session model's context window. Discovery's capability cache is
   * process-wide and every credential, config or harness change drops it
   * (`invalidateOpencodeModelCache`); until a discovery refills it, the window
   * last read for this same model stands in — a window is a fact of the model,
   * and a refill that disagrees re-sends the line (`adoptCatalogCaps`).
   */
  private contextWindowSize(): { size: number; cached: boolean } {
    const { providerID, modelID } = parseModelString(this._model)
    const size = getOpencodeModelContextWindow(providerID, modelID)
    if (size > 0) {
      this.knownContextWindow = { model: this._model, size }
      return { size, cached: true }
    }
    const known = this.knownContextWindow
    return { size: known?.model === this._model ? known.size : 0, cached: false }
  }

  /**
   * Refill discovery's catalog while this session is connected (one refill at
   * a time; discovery shares one probe across callers), then adopt what it
   * holds.
   */
  private refreshCatalog(): void {
    if (this._cancelled || !this.client || this.catalogRefresh) return
    this.catalogRefresh = discoverOpencodeModels()
      .catch(() => [])
      .then(() => {
        this.catalogRefresh = null
        this.adoptCatalogCaps()
      })
  }

  private resolveCapsForModel(): ResolvedCapabilities {
    const { providerID, modelID } = parseModelString(this._model)
    const base = resolveOpencodeCapabilities(getOpencodeModelCapabilities(providerID, modelID))
    return {
      ...base,
      crossEngineDispatch: base.crossEngineDispatch && crossEngineDispatchAvailable('opencode'),
      // ADR-101 §8: the static flag is true; the host must have a speech runtime.
      voice: base.voice && voicePackPlatformKey() !== null
    }
  }

  /** See {@link ISession.taintsOnRead}. */
  readonly taintsOnRead = true

  get willQueue(): boolean {
    return this.isProcessing
  }

  get status(): SessionStatus {
    const parsed = parseModelString(this._model)
    const account: AccountRef | null = opencodeAuthProvider.buildAccountRef(
      parsed.providerID,
      this.bypassVendor(parsed.providerID)
    )
    return {
      state: this.disconnected ? 'disconnected' : this.isProcessing ? 'running' : 'idle',
      sessionId: this.openSessionId,
      model: opencodeModel(parsed.providerID, parsed.modelID),
      cwd: this.cwd,
      totalCostUsd: this.totalCostUsd,
      account,
      ...this.baseStatusFields()
    }
  }

  getSessionId(): string | null {
    return this.openSessionId
  }

  /** Cross-engine dispatch reads the caller's autonomy (ADR-033 M2). */
  getAutonomyMode(): string {
    return this.permissionMode
  }

  /**
   * A live background subagent or shell keeps the session: its end (and its notification) must
   * find it. A shell also needs the lease: the last lease's release ends the server, and with it
   * the command (unlike Claude, whose idle end stops its shells with the CLI; ADR-073 §7).
   */
  protected override idleTimerHeld(): boolean {
    return (
      this.mapper?.hasLiveBackgroundChild() === true ||
      this.mapper?.hasLiveBackgroundShell() === true ||
      super.idleTimerHeld()
    )
  }

  /**
   * A background child started or ended: hold the idle timer for it, or arm the
   * one that was held (pi's `backgroundWorkChanged`). A busy session re-arms at
   * its turn's end.
   */
  private backgroundWorkChanged(): void {
    if (this.isProcessing) return
    this.rearmIdleTimer()
  }

  protected override resetInactivityTimer(): void {
    this.clearInactivityTimer()
    if (this.idleTimerHeld()) return
    if (this.inactivityTimeoutMs > 0) {
      this.inactivityTimer = setTimeout(() => {
        logger.info('OpencodeSession', `Idle timeout — auto-disconnecting`)
        this.cancel()
      }, this.inactivityTimeoutMs)
    }
  }

  protected override onDispatchedCostsChanged(): void {
    this.sendStatusLine()
  }

  // ── Model ──────────────────────────────────────────────────────────────────

  private bypassVendor(providerID: string): boolean | undefined {
    return this.turnAuth?.providerID === providerID && this.turnAuth.directory === this.location
      ? this.turnAuth.bypassVendor
      : undefined
  }

  /** Recheck on each new turn and before a post switches the running session's model. */
  private async checkTurnAuth(client: OpencodeClient, ref: Model_Ref): Promise<string | null> {
    const { providerID } = ref
    const directory = this.location
    const source = await providerAuthSource(client, directory, providerID)
    if (client !== this.client || this._cancelled) return null
    // Keep the pre-turn freshness gate on lookup failure, but don't attribute
    // a later failure to a personal account without a positive vendor read.
    if (source !== 'identity') {
      const notice = await opencodeAuthHooks()
        .beforeTurn(providerID)
        .catch(() => null)
      if (notice !== null) return notice
    }
    if (client !== this.client || this._cancelled) return null
    if (directory !== this.location)
      throw new Error('opencode location changed during authentication')
    const bypassVendor = source !== 'vendor'
    const wasBypassed = this.bypassVendor(providerID)
    this.turnAuth = { providerID, modelKey: this.modelKey(ref), directory, bypassVendor }
    if (bypassVendor || wasBypassed) this.sendStatus()
    return null
  }

  private modelRef(): Model_Ref {
    const { providerID, modelID } = parseModelString(this._model)
    return {
      providerID,
      id: modelID,
      ...(this.reasoningVariant != null ? { variant: this.reasoningVariant } : {})
    }
  }

  private modelKey(ref: Model_Ref): string {
    return `${ref.providerID}/${ref.id}#${ref.variant ?? ''}`
  }

  /** Put the chat's model (and reasoning variant) on the opencode session before a request. */
  private async syncModel(ref = this.modelRef()): Promise<void> {
    if (!this.client || !this.openSessionId) return
    const key = this.modelKey(ref)
    if (this.appliedModelKey === key) return
    await this.client.switchModel(this.openSessionId, ref)
    this.appliedModelKey = key
  }

  // ── Turns ──────────────────────────────────────────────────────────────────

  async run(prompt: string | null, attachments?: AttachmentUpload[]): Promise<void> {
    return this.runPrompt(prompt, attachments)
  }

  /**
   * Slice 1a: a message from another session or an agent, as a plain prompt
   * whose text names its sender and says it is not the user's. A running turn
   * takes it as a steer, posted at once so a refusal is known; an idle session
   * starts a turn on it. The delivered row comes back through the feed as a
   * user row of that wrapper, which `userChatMessage` turns into a note (live
   * and on reload), and which is never put in `messageHistory` as the user's.
   */
  async deliverNonUser(item: NonUserItem): Promise<NonUserOutcome> {
    const text = buildSessionMessageWrapper(wrapperSender(item), item.text)
    if (this.isProcessing && this.client && this.openSessionId) {
      try {
        await this.postNonUserPrompt(text, item)
        return 'queued'
      } catch (err) {
        logger.warn('OpencodeSession', `non-user steer not posted: ${errText(err)}`)
        return 'unavailable'
      }
    }
    const busy = this.isProcessing
    // Answer only once opencode has the item in its inbox: connecting, creating
    // the session and the post can all fail, and then the caller holds it
    // (`unavailable`) instead of counting a turn that never started.
    const posted = await new Promise<boolean>((settle) => {
      this.runPrompt(text, undefined, item, settle)
        .catch((err) => logger.warn('OpencodeSession', `non-user turn failed: ${errText(err)}`))
        .finally(() => settle(false))
    })
    if (!posted) return 'unavailable'
    return busy ? 'queued' : 'started'
  }

  /** The opencode connection is up: a message does not reconnect a closed session. */
  isEngineLive(): boolean {
    return !!this.client && !!this.openSessionId && !this.disconnected
  }

  private async runPrompt(
    prompt: string | null,
    attachments?: AttachmentUpload[],
    nonUser?: NonUserItem,
    /** Non-user only: told once whether opencode took the item (first call wins). */
    settle?: (posted: boolean) => void
  ): Promise<void> {
    this.clearInactivityTimer()
    this._cancelled = false
    this.disconnected = false

    if (prompt === null) {
      void this.eagerConnect()
      this.resetInactivityTimer()
      return
    }

    // A prompt during another prompt's connect window rides into the ONE
    // session that establish creates (M-OC1): never a second createSession.
    if (this.establishingPromise) {
      try {
        await this.establishingPromise
      } catch {
        // the first prompt already surfaced its error
        settle?.(false)
        return
      }
      if (this._cancelled || !this.client || !this.openSessionId) {
        settle?.(false)
        return
      }
      return this.steer(prompt, attachments, nonUser, settle)
    }

    // A turn is running: the prompt goes into it (the inbox steers it at the
    // next step boundary). The send path normally queues instead.
    if (this.isProcessing && this.client && this.openSessionId) {
      return this.steer(prompt, attachments, nonUser, settle)
    }

    this.endUserStop()
    this.isProcessing = true
    this.authHeld = false
    this.sendStatus()

    // ADR-097 §5 rule 2: a ChatGPT turn goes only on a token with time left.
    // Inside the establishing window, so a prompt queued meanwhile waits for
    // the answer (and is never posted ahead of this turn's prompt).
    const gate: { notice: string | null } = { notice: null }
    const establishing = this.establishSession().then(async () => {
      if (!this.client || this._cancelled || !this.openSessionId) return
      gate.notice = await this.checkTurnAuth(this.client, this.modelRef())
      if (gate.notice !== null) this.authHeld = true
    })
    this.establishingPromise = establishing
    try {
      await establishing
      if (!this.client || this._cancelled || !this.openSessionId) {
        this.isProcessing = false
        if (!this.conn) this.disconnected = true
        this.sendStatus()
        this.resetInactivityTimer()
        settle?.(false)
        return
      }
      if (gate.notice !== null) {
        this.holdForAuth(gate.notice)
        settle?.(false)
        return
      }
      this.startTimeMs = Date.now()
      if (nonUser) {
        await this.postNonUserPrompt(prompt, nonUser)
        settle?.(true)
      } else await this.postUserPrompt(prompt, attachments)
    } catch (err) {
      logger.error('OpencodeSession', `run() error: ${errText(err)}`)
      settle?.(false)
      this.isProcessing = false
      if (!this.conn) this.disconnected = true
      this.send('session:error', errText(err))
      this.sendStatus()
      this.resetInactivityTimer()
    } finally {
      this.establishingPromise = null
      // Items queued during the connect window go to the inbox now — not
      // while the turn is held for a ChatGPT sign-in: they would start one.
      if (!this.authHeld) void this.flushQueuedItems()
    }
  }

  /** A prompt into a running turn; a failed post is surfaced, never silently dropped. */
  private async steer(
    prompt: string,
    attachments?: AttachmentUpload[],
    nonUser?: NonUserItem,
    settle?: (posted: boolean) => void
  ): Promise<void> {
    try {
      if (nonUser) {
        await this.postNonUserPrompt(prompt, nonUser)
        settle?.(true)
      } else await this.postUserPrompt(prompt, attachments)
    } catch (err) {
      logger.warn('OpencodeSession', `steer send failed: ${errText(err)}`)
      settle?.(false)
      this.send('session:error', errText(err))
    }
  }

  /**
   * Post one user prompt the renderer already shows (the send path relays
   * `session:user-message`), under a ClaudeUI inbox id so its delivered row is
   * recognized as ours. History is rolled back when the post fails.
   */
  private async postUserPrompt(prompt: string, attachments?: AttachmentUpload[]): Promise<void> {
    const inboxID = newInboxId()
    const userMsg: ChatMessage = {
      id: uuid(),
      role: 'user',
      content: this.userMessageContent(prompt, attachments),
      timestamp: Date.now()
    }
    this.messageHistory.push(userMsg)
    this.ownInboxIds.add(inboxID)
    try {
      await this.postPrompt(prompt, attachments, inboxID, 'steer')
    } catch (err) {
      this.messageHistory = this.messageHistory.filter((m) => m !== userMsg)
      this.ownInboxIds.delete(inboxID)
      throw err
    }
  }

  /**
   * Post a prompt that is NOT the user's (slice 1a). No `messageHistory` row of
   * the user's: the delivered row returns through {@link onUserMessage} as a
   * note, recognised by this inbox id being in {@link pendingNonUser} (the engine
   * marker), not by its text. The id stays in `ownInboxIds` too, so a
   * reconnect's purge does not cancel it. Posted as text only — a `/command` it
   * might spell is not run (`knownCommandNames` is checked on the wrapper, which
   * starts with `<`).
   */
  private async postNonUserPrompt(text: string, item: NonUserItem): Promise<void> {
    const inboxID = newInboxId()
    this.ownInboxIds.add(inboxID)
    this.pendingNonUser.set(inboxID, item)
    try {
      await this.postPrompt(text, undefined, inboxID, 'steer')
    } catch (err) {
      this.ownInboxIds.delete(inboxID)
      this.pendingNonUser.delete(inboxID)
      throw err
    }
  }

  /**
   * `POST …/prompt` (or `…/command` for a known `/command`, which takes no id
   * and falls back to a plain prompt when opencode refuses it).
   */
  private postPrompt(
    text: string,
    attachments: AttachmentUpload[] | undefined,
    inboxID: string,
    delivery: 'steer' | 'queue'
  ): Promise<void> {
    const post = this.postChain.then(() => this.postPromptNow(text, attachments, inboxID, delivery))
    this.postChain = post.catch(() => {})
    return post
  }

  private async postPromptNow(
    text: string,
    attachments: AttachmentUpload[] | undefined,
    inboxID: string,
    delivery: 'steer' | 'queue'
  ): Promise<void> {
    const client = this.client
    const sessionID = this.openSessionId
    if (!client || !sessionID) throw new Error('opencode session is not connected')
    // Queue and steer posts skip establishSession. Check the exact model we
    // are about to apply, before switchModel can emit events for it. A held
    // switch leaves the running turn alone and the queued item unforwarded.
    const ref = this.modelRef()
    if (
      this.turnAuth?.modelKey !== this.modelKey(ref) ||
      this.turnAuth.directory !== this.location
    ) {
      const notice = await this.checkTurnAuth(client, ref)
      if (notice !== null) throw new Error(notice)
      if (client !== this.client || sessionID !== this.openSessionId || this._cancelled)
        throw new Error('opencode session is not connected')
    }
    await this.syncModel(ref)
    const files = (attachments ?? []).map((att) => ({
      uri: `data:${att.mediaType};base64,${att.base64Data}`,
      ...(att.fileName ? { name: att.fileName } : {})
    }))
    const slash = text.match(/^\/(\S+)\s*([\s\S]*)$/)
    const isCommand = !!slash && this.knownCommandNames.has(slash[1])
    if (slash && isCommand) {
      const name = slash[1]
      const args = (slash[2] ?? '').trim()
      // The goal plugin's kickoff is a synthetic message and its pause / clear write no row at
      // all, so no user row echoes a `/goal`: counting one would swallow a foreign row later.
      const echoes = name !== 'goal'
      if (echoes) this.pendingCommandEchoes++
      try {
        await client.runCommand(sessionID, {
          name,
          text: args,
          ...(files.length > 0 ? { files } : {}),
          delivery
        })
        this.settleCommandItem(inboxID, true)
        if (name === 'goal' && GOAL_NO_TURN_ARGS.has(args.toLowerCase())) this.settleNoTurn()
        return
      } catch (err) {
        if (echoes) this.pendingCommandEchoes--
        // The command ran and refused (goal's usage text, "No active goal to pause."): its
        // message is the answer. Posting the typed text as a prompt would make the model reply.
        if (isOpencodeApiError(err, 'session.command') && err.is('CommandExecutionError')) {
          this.settleCommandItem(inboxID, false)
          this.rememberAndSend({
            id: uuid(),
            role: 'system',
            content: [
              { type: 'context_note', title: `/${name}`, fragments: [{ text: err.error.message }] }
            ],
            timestamp: Date.now()
          })
          this.settleNoTurn()
          return
        }
        logger.warn(
          'OpencodeSession',
          `runCommand(${name}) failed, sending the text as a prompt: ${errText(err)}`
        )
      }
    }
    // A typed `/name args` for a shared Claude skill (an opencode command of that name won above)
    // goes out as cli.js's expansion; the renderer already shows the typed text.
    const sent = !isCommand && text.startsWith('/') ? this.expandClaudeSkill(text, sessionID) : text
    await client.prompt(sessionID, {
      id: inboxID,
      text: sent,
      ...(files.length > 0 ? { files } : {}),
      delivery
    })
  }

  /**
   * `runCommand` takes no inbox id, so no `delivered` event will ever name a queued item that was
   * a command: the accepted (or refused) command is its delivery.
   */
  private settleCommandItem(inboxID: string, accepted: boolean): void {
    const itemId = this.inboxToItem.get(inboxID)
    if (!itemId) return
    const item = this.queue.pending().find((candidate) => candidate.itemId === itemId)
    if (item && accepted) {
      // As `onInbox` does on delivery: the judge's transcript gets the user's word.
      this.messageHistory.push({
        id: `steer-${itemId}`,
        role: 'user',
        content: this.userMessageContent(item.text, this.queuedUploads(item)),
        timestamp: Date.now()
      })
    }
    this.inboxToItem.delete(inboxID)
    this.itemToInbox.delete(itemId)
    if (this.queue.consumeById(itemId)) this.queue.emit()
  }

  /** A command that starts no turn (`/goal pause`, a refusal) leaves the session idle, not "running". */
  private settleNoTurn(): void {
    if (!this.isProcessing || this.mapper?.running) return
    this.isProcessing = false
    this.sendStatus()
    this.resetInactivityTimer()
    void this.flushQueuedItems()
  }

  /** `text` as the shared Claude skill it types, expanded; unchanged when it types none. */
  private expandClaudeSkill(text: string, sessionID: string): string {
    const catalog = safeSkillCatalog(this.location)
    const invocation = parseSkillInvocation(text, {
      ...catalog,
      entries: catalog.entries.filter((e) => !this.engineWonSkills.has(e.name))
    })
    return invocation
      ? expandClaudeSkillInvocation(invocation, { cwd: this.location, sessionId: sessionID })
      : text
  }

  /**
   * Connect, create or resume the opencode session, start the feed and apply
   * the permission mode — memoized by `run()` so a second prompt during the
   * connect window shares it (M-OC1).
   */
  private async establishSession(): Promise<void> {
    await this.ensureConnected()
    if (!this.client || this._cancelled) return

    // The slash menu and the typed-name sets (`knownCommandNames`, `engineWonSkills`): nothing
    // else calls `run(null)`, so without this a session's menu stays empty. Never throws.
    if (this.publishedOn !== this.conn) {
      this.publishedOn = this.conn
      await this.publishCommands(this.client)
    }

    // An eager resume in flight has set the id already: wait for its replay
    // (the mapper must be seeded before the feed starts).
    if (this.resuming) await this.resuming
    else if (!this.openSessionId && this.resumeSessionId) await this.resume(this.resumeSessionId)
    if (!this.client || this._cancelled) return

    if (!this.openSessionId) {
      const built = await this.buildRuleset(this.permissionMode, this.location)
      const agent = built.agent ?? (await this.defaultAgentId())
      const model = this.modelRef()
      // No title: opencode's default placeholder gates its own title generation.
      const created = await this.client.createSession({
        ...(agent ? { agent } : {}),
        model,
        permissions: built.rules
      })
      this.adoptSession(created)
      this.applied = {
        sessionId: created.id,
        rules: built.rules,
        key: JSON.stringify(built.rules)
      }
      this.lastUserRules = built.userRules
      this.appliedModelKey = this.modelKey(model)
      this.sendStatus()
    }

    await this.ensureFeed()
    if (this.needsPurge) await this.purgeStaleInbox()
    if (this.adoptChildrenOnConnect) await this.adoptStoredChildren()
    await this.applyPermissionMode()
  }

  /** Take an opencode session as this chat's (fresh mapper). */
  private adoptSession(info: Session_Info): void {
    this.openSessionId = info.id
    this.goalSeen = null
    this.applyGoal(null)
    this.currentAgent = info.agent ?? null
    this.appliedModelKey = info.model ? this.modelKey(info.model) : null
    this.mapper = new OpencodeEventMapper({
      sessionID: info.id,
      ...(info.model ? { model: info.model } : {}),
      suggest: (action, resources) => suggestOpencodeAllowRule(action, [...resources])
    })
    this.needsCatchUp = false
  }

  /**
   * Resume `sessionId` if it still exists: replay its history, seed the
   * status line and the mapper, and arm the catch-up read for the feed's first
   * `connected`. A missing session falls back to a fresh one.
   */
  private resume(sessionId: string): Promise<void> {
    // Eager connect and the first prompt may both resume: one read, one replay,
    // and neither starts the feed before the mapper is seeded.
    this.resuming ??= this.resumeOnce(sessionId).finally(() => {
      this.resuming = null
    })
    return this.resuming
  }

  private async resumeOnce(sessionId: string): Promise<void> {
    if (!this.client) return
    let info: Session_Info
    try {
      info = await this.client.getSession(sessionId)
    } catch (err) {
      logger.warn(
        'OpencodeSession',
        `Resume session ${sessionId} not found — creating a fresh session: ${errText(err)}`
      )
      this.resumeSessionId = undefined
      return
    }
    if (this.openSessionId) return
    // The server's location is the truth (D6): lease it before any apply or prompt.
    await this.adoptResumedLocation(info)
    if (this.openSessionId) return
    this.locationReadAtResume = true
    this.adoptSession(info)
    this.needsCatchUp = true
    this.needsPurge = true
    this.adoptChildrenOnConnect = true
    logger.info('OpencodeSession', `Resuming opencode session ${info.id}`)
    this.sendStatus()
    await this.replayStoredHistory(info)
  }

  /**
   * A resumed session runs where opencode says (`info.location`). A different
   * directory is leased on the same server and replaces the connect-time one. A
   * directory that no longer exists (a worktree removed while cold) is left: the
   * session is moved back to the identity directory, which opencode applies at
   * once while idle. Throws when the lease or the move fails (fail closed).
   */
  private async adoptResumedLocation(info: Session_Info): Promise<void> {
    this.clearMove()
    const dir = info.location?.directory
    const client = this.client
    if (!dir || samePath(dir, this.location) || !client) return
    let target = dir
    if (!existsSync(dir)) {
      logger.info(
        'OpencodeSession',
        `session ${info.id} was in ${dir}, which is gone — moving it back to ${this.cwd}`
      )
      await client.moveSession(info.id, this.cwd)
      target = this.cwd
      // Claude Code's resume says the same when a worktree it entered is gone.
      this.send(
        'session:warning',
        `Did not re-enter the worktree ${dir}: it no longer exists. This session now works in ${this.cwd}, without worktree isolation.`
      )
    }
    if (target !== this.location) {
      await this.leaseLocation(target)
      this.location = target
      this.resetLocationCaches()
      this.releaseOtherLeases(target)
      if (!this._cancelled) await this.publishCommands(this.locationClient())
    }
    this.recordMoved(target)
  }

  /** Replay a resumed session's history once (memoized against eager connect + run racing). */
  private async replayStoredHistory(info: Session_Info): Promise<void> {
    if (this.replayedSessionId === info.id) return
    if (this.replayInFlight) return this.replayInFlight
    this.replayInFlight = this.replayStoredHistoryInner(info)
    try {
      await this.replayInFlight
      this.replayedSessionId = info.id
    } finally {
      this.replayInFlight = null
    }
  }

  private async replayStoredHistoryInner(info: Session_Info): Promise<void> {
    const client = this.client
    if (!client) return
    try {
      const { rows, children } = await readOpencodeHistory((id) => client.listMessages(id), info.id)
      const sessionTotals = { cost: info.cost, tokens: info.tokens }
      this.mapper?.seed(rows, { sessionTotals, children })
      this.childJudge.seedFromHistory(children)
      const parsed = parseModelString(this._model)
      const seed = opencodeHistorySeed(rows, parsed, {
        children: children.values(),
        sessionTotals
      })
      this.costBase = seed.costInputs
      this.rawCostBaseUsd = seed.engineReportedCostUsd
      this.modelCostBase = seed.modelCosts
      this.tokenBase = seed.tokens
      this.lastContextLength = seed.lastContextLength
      this.accTotalDurationMs = seed.totalDurationMs
      this.seedDispatchedCosts()
      this.sendStatusLine()
      const history = convertOpencodeHistory(rows, children)
      const transcripts = Object.entries(history.subagentMessages)
      logger.info(
        'OpencodeSession',
        `Replaying ${history.messages.length} stored messages and ${transcripts.length} subagent transcripts for ${info.id}`
      )
      for (const message of history.messages) {
        this.rememberOpencodeMessage(message)
        this.send('session:message', message)
        for (const block of message.content) {
          if (block.type === 'tool_use' && block.toolInput)
            this.toolInputs.set(block.toolUseId, block.toolInput)
          if (block.type === 'tool_result')
            this.recordToolOutcome(block.toolUseId, block.isError ? 'error' : 'ok')
        }
      }
      // The children's transcripts, then their runs' ends, after the parent's messages so
      // each lands under the call that ran it (pi's replay does the same). Without them the
      // host holds only the parent's turns, and every client that syncs from it after a
      // resume (a web client, a reload) shows those cards without their transcripts. Not
      // into messageHistory: the judge reads the parent's own turns, and the children's
      // trajectories are `childJudge`'s (seeded above). Both folds are idempotent (an upsert
      // by message id; a notification merges per call and run), so a client that already
      // holds them from its own cold load is unchanged.
      for (const [toolUseId, messages] of transcripts)
        this.send('session:subagent-message-batch', { toolUseId, messages })
      for (const notification of history.taskNotifications)
        this.send('session:task-notification', notification)
    } catch (err) {
      logger.warn('OpencodeSession', `replayStoredHistory failed for ${info.id}: ${errText(err)}`)
    }
  }

  /** Acquire the lease and build the client, exactly once (memoized, cancel-safe). */
  private async ensureConnected(): Promise<void> {
    if (this.conn) return
    if (!this.connectingPromise) {
      this.connectingPromise = (async () => {
        // Where the session actually runs (a reconnect or a new server after a
        // config change checks the guard THERE). A location that is gone (a
        // worktree it moved into, removed while cold) falls back to the identity
        // directory; resume then moves the session back. A gone identity directory
        // (a session started in a removed worktree) is refused, never relocated.
        if (!existsSync(this.location) && this.location !== this.cwd) {
          logger.info(
            'OpencodeSession',
            `location ${this.location} is gone — connecting at ${this.cwd}`
          )
          this.location = this.cwd
        }
        if (managedWorktreeRepo(this.location) && !existsSync(this.location))
          throw new Error(goneDirectoryMessage(this.location))
        const dir = this.location
        const c = await opencodeServerManager.acquire(dir)
        if (this._cancelled) {
          opencodeServerManager.releaseIfCurrent(dir, c)
          return
        }
        this.conn = c
        this.leases = new Map([[dir, c]])
        this.client = new OpencodeClient(c)
        // A new lease may be a different server (another config): re-read
        // what is per server, and re-assert the session's rules.
        this.knownMcpServers = null
        this.agentList = null
        this.ownDirAllows = null
        this.worktree = undefined
        this.applied = null
        this.disconnected = false
        this.unsubscribeServerExit?.()
        this.unsubscribeServerExit = opencodeServerManager.subscribeExit(
          dir,
          () => this.markDisconnected('opencode server exited', { serverGone: true }),
          c
        )
        this.unsubscribeConfigChanged?.()
        this.unsubscribeConfigChanged =
          opencodeServerManager.onConfigChanged?.(() => {
            this.agentList = null
          }) ?? null
      })().finally(() => {
        this.connectingPromise = null
      })
    }
    await this.connectingPromise
  }

  /**
   * A location's catalog changed. Since 2.3.0 the catalog routes answer what is
   * loaded now (a cold location's plugins register later, `AGENTS.md` "Plugin
   * Loading"), and a long-lived client refreshes on these events. For this
   * session's location: `agent.updated` and `plugin.updated` drop the cached
   * agents (read again on their next use); `command.updated`, `skill.updated`
   * and `plugin.updated` re-read the slash menu and the typed-name sets, one
   * read at a time (a burst coalesces into one more). An event of another
   * directory on the shared feed is not this session's.
   */
  private onCatalogUpdated(event: CatalogEvent): void {
    const directory = event.location?.directory
    if (directory && !samePath(directory, this.location)) return
    if (event.type === 'agent.updated' || event.type === 'plugin.updated') this.agentList = null
    if (event.type !== 'agent.updated') this.refreshMenu()
  }

  private refreshMenu(): void {
    if (this.menuRefresh) {
      this.menuRefresh.again = true
      return
    }
    if (!this.client || this._cancelled) return
    const run = { again: false }
    this.menuRefresh = run
    void this.publishCommands(this.locationClient()).finally(() => {
      this.menuRefresh = null
      if (run.again) this.refreshMenu()
    })
  }

  /** Read the location's commands and publish them with the shared Claude skills. Never throws. */
  private async publishCommands(client: OpencodeClient): Promise<void> {
    const commands = await client.commands().catch((err) => {
      logger.warn('OpencodeSession', `commands() failed: ${errText(err)}`)
      return []
    })
    this.knownCommandNames = new Set(commands.map((c) => c.name))
    // A skill id opencode's registry holds with another path is the engine's own (an `.agents`,
    // config or built-in skill won the id, R1): the model sees that one, so `/name` is not the
    // Claude skill. A failed read offers the whole catalog.
    const registry = await client.skills().catch((err) => {
      logger.warn('OpencodeSession', `skills() failed: ${errText(err)}`)
      return []
    })
    const entries = safeSkillCatalog(this.location).entries
    this.engineWonSkills = new Set(
      registry
        .filter((r) => entries.some((e) => e.name === r.id && e.file !== r.path))
        .map((r) => r.id)
    )
    // opencode's commands, then the shared Claude skills typed as `/name` (a command wins a clash).
    this.send(
      'session:slash-commands',
      mergeSlashCommandLists(
        commands.map((c) => ({ name: '/' + c.name, description: c.description })),
        claudeSkillSlashCommands(entries.filter((e) => !this.engineWonSkills.has(e.name)))
      )
    )
  }

  /** Warm the connection, publish commands/skills, replay a resumed session. Never throws. */
  private async eagerConnect(): Promise<void> {
    try {
      await this.ensureConnected()
      const client = this.client
      if (!client || this._cancelled) return
      await this.publishCommands(client)
      if (this.resumeSessionId && !this.openSessionId) {
        await this.resume(this.resumeSessionId)
        // Follow a resumed session at once: a turn opencode resumes on its own
        // (a claim kept by a shutdown) and its pending asks show without a prompt.
        if (this.openSessionId && !this._cancelled) await this.ensureFeed()
      }
      // On ClaudeUI's own (global) server, never this session's: project
      // config must not leak into the global catalog. With the same config it
      // is this very server (one per config, S2), and it lingers after reads.
      await discoverOpencodeModels().catch(() => [])
      this.adoptCatalogCaps()
      // The engine is up (a connected client with a session open): say so. The held X-Agent
      // results of a reopened or respawned parent are flushed on this `idle` (ADR-105 §3,
      // dispatch-result-flush.ts); a chat that has no session yet is not live and says nothing.
      if (this.isEngineLive() && !this._cancelled) this.sendStatus()
    } catch (err) {
      const detail =
        err instanceof OpencodePermissionGuardError
          ? `permission guard not active: ${err.reason}`
          : errText(err)
      logger.warn('OpencodeSession', `eagerConnect failed: ${detail}`)
    }
  }

  // ── The event feed ─────────────────────────────────────────────────────────

  /** Start the feed (once per lease) and wait for its first `connected` (+ catch-up). */
  private ensureFeed(): Promise<void> {
    if (this.feedAbort && this.feedReady) return this.feedReady
    const client = this.client
    if (!client || !this.mapper) return Promise.resolve()
    const abort = new AbortController()
    this.feedAbort = abort
    let ready!: () => void
    this.feedReady = new Promise<void>((resolve) => (ready = resolve))
    const readyNow = ready
    void this.consumeFeed(client, abort, readyNow).finally(() => readyNow())
    return this.feedReady
  }

  private async consumeFeed(
    client: OpencodeClient,
    abort: AbortController,
    ready: () => void
  ): Promise<void> {
    const { signal } = abort
    try {
      for await (const item of client.subscribeEvents({ signal })) {
        if (signal.aborted) break
        if (item.kind === 'connected') {
          if (item.reconnected || this.needsCatchUp) {
            this.needsCatchUp = false
            await this.catchUp(client)
          }
          ready()
          // The goal event is ephemeral: nothing replays what a gap (or a resume) hid.
          await this.refreshGoal(client)
          continue
        }
        if (item.kind === 'disconnected') {
          logger.info(
            'OpencodeSession',
            `event feed dropped (${item.error.message}); retrying in ${item.retryInMs} ms`
          )
          continue
        }
        this.handleEvent(item.event)
      }
    } catch (err) {
      if (!signal.aborted) logger.error('OpencodeSession', `event feed failed: ${errText(err)}`)
    } finally {
      const deliberate = signal.aborted
      if (this.feedAbort === abort) {
        this.feedAbort = null
        this.feedReady = null
      }
      if (!deliberate) this.markDisconnected('opencode connection lost — resend to reconnect')
    }
  }

  /** Re-read what a gap (or a resume) hid and apply it like live output (S4 contract). */
  private async catchUp(client: OpencodeClient): Promise<void> {
    const mapper = this.mapper
    if (!mapper) return
    try {
      // A move made while the feed was down never reached us as an event.
      // (A resume's first catch-up has just read the location itself.)
      if (this.locationReadAtResume) this.locationReadAtResume = false
      else {
        await this.adoptMissedMove(client)
        // The children's moves may have been missed too (a resume's children were just listed).
        this.childKeeper.relearnLocations()
      }
      const outputs = await reconcileAfterReconnect(client, mapper)
      for (const output of outputs) this.dispatch(output)
      await this.reconcileShells(client, mapper)
      await this.adoptUnknownChildren()
    } catch (err) {
      logger.warn('OpencodeSession', `reconnect catch-up failed: ${errText(err)}`)
    }
  }

  /** The server's location for this session, when it differs from ours: a missed `session.moved`. */
  private async adoptMissedMove(client: OpencodeClient): Promise<void> {
    const sessionID = this.openSessionId
    if (!sessionID) return
    // Never fails the catch-up: the reconcile after it must still run.
    const dir = await client.getSession(sessionID).then(
      (info) => info.location?.directory,
      (err: unknown) => {
        logger.warn('OpencodeSession', `reading the session's location failed: ${errText(err)}`)
        return undefined
      }
    )
    if (!dir || samePath(dir, this.location)) return
    if (!existsSync(dir)) {
      // A worktree removed meanwhile: the same move back a resume makes.
      logger.info('OpencodeSession', `session is in ${dir}, which is gone — moving it back`)
      await client.moveSession(sessionID, this.location).catch((err: unknown) => {
        logger.warn('OpencodeSession', `move back from a gone location failed: ${errText(err)}`)
      })
      return
    }
    this.onMoved(dir)
  }

  /** `opencode.goal/get` for this session, applied; a server without the plugin leaves the goal as is. */
  private async refreshGoal(client: OpencodeClient): Promise<void> {
    const sessionID = this.openSessionId
    if (!sessionID) return
    try {
      const out = await this.locationClient().rpc('opencode.goal', 'get', { sessionID })
      if (this.openSessionId === sessionID && this.client === client) this.applyGoal(out)
    } catch (err) {
      logger.debug('OpencodeSession', `reading the goal failed: ${errText(err)}`)
    }
  }

  /** A wire goal (or null / garbage: none) as this session's `GoalState`, emitted when it changed. */
  private applyGoal(raw: unknown): void {
    const wire = parseOpencodeGoal(raw)
    if (wire && this.goalSeen?.id !== wire.id)
      this.goalSeen = { id: wire.id, setAt: wire.updatedAt }
    const next = wire && this.goalSeen ? toGoalState(wire, this.goalSeen.setAt) : null
    if (JSON.stringify(next) === JSON.stringify(this.goal)) return
    this.goal = next
    this.send('session:goal', next)
  }

  /** Raw hooks the mapper does not cover, then every mapper output. */
  private handleEvent(event: OpencodeEvent): void {
    if (event.type === 'rpc.opencode.goal.changed') {
      if (event.data.sessionID === this.openSessionId) this.applyGoal(event.data.goal)
      return
    }
    if (event.type === 'session.created') this.childKeeper.onSessionCreated(event.data)
    else if (event.type === 'session.agent.selected') this.childKeeper.onAgentSelected(event.data)
    else if (event.type === 'session.moved') this.childKeeper.onMoved(event.data)
    else if (isCatalogEvent(event)) {
      this.onCatalogUpdated(event)
      return
    }
    const mapper = this.mapper
    if (!mapper) return
    for (const output of mapper.map(event)) this.dispatch(output)
  }

  /** Dispatch one mapper output (the S4 results table). */
  private dispatch(o: OpencodeMapperOutput): void {
    switch (o.kind) {
      case 'turn-start':
        if (!this.isProcessing) {
          this.isProcessing = true
          this.startTimeMs = Date.now()
          this.clearInactivityTimer()
          this.sendStatus()
        }
        return
      case 'item-open': {
        const { target } = o.open
        this.openItems.set(this.itemKey(target), {
          target,
          message: structuredClone(o.open.message)
        })
        if (!target.ownerToolUseId) this.rememberOpencodeMessage(o.open.message)
        this.send('session:item-open', o.open)
        return
      }
      case 'item-delta': {
        const open = this.openItems.get(this.itemKey(o.target))
        const block = open?.message.content[o.target.blockIndex]
        if (block && (block.type === 'text' || block.type === 'thinking')) block.text += o.chunk
        this.send('session:item-delta', { target: o.target, chunk: o.chunk })
        return
      }
      case 'item-seal': {
        const { seal } = o
        if (seal.target) this.openItems.delete(this.itemKey(seal.target))
        else
          for (const [key, open] of this.openItems)
            if (open.target.messageId === seal.message.id) this.openItems.delete(key)
        if (!seal.ownerToolUseId && !seal.target?.ownerToolUseId)
          this.rememberOpencodeMessage(seal.message)
        else
          this.childJudge.recordMessage(
            (seal.ownerToolUseId ?? seal.target?.ownerToolUseId) as string,
            seal.message
          )
        this.send('session:item-seal', seal)
        return
      }
      case 'message':
        this.noteToolInputs(o.message)
        if (o.ownerToolUseId) {
          this.childJudge.recordMessage(o.ownerToolUseId, o.message)
          this.send('session:subagent-message', {
            toolUseId: o.ownerToolUseId,
            message: o.message
          })
        } else {
          this.rememberOpencodeMessage(o.message)
          this.send('session:message', o.message)
        }
        return
      case 'user-message':
        this.onUserMessage(o.inboxID, o.message)
        return
      case 'tool-input-delta':
        return
      case 'tool-result':
        this.onToolResult(o.result, o.ownerToolUseId)
        return
      case 'permission-denial':
        // A child's call is not a top-level block the reducer can attach to.
        if (!o.ownerToolUseId)
          this.send('session:permission-denial', { toolUseId: o.toolUseId, denial: o.denial })
        return
      case 'shell-started':
        if (!o.ownerToolUseId && this.client)
          this.shellPoller.start(o.toolUseId, o.shellID, this.locationClient(o.directory))
        return
      case 'subagent-started':
        this.childJudge.linkCall(o.toolUseId, o.childSessionId)
        // A resumed child re-links under a newer call: re-assert its ruleset.
        if (this.childKeeper.has(o.childSessionId))
          void this.childKeeper.patchChild(o.childSessionId)
        else void this.adoptUnknownChildren()
        return
      case 'task-started':
        this.send('session:task-started', o.data)
        // A run that is (or turned out) background holds the idle timer.
        if (o.data.isBackgrounded) this.backgroundWorkChanged()
        // The panel asked for this shell's output before its call settled.
        if (this.pendingBackgroundWatches.delete(o.data.toolUseId))
          this.watchBackground(o.data.toolUseId)
        return
      case 'task-progress':
        this.send('session:task-progress', o.progress)
        return
      case 'reinterrupt':
        // A child the user stopped woke again (a cancelled grandchild's completion): stop it again.
        void this.client?.interrupt(o.sessionID).catch((err) => {
          logger.warn('OpencodeSession', `re-interrupt of a stopped agent failed: ${errText(err)}`)
        })
        return
      case 'task-notification':
        this.send('session:task-notification', o.notification)
        if (o.notification.isBackgrounded) this.backgroundWorkChanged()
        return
      case 'approval':
        this.onApproval(o.approval, o.route)
        return
      case 'approval-resolved':
        this.takePendingAsk(o.requestId)
        this.pendingForms.delete(o.requestId)
        this.routes.delete(o.requestId)
        this.send('session:approval-dismiss', { requestId: o.requestId })
        return
      case 'step-usage':
        this.meterStep(o.usage)
        return
      case 'session-usage':
        return
      case 'overhead-usage': {
        const { providerID, modelID } = parseModelString(this._model)
        this.addLiveUsage(providerID, modelID, o.cost, o.tokens, false)
        this.sendStatusLine()
        return
      }
      case 'compaction':
        if (o.usage) {
          const fallback = parseModelString(this._model)
          this.addLiveUsage(
            o.usage.model?.providerID ?? fallback.providerID,
            o.usage.model?.id ?? fallback.modelID,
            o.usage.cost,
            o.usage.tokens,
            false
          )
          this.sendStatusLine()
        }
        return
      case 'retry':
        logger.info(
          'OpencodeSession',
          `opencode retries the request (attempt ${o.attempt}): ${o.error.message}`
        )
        return
      case 'inbox':
        this.onInbox(o)
        return
      case 'agent-selected':
        this.currentAgent = o.agent
        return
      case 'model-selected':
        this.appliedModelKey = this.modelKey(o.model)
        if (this.turnAuth?.modelKey !== this.appliedModelKey) this.turnAuth = undefined
        return
      case 'session-renamed':
        return
      case 'session-moved':
        this.onMoved(o.directory)
        return
      case 'session-deleted':
        logger.warn('OpencodeSession', `opencode session ${this.openSessionId} was deleted`)
        return
      case 'result':
        this.endTurn(o.durationMs, o.sessionId)
        return
      case 'stopped':
        this.onStopped(o.reason)
        this.endTurn(o.durationMs, o.sessionId)
        return
      case 'error':
        // ADR-090: a turn the user stopped may still end in an error; not news.
        if (!this.suppressedAfterUserStop('OpencodeSession', o.message))
          this.send('session:error', o.message)
        this.endTurn(o.durationMs, o.sessionId)
        return
      case 'auth-required': {
        // ADR-068 §4 / ADR-070 §1: one event naming the provider, BEFORE the
        // status leaves `running` (the reducer captures the retry while running).
        // A model selected outside our post path may have no ownership decision.
        // Only a known vendor route can trigger personal ChatGPT recovery.
        const vendorAuth = this.bypassVendor(o.vendorId) === false
        const providerId = vendorAuth
          ? opencodeAuthRequiredProviderId(o.vendorId)
          : authRequiredProviderId(o.vendorId, undefined, 'opencode')
        this.send('session:auth-required', { providerId, message: o.message })
        // §5 rule 3: refresh and rotate now (the vault decides whether it is ours).
        if (vendorAuth) opencodeAuthHooks().authFailed(o.vendorId)
        this.rememberAndSend(authErrorTranscriptMessage(uuid(), o.message, providerId))
        this.endTurn(o.durationMs, o.sessionId)
        return
      }
    }
  }

  // ── Location and leases (D1-D3) ────────────────────────────────────────────

  /** A client for the location-scoped reads (`/api/location`, agents, MCP, commands, shells). */
  private locationClient(location = this.location): OpencodeClient {
    const client = this.client!
    return location === client.directory ? client : client.forDirectory(location)
  }

  /** Mark (or unmark) the session's worktree; `cwd` stays the identity directory. */
  private recordMoved(directory: string): void {
    try {
      applySessionMoved(this.routingId, directory, this.cwd, emitEvent)
    } catch (err) {
      logger.warn('OpencodeSession', `could not record session.moved: ${String(err)}`)
    }
  }

  /** What was read for the old location is not the new one's. */
  private resetLocationCaches(): void {
    this.worktree = undefined
    this.agentList = null
    this.knownMcpServers = null
    this.applied = null
    this.lastUserRules = null
  }

  /**
   * Lease `dir` on the server this session already uses (the guard and hosted
   * tools are checked for that directory; throws {@link OpencodePermissionGuardError}
   * on failure). A directory already held is adopted, not counted twice.
   */
  private async leaseLocation(dir: string): Promise<void> {
    if (this.leases.has(dir)) return
    const held = this.conn
    if (!held) throw new Error('opencode is not connected')
    const lease = await opencodeServerManager.leaseSameServer(held, dir)
    if (this.conn !== held || this.leases.has(dir)) {
      // The connection ended meanwhile (its leases are already released), or a
      // concurrent lease won: give this one back.
      opencodeServerManager.releaseIfCurrent(dir, lease)
      if (this.conn !== held) throw new Error('opencode connection ended while leasing')
      return
    }
    this.leases.set(dir, lease)
  }

  /** Release every held lease except the one for `keep`. */
  private releaseOtherLeases(keep: string): void {
    for (const [dir, lease] of [...this.leases]) {
      if (dir === keep) continue
      this.leases.delete(dir)
      opencodeServerManager.releaseIfCurrent(dir, lease)
    }
  }

  /**
   * opencode moved THIS session (`session.moved`, from ClaudeUI's tools or not):
   * its permission inputs follow where it actually is. Synchronously: the new
   * location, the worktree record, fresh caches — then the re-root (lease, ruleset
   * PATCH, children), which asks wait for.
   */
  private onMoved(directory: string): void {
    this.location = directory
    this.clearMove()
    this.recordMoved(directory)
    this.resetLocationCaches()
    const run = this.applyChain.then(() => this.rerootNow(directory))
    this.applyChain = run
    const tracked = run.finally(() => {
      if (this.reroot !== tracked) return
      this.reroot = null
      // Session allows granted meanwhile were not swept (the caches were reset).
      this.sweepSessionAllows()
    })
    this.reroot = tracked
  }

  /** Never rejects: a failure fails the session closed. */
  private async rerootNow(directory: string): Promise<void> {
    // A later move supersedes this one; its own re-root does the work.
    if (directory !== this.location || this._cancelled || !this.conn || !this.client) return
    const conn = this.conn
    try {
      await this.leaseLocation(directory)
      // Moved again meanwhile: the later re-root PATCHes (for its own, leased, location) and releases.
      if (directory !== this.location) return
      await this.applyPermissionModeNow()
      this.releaseOtherLeases(directory)
      if (directory === this.location && this.client)
        await this.publishCommands(this.locationClient(directory))
    } catch (err) {
      // Only the connection this re-root started on is failed: a cancel or a new
      // connection (the server died, the user resent) has its own state.
      if (this._cancelled || this.conn !== conn) {
        logger.debug('OpencodeSession', `re-root to ${directory} abandoned: ${errText(err)}`)
        return
      }
      await this.failClosedAfterMove(directory, err, conn)
    }
  }

  /**
   * The new location cannot be governed (no guard there, or its ruleset did not
   * apply): keep the location, stop the session and drop the connection. A
   * reconnect leases the location and fails the same way.
   */
  private async failClosedAfterMove(
    directory: string,
    err: unknown,
    conn: ServerConnection | null
  ): Promise<void> {
    const detail =
      err instanceof OpencodePermissionGuardError
        ? `the permission guard is not active there: ${err.reason}`
        : errText(err)
    const reason = `The session moved to ${directory}, where ClaudeUI cannot enforce its permission rules (${detail}). It was stopped.`
    logger.error('OpencodeSession', reason)
    const client = this.client
    const sessionID = this.openSessionId
    if (client && sessionID) await client.interrupt(sessionID).catch(() => {})
    // The interrupt took time: a cancel or a new connection owns the state now.
    if (this._cancelled || this.conn !== conn) return
    if (!this.isProcessing) this.send('session:error', reason)
    this.markDisconnected(reason)
  }

  // ── The worktree tools (D5, D7) ────────────────────────────────────────────

  private refused(text: string): WorktreeToolResult {
    return { text: `Refused: ${text}`, isError: true }
  }

  /** Where opencode runs this session now (D1); a dispatched X-Agent starts here. */
  get workingDirectory(): string {
    return existsSync(this.location) ? this.location : this.cwd
  }

  /** `claudeui_enter_worktree`: create (or reuse) a managed worktree and move the session into it. */
  async enterWorktree(input: { name?: string; path?: string }): Promise<WorktreeToolResult> {
    const state = this.worktreeToolState('enter_worktree')
    if (state) return state
    if (input.name !== undefined && input.path !== undefined)
      return this.refused('pass at most one of name and path.')
    const location = this.location
    // Set before the first await: a parallel call in the same step must not move twice.
    this.moveClaimed = true
    let created: { path: string; branch: string } | null = null
    try {
      let target: string
      let branch: string
      if (input.path !== undefined) {
        const vetted = this.vetEnterPath(input.path, location)
        if (typeof vetted === 'string') {
          this.clearMove()
          return this.refused(vetted)
        }
        if (samePath(vetted.worktreePath, location)) {
          this.clearMove()
          return this.refused(`the session is already there (${location}).`)
        }
        // A session STARTED in a worktree cannot switch to another: exit could not bring it
        // back, and its pill and terminal stay on the worktree it was started in.
        if (managedWorktreeRepo(location) && !this.enteredWorktree(location)) {
          this.clearMove()
          return this.refused(
            `this session was started in the worktree ${location}; start a new session for another worktree.`
          )
        }
        target = vetted.worktreePath
        branch = vetted.worktreeBranch
      } else {
        if (managedWorktreeRepo(location)) {
          this.clearMove()
          return this.refused(
            `the session is already in a worktree (${location}); leave it first, or pass the path of an existing one.`
          )
        }
        const name =
          input.name?.trim() || `${generateWorktreeName()}-${randomBytes(2).toString('hex')}`
        try {
          validateWorktreeName(name)
        } catch (err) {
          this.clearMove()
          return this.refused(errText(err))
        }
        const info = await createWorktree(location, name, { base: 'default' })
        target = info.worktreePath
        branch = info.worktreeBranch
        created = { path: target, branch }
      }
      await this.relocate(target)
      const after = `The session moves into it after this step; tool calls later in this same response still run in ${location}. Use claudeui_exit_worktree to leave it.`
      return {
        text: created
          ? `Created worktree at ${target} on branch ${branch}. ${after}`
          : `Entering existing worktree at ${target}${branch ? ` on branch ${branch}` : ''}. ${after}`
      }
    } catch (err) {
      this.clearMove()
      return {
        text: `Could not enter the worktree: ${errText(err)}${created ? ` The worktree ${created.path} (branch ${created.branch}) was created and left in place.` : ''}`,
        isError: true
      }
    }
  }

  /** `claudeui_exit_worktree`: back to the directory this session entered the worktree from (keep only). */
  /**
   * The worktree record of a worktree this session ENTERED (a `detected` entry for `location`,
   * reached from somewhere else) — what exit can leave. Null for a session started in a worktree.
   */
  private enteredWorktree(location: string): WorktreeInfo | null {
    let info: WorktreeInfo | undefined
    try {
      info = loadSessionConfig().worktreeInfoMap?.[this.routingId]
    } catch {
      return null
    }
    if (
      !info ||
      isCreatedWorktree(info) ||
      !samePath(info.worktreePath, location) ||
      samePath(location, this.cwd) ||
      !info.originalCwd
    )
      return null
    return info
  }

  async exitWorktree(): Promise<WorktreeToolResult> {
    const state = this.worktreeToolState('exit_worktree')
    if (state) return state
    const info = this.enteredWorktree(this.location)
    if (!info)
      return {
        text: 'No-op: there is no worktree this session entered to exit. Only a worktree entered with claudeui_enter_worktree in this session can be exited; a session started in a worktree stays there.',
        isError: true
      }
    const target = info.originalCwd
    if (!existsSync(target))
      return this.refused(`${target}, where this session entered the worktree from, is gone.`)
    this.moveClaimed = true
    try {
      await this.relocate(target)
    } catch (err) {
      this.clearMove()
      return { text: `Could not leave the worktree: ${errText(err)}`, isError: true }
    }
    return {
      text: `Leaving the worktree (kept on disk at ${info.worktreePath}${info.worktreeBranch ? `, branch ${info.worktreeBranch}` : ''}). The session moves back to ${target} after this step.`
    }
  }

  /** Refusals both tools share; null = go on. */
  private worktreeToolState(tool: string): WorktreeToolResult | null {
    if (this.permissionMode === 'plan')
      return this.refused(`${tool} is not available in plan mode.`)
    if (this.reroot) return this.refused('the session is still moving; try again after this step.')
    if (this.pendingMove || this.moveClaimed)
      return this.refused('a move of this session is still pending; wait for it to apply.')
    if (!this.client || !this.openSessionId || !this.conn)
      return this.refused('the session is not connected to opencode.')
    return null
  }

  /**
   * A `path` is entered only when it is a managed worktree (`<repo>/.claude/worktrees/<n>`) of the
   * session's own repository: lexically in the managed root, its real path directly under the
   * managed root's real path (a symlink inside the root cannot lead out of it), and the git
   * linkage vets (`vetDetectedWorktree`).
   */
  private vetEnterPath(
    input: string,
    location: string
  ): { worktreePath: string; worktreeBranch: string } | string {
    const repo = resolveRepoRoot(location)
    if (!repo) return `${location} is not inside a git repository.`
    const root = getManagedWorktreesRoot(repo)
    const given = path.resolve(location, input)
    const givenRepo = managedWorktreeRepo(given)
    if (!givenRepo || !samePath(givenRepo, repo)) return `${input} is not a worktree under ${root}.`
    let real: string
    let realRoot: string
    try {
      real = realpathSync(given)
      realRoot = realpathSync(root)
    } catch {
      return `${input} does not exist.`
    }
    // Both are real paths, so `dirname(real)` is the directory the worktree is actually in.
    if (!samePath(path.dirname(real), realRoot)) return `${input} resolves outside ${root}.`
    const vetted = vetDetectedWorktree(real, this.cwd)
    if (typeof vetted === 'string') return vetted
    return { worktreePath: vetted.worktreePath, worktreeBranch: vetted.worktreeBranch }
  }

  /**
   * The move's host side, in order: lease the target on this server (fails closed), PATCH the
   * ruleset with the transition rules for it (`pendingMove` makes every apply carry them), post
   * the move. A failure gives the lease back (when this call took it) and re-applies the ordinary
   * ruleset: a half-done move must not leave the transition rules behind.
   */
  private async relocate(target: string): Promise<void> {
    const client = this.client
    const sessionId = this.openSessionId
    if (!client || !sessionId) throw new Error('opencode is not connected')
    const leasedHere = !this.leases.has(target)
    try {
      await this.leaseLocation(target)
      this.pendingMove = target
      await this.applyPermissionMode()
      // An apply that found no session returns quietly: never post the move without the transition.
      if (this.client !== client || this.openSessionId !== sessionId)
        throw new Error('the session changed while the transition permissions were applied')
      await client.moveSession(sessionId, target, 'steer')
    } catch (err) {
      this.clearMove()
      const lease = this.leases.get(target)
      if (leasedHere && lease && !samePath(target, this.location)) {
        this.leases.delete(target)
        opencodeServerManager.releaseIfCurrent(target, lease)
      }
      await this.applyPermissionMode().catch((reapplyErr: unknown) =>
        logger.warn('OpencodeSession', `re-applying the ruleset failed: ${errText(reapplyErr)}`)
      )
      throw err
    }
  }

  /**
   * D5. Between the move applying and the re-root's PATCH, the ruleset built for the OLD
   * location governs the NEW one, where an absolute deny can compile to a pattern that misses.
   * So while a move is pending the ruleset also carries the user's deny/ask rules compiled for the
   * new base (no allows: nothing widens). `session.moved`'s re-root replaces it.
   */
  private async transitionRulesFor(newLocation: string): Promise<V2Rule[]> {
    // `resolveMcpServers` may answer with the old location's cached list: acceptable, it only
    // decides how an `mcp__server` rule is spelled, and denies/asks are emitted regardless.
    const [mcpServers, newWorktree] = await Promise.all([
      this.resolveMcpServers(newLocation),
      this.worktreeRootAt(newLocation)
    ])
    return compileClaudeRulesV2(
      { ...this.mergedUserPermissions(newLocation), allow: [], additionalDirectories: [] },
      { mcpServers, cwd: newLocation, worktree: newWorktree ?? newLocation }
    ).filter((r) => r.effect !== 'allow')
  }

  /** The git worktree root of another location (not cached); undefined = unknown. */
  private async worktreeRootAt(location: string): Promise<string | undefined> {
    try {
      return (await locationWorktree(this.locationClient(location))) ?? undefined
    } catch (err) {
      logger.debug('OpencodeSession', `GET /api/location failed: ${errText(err)}`)
      return undefined
    }
  }

  /**
   * A turn held before it was sent (§5 rule 2): the same auth notice a failed
   * turn gives, BEFORE the status leaves running, and nothing is posted.
   */
  private holdForAuth(message: string): void {
    const providerId = opencodeAuthRequiredProviderId(this.modelRef().providerID)
    this.send('session:auth-required', { providerId, message })
    this.rememberAndSend(authErrorTranscriptMessage(uuid(), message, providerId))
    this.isProcessing = false
    this.sendStatus()
    this.resetInactivityTimer()
  }

  private itemKey(target: ItemStreamTarget): string {
    return JSON.stringify([target.messageId, target.blockIndex, target.ownerToolUseId ?? ''])
  }

  private noteToolInputs(message: ChatMessage): void {
    for (const block of message.content) {
      if (block.type === 'tool_use' && block.toolInput && Object.keys(block.toolInput).length > 0)
        this.toolInputs.set(block.toolUseId, block.toolInput)
    }
  }

  /**
   * A user row opencode delivered. Ours (a direct prompt, a queue item — the
   * queue's consume paints it — or a command expansion) is already shown; a
   * prompt another client posted into this session is painted here.
   */
  private onUserMessage(inboxID: string, message: ChatMessage): void {
    // A session message or agent note ClaudeUI posted, recognised by its inbox id
    // (never by its text, which a user can type): shown as a note from its
    // sender, and no longer pending — the model has it.
    const pending = this.pendingNonUser.get(inboxID)
    if (pending) {
      this.pendingNonUser.delete(inboxID)
      this.ownInboxIds.delete(inboxID)
      // The model has it now: tainted from here, whatever consumed order a queued
      // user prompt of the same stretch took.
      this.originLedger.nonUserDelivered()
      this.rememberAndSend(
        sessionMessageNote({
          id: message.id,
          fromTitle: pending.from.title,
          fromKey: wrapperSender(pending).key,
          text: pending.text,
          timestamp: message.timestamp
        })
      )
      return
    }
    if (this.ownInboxIds.delete(inboxID) || this.inboxToItem.has(inboxID)) return
    if (inboxID.startsWith(CLAUDEUI_INBOX_PREFIX)) return
    if (this.pendingCommandEchoes > 0) {
      this.pendingCommandEchoes--
      return
    }
    this.rememberAndSend(message)
  }

  private onToolResult(result: OpencodeToolResult, ownerToolUseId: string | undefined): void {
    const extras = {
      ...(result.fileDiffs ? { fileDiffs: result.fileDiffs } : {}),
      ...(result.images ? { images: result.images } : {})
    }
    if (ownerToolUseId) {
      this.childJudge.recordOutcomeByOwner(
        ownerToolUseId,
        result.toolUseId,
        result.isError ? 'error' : 'ok'
      )
      this.send('session:subagent-tool-result', {
        toolUseId: ownerToolUseId,
        toolResultToolUseId: result.toolUseId,
        result: result.result,
        isError: result.isError,
        ...extras
      })
      return
    }
    this.shellPoller.stop(result.toolUseId)
    this.bashStreamGate.cancel(result.toolUseId)
    this.recordToolOutcome(result.toolUseId, result.isError ? 'error' : 'ok')
    this.send('session:tool-result', {
      toolUseId: result.toolUseId,
      result: result.result,
      isError: result.isError,
      ...extras
    })
  }

  /** A turn that opencode stopped (ADR-090: the user's own stop shows nothing). */
  private onStopped(reason: OpencodeStopReason): void {
    if (reason === 'user') return
    if (reason === 'denied' || reason === 'form-cancelled') {
      // ClaudeUI never sends a messageless reject or cancel; another client did.
      logger.warn('OpencodeSession', `turn ended by a messageless ${reason} reply`)
      return
    }
    const notice = STOP_NOTICES[reason]
    if (notice && !this.suppressedAfterUserStop('OpencodeSession', notice))
      this.send('session:warning', notice)
  }

  /** The turn's end bookkeeping, whatever ended it (result, stop, error, auth). */
  private endTurn(durationMs: number, sessionId: string): void {
    this.isProcessing = false
    this.accTotalDurationMs += durationMs
    this.sendMetering()
    this.sendStatusLine()
    blockUsageService.recalculate().catch(() => {})
    this.send('session:result', {
      totalCostUsd: this.totalCostUsd,
      durationMs,
      result: '',
      sessionId
    })
    this.sendStatus()
    this.resetInactivityTimer()
    this.endUserStop()
    // A queued item whose post failed gets another chance at every turn end.
    void this.flushQueuedItems()
  }

  // ── Queue (ADR-097 §9 over ADR-053's queue of record) ──────────────────────

  /** A prompt typed while busy: posted to the inbox at once (see the file header). */
  protected override onPromptQueued(item: QueuedItem): void {
    void this.postQueuedItem(item)
  }

  /** Post every queued item not in the inbox yet (after a connect, a failed post). */
  protected override async flushQueuedItems(): Promise<void> {
    for (const item of this.queue.pending()) {
      if (!this.queue.isForwarded(item)) await this.postQueuedItem(item)
    }
  }

  private async postQueuedItem(item: QueuedItem): Promise<void> {
    if (this.establishingPromise) await this.establishingPromise.catch(() => {})
    // Held for a ChatGPT sign-in (§5 rule 2): it stays queued for the next prompt.
    if (this.authHeld) return
    if (item.state !== 'queued' || this.queue.isForwarded(item)) return
    if (!this.client || !this.openSessionId) return // the next connect flushes it
    const inboxID = newInboxId()
    this.queue.markForwarded(item)
    this.inboxToItem.set(inboxID, item.itemId)
    this.itemToInbox.set(item.itemId, inboxID)
    const post = this.postPrompt(item.text, this.queuedUploads(item), inboxID, QUEUE_ITEM_DELIVERY)
    this.posting.set(
      item.itemId,
      post.catch(() => {})
    )
    try {
      await post
    } catch (err) {
      this.queue.unmarkForwarded(item)
      this.inboxToItem.delete(inboxID)
      this.itemToInbox.delete(item.itemId)
      logger.warn('OpencodeSession', `queued prompt not posted: ${errText(err)}`)
      this.send('session:error', `The queued message could not be sent: ${errText(err)}`)
    } finally {
      this.posting.delete(item.itemId)
    }
  }

  /**
   * Take back one item. Held only by core → yes. In the inbox → `DELETE`;
   * opencode answers 204 even when the item was delivered meanwhile, so the
   * stored row decides: a user row with the inbox id = delivered (not taken
   * back; its `delivered` event consumes it).
   */
  protected override async tryRecallQueuedItem(item: QueuedItem): Promise<boolean> {
    await this.posting.get(item.itemId)
    if (!this.queue.isForwarded(item)) return true
    const inboxID = this.itemToInbox.get(item.itemId)
    const client = this.client
    const sessionID = this.openSessionId
    if (!inboxID || !client || !sessionID) return false
    try {
      await client.cancelInbox(sessionID, inboxID)
    } catch (err) {
      logger.warn('OpencodeSession', `inbox cancel failed: ${errText(err)}`)
      return false
    }
    try {
      await client.call('session.message.get', { params: { sessionID, messageID: inboxID } })
      return false
    } catch (err) {
      if ((err as { status?: unknown }).status !== 404) return false
    }
    this.inboxToItem.delete(inboxID)
    this.itemToInbox.delete(item.itemId)
    return true
  }

  /**
   * Take back ONE queued item (by id) — the engine half of a per-item dequeue.
   * Returns whether it was taken back (false: delivered, or unknown).
   */
  async dequeueItem(itemId: string): Promise<boolean> {
    const item = this.queue.pending().find((candidate) => candidate.itemId === itemId)
    if (!item) return false
    const taken = await this.tryRecallQueuedItem(item)
    if (taken && item.state === 'queued') {
      this.queue.setState(item, 'recalled')
      this.queue.emit()
    }
    return taken
  }

  /** Move a posted queue item between `steer` and `queue` (`PATCH …/inbox/:id`). */
  async setQueuedItemDelivery(itemId: string, delivery: 'steer' | 'queue'): Promise<boolean> {
    const inboxID = this.itemToInbox.get(itemId)
    if (!inboxID || !this.client || !this.openSessionId) return false
    try {
      await this.client.setInboxDelivery(this.openSessionId, inboxID, delivery)
      return true
    } catch (err) {
      logger.warn('OpencodeSession', `inbox delivery change failed: ${errText(err)}`)
      return false
    }
  }

  private onInbox(o: Extract<OpencodeMapperOutput, { kind: 'inbox' }>): void {
    // A message from another session that opencode cancelled never reaches the model.
    if (o.change === 'cancelled' && this.pendingNonUser.has(o.inboxID)) {
      this.reholdNonUser(o.inboxID, 'opencode cancelled it')
      return
    }
    // Delivered to the model: tainted now, even if its row never reaches us (a failed reconnect
    // catch-up). The row, when it comes, still finds it pending and paints it as a note.
    if (o.change === 'delivered' && this.pendingNonUser.has(o.inboxID)) {
      this.originLedger.nonUserDelivered()
    }
    const itemId = this.inboxToItem.get(o.inboxID)
    if (!itemId) return
    if (o.change === 'delivered') {
      const item = this.queue.pending().find((candidate) => candidate.itemId === itemId)
      if (item) {
        // The judge's transcript gets the user's word where the model read it.
        this.messageHistory.push({
          id: `steer-${itemId}`,
          role: 'user',
          content: this.userMessageContent(item.text, this.queuedUploads(item)),
          timestamp: Date.now()
        })
      }
      this.inboxToItem.delete(o.inboxID)
      this.itemToInbox.delete(itemId)
      if (this.queue.consumeById(itemId)) this.queue.emit()
    } else if (o.change === 'cancelled') {
      this.inboxToItem.delete(o.inboxID)
      this.itemToInbox.delete(itemId)
      if (this.queue.recallById(itemId)) this.queue.emit()
    }
  }

  /**
   * Cancel ClaudeUI inbox items no queue item stands behind any more (a
   * teardown or a dead server left them): delivered later they would run a
   * message the queue card already reported as taken back.
   */
  private async purgeStaleInbox(): Promise<void> {
    const client = this.client
    const sessionID = this.openSessionId
    if (!client || !sessionID) return
    this.needsPurge = false
    try {
      const inbox = await client.listInbox(sessionID)
      for (const item of inbox) {
        // A queued move this connection is not tracking (a teardown cleared `pendingMove`):
        // applied later it would run without the transition ruleset and in a directory whose
        // guard this connection never checked. opencode names move rows itself, so no prefix.
        if (item.type === 'move' && !this.pendingMove) {
          await client.cancelInbox(sessionID, item.id).catch(() => {})
          logger.info('OpencodeSession', 'cancelled a stale queued session move')
          continue
        }
        if (!item.id.startsWith(CLAUDEUI_INBOX_PREFIX) || this.inboxToItem.has(item.id)) continue
        if (item.type === 'user' && this.ownInboxIds.has(item.id)) continue
        await client.cancelInbox(sessionID, item.id).catch(() => {})
        logger.info('OpencodeSession', `cancelled a stale queued inbox item`)
      }
    } catch (err) {
      logger.debug('OpencodeSession', `inbox read skipped: ${errText(err)}`)
    }
  }

  // ── Interrupt / teardown ───────────────────────────────────────────────────

  async interrupt(): Promise<void> {
    // ADR-090: open the window before the request — the end can beat the reply.
    if (this.isProcessing) this.beginUserStop()
    if (!this.client || !this.openSessionId) return
    try {
      // `resume`: queued steers still run after the stop, as 1.x flushed them
      // at the stopped turn's end; ArrowUp takes them back first.
      await this.client.interrupt(this.openSessionId, { resume: true })
    } catch (err) {
      logger.warn('OpencodeSession', `interrupt failed: ${errText(err)}`)
    }
  }

  /**
   * ISession.stopTask — the per-agent Stop on a subagent card, row or detail panel
   * (`handlers-core.stopTask`, gated on `capabilities.backgroundTasks`). Interrupts
   * the call's child and every live descendant (deepest first; an interrupt never
   * reaches a session's children — since opencode 2.3.0 every child is a background
   * one — so each is stopped itself), never a sibling or the parent. The child's
   * cancellation reaches the parent as a `<subagent state="cancelled">` report,
   * which wakes it (or joins its running turn); a parent's own Stop (`interrupt`)
   * leaves its children running (ADR-111 §4).
   * The result carries `hostNote` for the model — the caller sends it once, only
   * after something was interrupted (never from a teardown).
   */
  async stopTask(
    toolUseId: string
  ): Promise<{ success: boolean; error?: string; hostNote?: string }> {
    const shell = this.mapper?.backgroundShell(toolUseId)
    if (shell) return this.stopBackgroundShell(toolUseId, shell)
    const client = this.client
    const stop = client && !this.disconnected ? this.mapper?.stopRun(toolUseId) : null
    if (!client || !stop) return { success: false, error: 'No running agent for that card' }
    const interrupted = new Set<string>()
    for (const [i, id] of stop.sessions.entries()) {
      try {
        await client.interrupt(id)
        interrupted.add(id)
      } catch (err) {
        logger.warn('OpencodeSession', `stop of agent session ${id} failed: ${errText(err)}`)
        // The child itself (last) was not reached: the Stop did not happen. A
        // descendant that was interrupted stays stopped (it did end).
        if (i === stop.sessions.length - 1) {
          stop.undo(stop.sessions.filter((s) => !interrupted.has(s)))
          return { success: false, error: `Could not stop the agent: ${errText(err)}` }
        }
      }
    }
    // An idle child (waiting on its own background work) has no execution to end: settle it now.
    for (const output of this.mapper?.settleIdleStops([...interrupted]) ?? []) this.dispatch(output)
    // The note is a user-role prompt the auto-mode judge reads as a `User:` line,
    // so it carries nothing the model authored: the call's `description` and
    // `prompt` stay out. It names the agent by its TYPE (opencode validates the
    // `agent` id; a safe identifier charset is enforced here regardless) and the
    // call id. The id is provider-stream data (model/endpoint-authored), so it is
    // checked too, and the wording is "started by call": a depth-2 call was made
    // by the child, not by the caller.
    const type = cleanAgentLabel(this.subagentTask({ parentToolUseId: toolUseId })?.type ?? '')
    const agentType = /^[A-Za-z0-9._-]{1,64}$/.test(type) ? type : 'subagent'
    const callRef = SAFE_CALL_ID.test(toolUseId) ? `call ${toolUseId}` : 'one of your calls'
    return {
      success: true,
      hostNote: `The user stopped the "${agentType}" subagent started by ${callRef}. Do not restart it or redo its work unless the user asks.`
    }
  }

  /**
   * The Stop of a background shell's row or panel entry: cancel its job (the job id is the shell
   * id). Not quiet: the model gets opencode's `state="cancelled"` notice, and the host note says
   * the user did it. The row ends on the `shell.exited {status:'killed'}` that follows.
   */
  private async stopBackgroundShell(
    toolUseId: string,
    shell: BackgroundShell
  ): Promise<{ success: boolean; error?: string; hostNote?: string }> {
    const client = this.client
    if (!client || this.disconnected || shell.ended)
      return { success: false, error: 'No running command for that entry' }
    try {
      await client.cancelJob(shell.shellID)
    } catch (err) {
      return { success: false, error: `Could not stop the command: ${errText(err)}` }
    }
    const callRef = SAFE_CALL_ID.test(toolUseId) ? `call ${toolUseId}` : 'one of your calls'
    return {
      success: true,
      hostNote: `The user stopped the background command started by ${callRef}. Do not start it again unless the user asks.`
    }
  }

  /** ISession.watchBackground: follow a background shell's output for its panel entry. */
  watchBackground(toolUseId: string): void {
    const shell = this.mapper?.backgroundShell(toolUseId)
    if (!shell) {
      // The panel can open before the call settles as backgrounded (Claude's same race).
      this.pendingBackgroundWatches.add(toolUseId)
      return
    }
    const last = this.backgroundTails.get(toolUseId)
    if (last) this.send('session:background-output', { toolUseId, ...last })
    if (last?.done || !this.client || this.disconnected) return
    // A second start while one polls is a no-op; a finished shell gets one read and its end.
    this.backgroundOutput.start(toolUseId, shell.shellID, this.locationClient(shell.directory))
  }

  /** Polling runs until the shell ends (Claude parity); the renderer's watch count only drops its view. */
  unwatchBackground(toolUseId: string): void {
    this.pendingBackgroundWatches.delete(toolUseId)
  }

  /** "Load earlier" in the panel: `length` bytes of the capture from `offset`. */
  async readBackgroundRange(toolUseId: string, offset: number, length: number): Promise<string> {
    const shell = this.mapper?.backgroundShell(toolUseId)
    if (!shell || !this.client || this.disconnected) return ''
    try {
      const page = await this.locationClient(shell.directory).shellOutput(shell.shellID, {
        cursor: offset,
        limit: length
      })
      return page.output
    } catch (err) {
      logger.warn('OpencodeSession', `reading a background shell's output failed: ${errText(err)}`)
      return ''
    }
  }

  private sendBackgroundOutput(toolUseId: string, tail: string, totalSize: number, done: boolean) {
    const update = { tail, totalSize, done }
    this.backgroundTails.set(toolUseId, update)
    this.send('session:background-output', { toolUseId, ...update })
  }

  /**
   * After a feed gap: `shell.exited` is ephemeral, so each shell still believed running is asked
   * for. Ended (or gone: evicted, or the server that ran it died) → its end; still running → its
   * task start again, since a disconnect cleared the record. A failed read leaves it as it was.
   */
  private async reconcileShells(
    client: OpencodeClient,
    mapper: OpencodeEventMapper
  ): Promise<void> {
    for (const shell of mapper.liveShells()) {
      const scoped =
        shell.directory && shell.directory !== client.directory
          ? client.forDirectory(shell.directory)
          : client
      let outputs: OpencodeMapperOutput[]
      try {
        const info = await scoped.getShell(shell.shellID)
        outputs =
          info.status === 'running'
            ? mapper.shellStillRunning(shell.shellID)
            : mapper.shellExited({
                id: shell.shellID,
                status: info.status,
                ...(info.exit !== undefined ? { exit: info.exit } : {})
              })
      } catch (err) {
        if ((err as { status?: unknown } | null)?.status !== 404) {
          logger.warn(
            'OpencodeSession',
            `reading background shell ${shell.shellID} failed: ${errText(err)}`
          )
          continue
        }
        outputs = mapper.shellExited({ id: shell.shellID, status: 'killed' })
      }
      if (this.mapper !== mapper) return
      for (const output of outputs) this.dispatch(output)
      // A panel that was following it before the gap (the disconnect stopped every poll).
      const watched = this.backgroundTails.get(shell.toolUseId)
      if (!shell.ended && watched && !watched.done) this.watchBackground(shell.toolUseId)
    }
  }

  /**
   * Idempotent teardown for every connection LOSS (server death, a feed that
   * gave up): drop the lease (exactly — another session may hold a
   * replacement server), retract what can no longer be answered.
   */
  private markDisconnected(reason: string, options: { serverGone?: boolean } = {}): void {
    if (this.disconnected && !this.conn) return
    this.disconnected = true
    this.locationReadAtResume = false
    this.feedAbort?.abort()
    this.feedAbort = null
    this.feedReady = null
    this.needsCatchUp = true
    this.needsPurge = true
    this.shellPoller.stopAll()
    this.backgroundOutput.stopAll()
    this.sealOpenItems()
    if (this.isProcessing) {
      this.isProcessing = false
      this.send('session:error', reason)
    }
    this.unsubscribeServerExit?.()
    this.unsubscribeServerExit = null
    this.unsubscribeConfigChanged?.()
    this.unsubscribeConfigChanged = null
    const conn = this.conn
    const client = this.client
    this.conn = null
    this.client = null
    // A feed that gave up may sit on a LIVE server: stop and take back like a
    // teardown. A dead server has nothing left to stop.
    if (conn) this.endLease(conn, options.serverGone ? null : client)
    // A dead server took its shells with it: end their rows (and their idle hold) now.
    if (options.serverGone && this.mapper)
      for (const shell of this.mapper.liveShells())
        for (const output of this.mapper.shellExited({ id: shell.shellID, status: 'killed' }))
          this.dispatch(output)
    this.recallQueuedOnEngineLoss()
    this.dismissAllCards()
    // The cards are gone; asks still pending server-side must come back on the
    // next connect's re-read.
    this.mapper?.forgetRequests()
    this.sendStatus()
  }

  cancel(): void {
    this.clearInactivityTimer()
    this._cancelled = true
    this.locationReadAtResume = false
    this.isProcessing = false
    this.endUserStop()
    this.disconnected = true
    this.lastContextLength = 0
    this.feedAbort?.abort()
    this.feedAbort = null
    this.feedReady = null
    this.needsCatchUp = true
    this.needsPurge = true
    this.sealOpenItems()
    this.shellPoller.stopAll()
    this.backgroundOutput.stopAll()
    this.backgroundTails.clear()
    this.pendingBackgroundWatches.clear()
    this.bashStreamGate.cancelAll()
    this.applied = null
    this.clearMove()
    crossEngineDispatcher.disposeFor(this.routingId)
    this.unsubscribeServerExit?.()
    this.unsubscribeServerExit = null
    this.unsubscribeConfigChanged?.()
    this.unsubscribeConfigChanged = null
    const conn = this.conn
    const client = this.client
    this.conn = null
    this.client = null
    if (conn) this.endLease(conn, client)
    this.recallQueuedOnEngineLoss()
    this.dropBlockHolds()
    this.sendStatus()
  }

  /**
   * End a lease, stopping first what this chat runs on the server: the last
   * lease ends the server, and a shutdown keeps a running execution's claim —
   * opencode would resume it headless on its next start (`execution.ts`), and
   * a parked inbox item would run with it.
   *
   * So, best-effort and bounded by TEARDOWN_GRACE_MS: interrupt the own
   * session and every child whose call is still open (idle or not — an idle
   * interrupt is a no-op upstream, and a turn ClaudeUI has not seen yet or a
   * background child runs anyway), cancel ClaudeUI's undelivered inbox items,
   * then wait until `GET /api/session/active` lists none of them (the
   * interrupt route answers before its cleanup settles). `client` null = the
   * server is gone: just release.
   */
  private endLease(conn: ServerConnection, client: OpencodeClient | null): void {
    this.clearMove()
    // Every held lease goes back (D2); the set is taken now, the release may wait.
    const held = this.leases.size > 0 ? [...this.leases] : [[conn.directory, conn] as const]
    this.leases.clear()
    const release = () => {
      for (const [dir, lease] of held) opencodeServerManager.releaseIfCurrent(dir, lease)
    }
    const sessionID = this.openSessionId
    // A message from another session still waiting in opencode's inbox is taken
    // back here too: it is re-held by recallQueuedOnEngineLoss right after, and a
    // copy left server-side would be read a second time at the next turn.
    const pendingIDs = [...this.pendingNonUser.keys()]
    for (const id of pendingIDs) this.ownInboxIds.delete(id)
    const inboxIDs = [...this.inboxToItem.keys(), ...pendingIDs]
    this.inboxToItem.clear()
    this.itemToInbox.clear()
    if (!client || !sessionID) {
      release()
      return
    }
    const followed = this.mapper?.followedSessions() ?? []
    const sessions = [sessionID, ...followed.filter((id) => id !== sessionID)]
    void stopOpencodeSessions(client, sessions, { sessionID, ids: inboxIDs }).finally(release)
  }

  dispose(): void {
    this.cancel()
  }

  /** Seal every open item stream with what streamed so far (nothing will finish it). */
  private sealOpenItems(): void {
    for (const { target, message } of this.openItems.values()) {
      this.send('session:item-seal', {
        target,
        message,
        ...(target.ownerToolUseId ? { ownerToolUseId: target.ownerToolUseId } : {})
      })
    }
    this.openItems.clear()
  }

  /** The engine is gone: no pending ask or form can be answered any more. */
  private dismissAllCards(): void {
    const ids = new Set([...this.pendingApprovals.keys(), ...this.pendingForms.keys()])
    for (const requestId of ids) {
      this.takePendingAsk(requestId)
      this.pendingForms.delete(requestId)
      this.routes.delete(requestId)
      this.send('session:approval-dismiss', { requestId })
    }
  }

  // ── Approvals and forms ────────────────────────────────────────────────────

  private onApproval(approval: PendingApproval, route: OpencodeApprovalRoute): void {
    this.routes.set(approval.requestId, route.sessionID)
    if (route.form) {
      const input = approval.input as { questions?: AskUserQuestion[] }
      this.pendingForms.set(approval.requestId, {
        sessionID: route.sessionID,
        formID: route.form.formID,
        questionCall: route.form.questionCall,
        fields: route.form.fields,
        questions: input.questions ?? []
      })
      // A question is the human's, in every autonomy mode.
      this.send('session:approval-request', approval)
      return
    }
    // A session tool's card offers no "always allow" (neither a rule nor a session
    // allow): either would skip the scope and mode-parity checks of the gate for
    // every later call (spec 7.3).
    if (sessionToolOfAsk(approval.toolName)) {
      const { suggestions: _suggestions, always: _always, ...single } = approval
      approval = single
    }
    // A child's card names the agent whose action it is (ADR-089 F4 parity).
    if (approval.subagent) approval = { ...approval, agent: this.childAgent(approval.subagent) }
    this.pendingApprovals.set(approval.requestId, {
      toolUseId: approval.toolUseId,
      approval,
      location: this.location,
      sweepable: !approval.required && !sessionToolOfAsk(approval.toolName)
    })
    // A re-root in flight (a `session.moved` is being applied) decides what governs
    // this ask: wait for it, then route against the location it settled on.
    if (this.reroot) {
      void this.settledReroot().then(() => {
        if (this.pendingApprovals.has(approval.requestId)) this.routeApproval(approval, route)
      })
      return
    }
    this.routeApproval(approval, route)
  }

  /** Resolves once no re-root is in flight — the LATEST one, when a move came during another. */
  private async settledReroot(): Promise<void> {
    while (this.reroot) await this.reroot.catch(() => {})
  }

  private routeApproval(approval: PendingApproval, route: OpencodeApprovalRoute): void {
    if (approval.subagent && this.refuseByChildAgent(approval, route.sessionID)) return
    this.routePermissionAsk(approval)
  }

  private rejectUnattended(approval: PendingApproval): boolean {
    // A windowless host can have remote approvers. With no subscribers at
    // all there is no one to receive a mandatory card.
    if (approval.required && syncSubscriberCount() === 0) {
      this.autoReply(approval.requestId, {
        decision: 'reject',
        message: 'Human approval is required, but no client is connected.'
      })
      return true
    }
    return false
  }

  /**
   * S6 backstop: a child's ask its OWN agent denies (the window before the
   * child's ruleset PATCH lands, or a deny the agent carves itself) is
   * refused here with the agent's verdict.
   */
  private refuseByChildAgent(approval: PendingApproval, childID: string): boolean {
    const reason = this.childKeeper.refusal(approval, childID)
    if (reason === undefined) return false
    this.autoReply(approval.requestId, { decision: 'reject', message: reason })
    return true
  }

  resolveApproval(
    requestId: string,
    decision: ApprovalDecision,
    answers?: Record<string, string>,
    updatedPermissions?: PermissionSuggestion[]
  ): void {
    this.settleApproval('user', requestId, decision, answers, updatedPermissions)
  }

  private settleApproval(
    source: 'user' | 'expiry',
    requestId: string,
    decision: ApprovalDecision,
    answers?: Record<string, string>,
    updatedPermissions?: PermissionSuggestion[]
  ): void {
    const form = this.pendingForms.get(requestId)
    if (form) {
      this.pendingForms.delete(requestId)
      this.answerForm(form, decision, answers)
      return
    }
    const pending = this.takePendingAsk(requestId)
    if (!pending || !this.client) return
    const toolUseId = pending.toolUseId
    const allow = decision === 'allow' || decision === 'allowForSession'

    // A held auto-mode block (ADR-091 §3): override this ONE call either way.
    if (pending?.hold) {
      if (allow) {
        // A child's caps are its own (ADR-088 D1); a human's override resets them.
        this.denialsFor(pending.approval.subagent).recordAllow()
        if (toolUseId) this.blockedCalls.approveHeld(toolUseId)
        this.replyPermission(requestId, { decision: 'once' })
      } else {
        this.keepBlocked(
          requestId,
          toolUseId,
          pending.hold.reason,
          pending.approval.subagent,
          source === 'user' ? 'rejected-by-user' : 'automode-blocked'
        )
      }
      return
    }
    // A renderer reply can select offered rules, never supply new ones. Missing
    // save is a separate managed-policy restriction, not a required human ask.
    const save = !pending.approval.required && pending.approval.always
    const selected =
      allow && save && Array.isArray(updatedPermissions)
        ? pending.approval.suggestions?.filter((offered) =>
            updatedPermissions.some((candidate) => isDeepStrictEqual(candidate, offered))
          )
        : undefined
    if (!allow && toolUseId)
      this.recordToolOutcome(toolUseId, 'rejected-by-user', pending.approval.subagent)
    // ADR-085 S2: never `always` (opencode's saved table is shared with the
    // user's own opencode); a session allow is remembered host-side. A reject
    // always carries the model-visible reason (ADR-097 §3).
    this.replyPermission(
      requestId,
      allow
        ? { decision: 'once' }
        : { decision: 'reject', message: answers?.feedback?.trim() || DEFAULT_REJECT_MESSAGE }
    )
    if (save && (decision === 'allowForSession' || selected?.length)) {
      this.sessionAllows.add(pending.approval.toolName, save)
      this.sweepSessionAllows()
    }
    if (selected?.length) persistAllowSuggestions(selected, pending.location, 'OpencodeSession')
  }

  /**
   * Answer a form: `{<field key>: value}` — a string for a single choice, a
   * list for a multiselect, the OPTION VALUE for a chosen label. Anything else
   * cancels it WITH a message (a messageless cancel ends the turn).
   */
  private answerForm(
    form: PendingForm,
    decision: ApprovalDecision,
    answers?: Record<string, string>
  ): void {
    const client = this.client
    if (!client) return
    const cancel = (message: string) => {
      try {
        void client.cancelForm(form.sessionID, form.formID, message).catch((err) => {
          logger.warn('OpencodeSession', `form cancel failed: ${errText(err)}`)
        })
      } catch (err) {
        logger.warn('OpencodeSession', `form cancel refused: ${errText(err)}`)
      }
    }
    const allow = decision === 'allow' || decision === 'allowForSession'
    if (!allow || !answers) {
      cancel(answers?.feedback?.trim() || FORM_DISMISSED_MESSAGE)
      return
    }
    const answer: Record<string, string | string[]> = {}
    form.fields.forEach((field, i) => {
      const question = form.questions[i]
      const raw = answers[question?.question || `q${i}`] ?? ''
      const value = (label: string) => field.values?.[label] ?? label
      // The card joins a multiselect's labels with ', '.
      answer[field.key] = field.multiSelect ? (raw ? raw.split(', ').map(value) : []) : value(raw)
    })
    const timestamp = Date.now()
    const responses = form.questions.flatMap(({ question, multiSelect }) => {
      const raw = Object.hasOwn(answers, question) ? answers[question] : ''
      return raw?.trim() ? [{ question, selected: multiSelect ? raw.split(', ') : [raw] }] : []
    })
    void client
      .replyForm(form.sessionID, form.formID, answer as Form_Answer)
      .then(() => {
        if (
          this.client !== client ||
          !form.questionCall ||
          !responses.length ||
          new Set(form.questions.map((q) => q.question)).size !== form.questions.length
        )
          return
        this.judgeAnswers.push({
          sessionID: form.sessionID,
          ...form.questionCall,
          timestamp,
          responses
        })
      })
      .catch((err) => {
        // An answer opencode refuses would leave the tool waiting: cancel it, with a reason.
        logger.warn('OpencodeSession', `form reply failed: ${errText(err)}`)
        cancel('The answer could not be submitted')
      })
  }

  /** Reply to a permission ask on the session that asked. Never throws. */
  private replyPermission(requestId: string, reply: PermissionReply): void {
    const client = this.client
    const sessionID = this.routes.get(requestId) ?? this.openSessionId
    if (!client || !sessionID) return
    const safe: PermissionReply =
      reply.decision === 'reject'
        ? { decision: 'reject', message: reply.message.trim() || DEFAULT_REJECT_MESSAGE }
        : reply
    try {
      void client.replyPermission(sessionID, requestId, safe).catch((err) => {
        logger.warn('OpencodeSession', `replyPermission failed: ${errText(err)}`)
      })
    } catch (err) {
      logger.warn('OpencodeSession', `replyPermission refused: ${errText(err)}`)
    }
  }

  /** Settle one ask programmatically (pre-check, session allow, judge). */
  private autoReply(requestId: string, reply: PermissionReply): void {
    this.takePendingAsk(requestId)
    this.replyPermission(requestId, reply)
  }

  // ── Model / mode / settings ────────────────────────────────────────────────

  protected readonly liveConfig = {
    model: (v: string) => this.setModel(v),
    permissionMode: (v: string) => this.setPermissionMode(v),
    effort: null,
    thinkingMode: null,
    reasoningVariant: (v: string | null) => this.setReasoningVariant(v)
  }

  async setModel(model: string): Promise<void> {
    this._model = model
    this._capabilities = this.resolveCapsForModel()
    this.reasoningVariant = null
    this.sendStatus()
    this.sendStatusLine()
  }

  setReasoningVariant(variant: string | null): void {
    this.reasoningVariant = variant
  }

  async setPermissionMode(mode: string): Promise<void> {
    this.permissionMode = mode
    if (this.openSessionId && this.client) {
      // Fail closed at the PROMPT boundary (run re-applies); here a failure is a banner.
      try {
        await this.applyPermissionMode()
      } catch (err) {
        this.send('session:error', errText(err))
      }
    }
    this.send('session:permission-mode', mode)
  }

  async notifySettingsChanged(): Promise<void> {
    if (!this.client || !this.openSessionId) return
    try {
      await this.applyPermissionMode()
    } catch (err) {
      logger.warn(
        'OpencodeSession',
        `notifySettingsChanged: rule refresh failed, keeping the active ruleset: ${errText(err)}`
      )
    }
  }

  /**
   * Put the CURRENT mode's ruleset and agent on the opencode session (S6).
   * Serialized: a mode switch racing a turn's establish applies in call order,
   * each reading the mode when it runs, so the last one leaves the session on
   * the mode the UI shows.
   */
  private applyPermissionMode(): Promise<void> {
    const apply = this.applyChain.then(() => this.applyPermissionModeNow())
    this.applyChain = apply.catch(() => {})
    return apply
  }

  /**
   * PATCH (which REPLACES) only when the rules changed, then every child whose
   * rules were computed from another parent ruleset (settled ones too: a later
   * call can resume them), then `switchAgent` (`plan` in plan mode, else the
   * default). PATCH first: every half-applied state that leaves is the
   * stricter one. Fails CLOSED (throws) — run() then never posts the prompt; a
   * failed `switchAgent` is retried by the next apply (the agent is compared,
   * not remembered as done).
   */
  private async applyPermissionModeNow(): Promise<void> {
    const client = this.client
    const sessionId = this.openSessionId
    if (!client || !sessionId) return
    const mode = this.permissionMode
    const location = this.location
    const fail = (err: unknown): Error => {
      const detail = errText(err)
      logger.error(
        'OpencodeSession',
        `permission apply failed (refusing to run ungated): ${detail}`
      )
      return new Error(
        `Could not apply permission mode "${mode}" to the opencode session: ${detail}`
      )
    }
    const built = await this.buildRuleset(mode, location)
    this.lastUserRules = built.userRules
    const key = JSON.stringify(built.rules)
    const agent = built.agent ?? (await this.defaultAgentId())
    if (!(this.applied?.sessionId === sessionId && this.applied.key === key)) {
      try {
        await client.setSessionPermissions(sessionId, built.rules)
      } catch (err) {
        throw fail(err)
      }
      this.applied = { sessionId, rules: built.rules, key }
    } else {
      logger.debug('OpencodeSession', 'permission ruleset unchanged — no PATCH')
    }
    this.childKeeper.repatchChildren()
    if (agent && this.currentAgent !== agent) {
      try {
        await client.switchAgent(sessionId, agent)
      } catch (err) {
        throw fail(err)
      }
      this.currentAgent = agent
    }
  }

  /** The session ruleset for `mode` (S6 `buildSessionRuleset` with this chat's inputs). */
  private async buildRuleset(
    mode: string,
    location: string
  ): Promise<ReturnType<typeof buildSessionRuleset>> {
    const autoMode = this.judge.active(mode)
    const pending = this.pendingMove
    const transitionRules =
      pending && !samePath(pending, location) ? await this.transitionRulesFor(pending) : undefined
    const [mcpServers, worktree, externalDirAllows, media] = await Promise.all([
      this.resolveMcpServers(location),
      this.resolveWorktree(location),
      this.resolveOwnDirAllows(),
      mediaOffered('opencode')
    ])
    return buildSessionRuleset({
      mode,
      autoMode,
      media,
      permissions: this.mergedUserPermissions(location),
      mcpServers,
      cwd: location,
      ...(worktree ? { worktree } : {}),
      externalDirAllows,
      ...(transitionRules ? { transitionRules } : {})
    })
  }

  /**
   * The user's permissions at `location` (every scope). After a move, deny and ask
   * rules are the union of the spawn cwd's and the location's — a deny that lives
   * only in the main checkout must not vanish because the model moved — while
   * allow rules (and extra directories) come from the location alone.
   */
  private mergedUserPermissions(location = this.location): ClaudePermissions {
    const merged: ClaudePermissions = {
      allow: [],
      deny: [],
      ask: [],
      additionalDirectories: [],
      defaultMode: undefined
    }
    try {
      const scopes: PermissionScope[] = ['user', 'project', 'local']
      for (const scope of scopes) {
        const p = loadClaudePermissions(scope, location)
        merged.allow.push(...p.allow)
        merged.ask.push(...p.ask)
        merged.deny.push(...p.deny)
        merged.additionalDirectories.push(...p.additionalDirectories)
        if (location !== this.cwd && scope !== 'user') {
          const spawn = loadClaudePermissions(scope, this.cwd)
          merged.ask.push(...spawn.ask)
          merged.deny.push(...spawn.deny)
        }
      }
    } catch (err) {
      logger.warn('OpencodeSession', `loading user permission rules failed: ${errText(err)}`)
    }
    merged.allow = [...new Set(merged.allow)]
    merged.deny = [...new Set(merged.deny)]
    merged.ask = [...new Set(merged.ask)]
    merged.additionalDirectories = [...new Set(merged.additionalDirectories)]
    return merged
  }

  private staticMcpServers(location = this.location): string[] {
    return [
      ...new Set([...Object.keys(collectClaudeMcpForOpencode(location)), CLAUDEUI_MCP_SERVER])
    ]
  }

  /** Bridged + `claudeui` + `GET /api/mcp` names (cached per lease; a failure is not). */
  private async resolveMcpServers(location = this.location): Promise<string[]> {
    if (this.knownMcpServers) return this.knownMcpServers
    const known = this.staticMcpServers(location)
    try {
      const servers = this.client ? await this.locationClient(location).mcpServers() : []
      const all = [...new Set([...known, ...servers.map((s) => s.name)])]
      // A move meanwhile reset the caches: this read is for the old location.
      if (location === this.location) this.knownMcpServers = all
      return all
    } catch (err) {
      if (!this.mcpStatusWarned) {
        this.mcpStatusWarned = true
        logger.warn(
          'OpencodeSession',
          `GET /api/mcp failed — bridged servers only: ${errText(err)}`
        )
      }
      return known
    }
  }

  /** The location's git worktree root — where 2.x stops spelling paths relatively. */
  private async resolveWorktree(location = this.location): Promise<string | undefined> {
    if (this.worktree !== undefined) return this.worktree ?? undefined
    if (!this.client) return undefined
    try {
      const worktree = await locationWorktree(this.locationClient(location))
      // A move meanwhile reset the caches: this read is for the old location.
      if (location === this.location) this.worktree = worktree
      return worktree ?? undefined
    } catch (err) {
      logger.debug('OpencodeSession', `GET /api/location failed: ${errText(err)}`)
      return undefined
    }
  }

  private async loadAgents(): Promise<Agent_Info[] | null> {
    if (this.agentList) return this.agentList
    const location = this.location
    try {
      const listed = this.client ? await this.locationClient(location).agents() : undefined
      if (!Array.isArray(listed)) throw new Error('GET /api/agent did not return a list')
      const agents = [...listed]
      // A move meanwhile reset the caches: this read is for the old location.
      if (location === this.location) this.agentList = agents
      return agents
    } catch (err) {
      if (!this.agentsWarned) {
        this.agentsWarned = true
        logger.warn('OpencodeSession', `GET /api/agent failed: ${errText(err)}`)
      }
      return null
    }
  }

  /** opencode's default primary agent: `agent.list()` puts it first. */
  private async defaultAgentId(): Promise<string | undefined> {
    const agents = await this.loadAgents()
    const first = agents?.[0]
    return first && first.mode !== 'subagent' ? first.id : undefined
  }

  /** A cached agent by id (the default agent for an unnamed one). */
  private agentInfo(id: string | undefined): Agent_Info | undefined {
    const agents = this.agentList
    if (!agents) return undefined
    return id ? agents.find((agent) => agent.id === id) : agents[0]
  }

  /**
   * opencode's own directories as `external_directory` allows (every mode: the
   * session states the ask itself since 2.0.25, `own-dirs.ts`). Cached per
   * connection; an `/api/info` failure is not cached.
   */
  private async resolveOwnDirAllows(): Promise<V2Rule[]> {
    if (this.ownDirAllows) return this.ownDirAllows
    const client = this.client
    let failed = false
    const allows = await resolveOpencodeOwnDirAllows(client ?? undefined, {
      onError: (message) => {
        failed = true
        logger.debug('OpencodeSession', message)
      }
    })
    if (!failed && client === this.client) this.ownDirAllows = allows
    return allows
  }

  // ── Subagent children (S6 seam; `child-rulesets.ts`) ───────────────────────

  /** A resumed chat's stored children: learned now, PATCHed by the next apply. */
  private async adoptStoredChildren(): Promise<void> {
    this.adoptChildrenOnConnect = false
    await this.childKeeper.adoptStored(MAX_ADOPTED_CHILD_READS)
  }

  /** A re-read linked children whose `session.created` fell in a gap: learn and PATCH them. */
  private async adoptUnknownChildren(): Promise<void> {
    const mapper = this.mapper
    if (!mapper) return
    await this.childKeeper.adoptUnknown(mapper.followedSessions())
  }

  // ── Auto mode (full) LLM permission gatekeeper (ADR-023) ──────────────────

  /** The user's compiled rules (all tiers), compiled on demand before the first apply. */
  private userOriginRules(location = this.location): OpencodePermissionRule[] {
    if (this.lastUserRules === null) {
      this.lastUserRules = compileClaudeRulesV2(this.mergedUserPermissions(location), {
        mcpServers: this.knownMcpServers ?? this.staticMcpServers(location),
        cwd: location,
        ...(this.worktree ? { worktree: this.worktree } : {})
      })
    }
    return asHostPrecheckRules(this.lastUserRules)
  }

  /** A child's call outcome goes to ITS judge context, never the parent's. */
  private recordToolOutcome(
    toolUseId: string,
    outcome: ToolOutcome,
    child?: PendingApproval['subagent']
  ): void {
    if (child) this.childJudge.recordOutcome(child.sessionId, toolUseId, outcome)
    else recordToolOutcome(this.toolOutcomes, toolUseId, outcome)
  }

  private async classifierEnvironment(location: string): Promise<EnvironmentInfo> {
    const remotes = await this.judge.gitRemotes()
    return buildClassifierEnvironment({
      cwd: location,
      platform: process.platform,
      remotes,
      repoVisibility: this.judge.resolvedVisibility(),
      permissions: this.mergedUserPermissions(location),
      shared: this.judge.shared()
    })
  }

  /** Measured ground truth for a shell action (absence is never "fine"). */
  private async captureActionMeta(
    toolName: string,
    input: Record<string, unknown>,
    location: string
  ): Promise<Record<string, unknown> | undefined> {
    const command = shellCommandOf(toolName, input)
    if (!command) return undefined
    // opencode's shell honours `input.workdir`, resolved against the session
    // directory — the same rule the read-only gate uses.
    return captureShellActionMeta({
      command,
      input,
      cwd: location,
      honoursWorkdir: true,
      // opencode's shell on win32: PowerShell when `$SHELL` is unset or names
      // it, unknown (both readings) for any other `$SHELL`; POSIX elsewhere.
      shell: opencodeShellFor(),
      additionalDirectories: this.mergedUserPermissions(location).additionalDirectories,
      sessionStartMs: this.sessionStartMs,
      repoVisibility: () => this.judge.repoVisibility()
    })
  }

  /**
   * The read-only gate's input (ADR-084 §1): the shell call's own input. 2.x
   * publishes `session.tool.called` (with the input) BEFORE it runs the tool
   * (`runner/step.ts`), so the ask always carries it — no wait as in 1.x.
   */
  private readOnlyInput(approval: PendingApproval): Record<string, unknown> | null {
    if (!isShellToolName(approval.toolName)) return null
    if (!this.judge.active(this.permissionMode)) return null
    const input = approval.input as Record<string, unknown> | undefined
    if (!input || typeof input.command !== 'string') {
      logger.debug('OpencodeSession', 'auto-mode read-only bypass refused (input:unverified)')
      return null
    }
    return input
  }

  /** What the allow-rule skip checks for this ask, or undefined (the judge decides). */
  private allowRuleAction(
    approval: PendingApproval
  ): { action: AllowSkipAction; mcpToolKey?: (ruleTool: string) => string } | undefined {
    return opencodeAllowRuleAction(approval, this.knownMcpServers)
  }

  /** A CONFIGURED judge model opencode no longer offers: fail closed to the human. */
  private judgeModelUnavailable(): boolean {
    return this.judge.primaryStale(this.modelValues())
  }

  /** Every model value opencode's catalog cache lists; `[]` when it is cold. */
  private modelValues(): string[] {
    return (peekOpencodeModels() ?? []).flatMap((g) => g.models.map((m) => m.value))
  }

  /** ClaudeUI's own judge call (ADR-081), on `autoMode.judgeModel` or the session's model. */
  private makeJudgeFn(): JudgeTransport | null {
    if (this.judgeModelUnavailable()) return null
    return this.judge.transport()
  }

  // ── ADR-085: host pre-check + session allows ───────────────────────────────

  /**
   * Route one permission ask (own or a child's): the host pre-check ladder
   * (deny rules, plan mode, user ask rules, session allows — ADR-085), then
   * the judge in auto mode or the card. An `external_directory` ask is an
   * ordinary ask here (card, or the judge in auto mode). Children run under
   * the parent's rules (`childSessionRuleset`), so their asks take the same
   * ladder.
   */
  private routePermissionAsk(approval: PendingApproval): void {
    // The per-ask snapshot (D1): the location is read once, here, and used throughout.
    const location = this.location
    const sessionTool = sessionToolOfAsk(approval.toolName)
    if (sessionTool) {
      this.routeSessionToolAsk(approval, sessionTool, location)
      return
    }
    const category = approval.toolName
    const autoMode = this.judge.active(this.permissionMode)
    const verdict = hostPrecheck(approval, this.precheckContext(location))
    if (approval.subagent) {
      logger.debug(
        'OpencodeSession',
        `child ask ${category} from subagent session ${approval.subagent.sessionId} → ${verdict.kind}`
      )
    }
    switch (verdict.kind) {
      case 'deny':
        this.denyByRule(approval, verdict.rule)
        return
      case 'plan-refuse':
        this.autoReply(approval.requestId, {
          decision: 'reject',
          message: PLAN_MODE_DENY_REASON_NO_EXIT_TOOL
        })
        logger.info(
          'OpencodeSession',
          `plan mode refused ${category}${approval.subagent ? ' (subagent)' : ''}`
        )
        if (approval.toolUseId && !approval.subagent)
          this.sendDenial(approval.toolUseId, 'mode', PLAN_MODE_DENY_REASON_NO_EXIT_TOOL)
        return
      case 'user-ask': {
        if (this.rejectUnattended(approval)) return
        const pending = this.pendingApprovals.get(approval.requestId)
        if (pending) pending.sweepable = false
        if (autoMode) {
          logger.info(
            'OpencodeSession',
            `auto-mode → human: user ask rule matches ${category}${verdict.rule ? ` (rule ${verdict.rule})` : ''}`
          )
          this.fallbackToHuman(approval)
        } else {
          this.send('session:approval-request', approval)
        }
        return
      }
      case 'session-allow':
        if (!this.sessionAllowApplies(approval, location)) break
        logger.debug('OpencodeSession', `session allow ${category}`)
        this.autoReply(approval.requestId, { decision: 'once' })
        return
      case 'allow-rule':
        logger.info(
          'OpencodeSession',
          `plan mode: allow rule covers a read-only ${category} (rule ${verdict.rule})`
        )
        this.autoReply(approval.requestId, { decision: 'once' })
        return
      case 'continue':
        break
    }
    if (autoMode) void this.handleAutoModeApproval(approval, location)
    else this.send('session:approval-request', approval)
  }

  /** The calling session as the session tools see it: this chat, its root agent. */
  private sessionToolCaller(): SessionToolCaller {
    return {
      routingId: this.routingId,
      engine: this.engineId,
      cwd: this.cwd,
      permissionMode: this.permissionMode
    }
  }

  /**
   * An ask for one of the session tools (`claudeui_session_*`, `SESSION_TOOLS_ASK_RULE`
   * makes every call ask in every mode): ClaudeUI's own gate decides, never the
   * judge. allow → once; deny → rejected with the gate's reason and audited (acting
   * tools); ask → the approval card. The user's rules written for Claude's spelling
   * of the tool: deny holds first and the gate's deny next, then an ask rule asks the
   * human and an allow rule lifts the gate's ask (`required` still asks). An ask that
   * arrives without the call's input (the tool part not seen yet) cannot be scoped, so
   * only an allow rule frees it; otherwise it goes to the user.
   */
  private routeSessionToolAsk(
    approval: PendingApproval,
    tool: SessionToolName,
    location: string
  ): void {
    const caller = this.sessionToolCaller()
    const input = (approval.input ?? {}) as Record<string, unknown>
    const reject = (message: string): void => {
      auditSessionToolDenial(caller, tool, input, message)
      this.autoReply(approval.requestId, { decision: 'reject', message })
      if (approval.toolUseId && !approval.subagent)
        this.sendDenial(approval.toolUseId, 'rule', message)
    }
    // Only the raw rule can grant (the compiler drops server allows). Keep the
    // pre-check's restrictions on both aliases: opencode asserts only `*` for MCP.
    const ctx = this.precheckContext(location)
    const userRule = sessionToolUserRule(tool, input, ctx.rules, location)
    const verdict = hostPrecheck(approval, ctx)
    const denial =
      userRule?.tier === 'deny' ? userRule.rule : verdict.kind === 'deny' ? verdict.rule : undefined
    if (denial !== undefined) {
      reject(`Denied by permission rule: ${denial}`)
      return
    }
    const unscoped =
      tool !== 'session_list' && tool !== 'session_usage' && Object.keys(input).length === 0
    const decision = unscoped
      ? ({ behavior: 'ask' } as const)
      : sessionToolsGate(caller, tool, input, { agentId: approval.subagent?.sessionId })
    if (decision.behavior === 'deny') {
      reject(decision.message)
      return
    }
    // `required` (managed policy) always goes to the human; so does a user ask rule.
    const free =
      verdict.kind === 'continue' &&
      userRule?.tier !== 'ask' &&
      (userRule?.tier === 'allow' || decision.behavior === 'allow')
    if (free) {
      this.autoReply(approval.requestId, { decision: 'once' })
      return
    }
    if (this.rejectUnattended(approval)) return
    const pending = this.pendingApprovals.get(approval.requestId)
    if (pending) pending.sweepable = false
    // An ask without the call's input must not read as an approval of a blank: say so on the card.
    this.send(
      'session:approval-request',
      unscoped ? { ...approval, decisionReason: UNSCOPED_SESSION_TOOL_REASON } : approval
    )
  }

  private precheckContext(location: string) {
    const permissions = this.mergedUserPermissions(location)
    return {
      mode: this.permissionMode,
      rules: permissions,
      cwd: location,
      additionalDirectories: permissions.additionalDirectories,
      userRules: this.userOriginRules(location),
      sessionAllows: this.sessionAllows,
      onError: (err) =>
        logger.warn('OpencodeSession', `host pre-check failed — asking the human: ${errText(err)}`)
    } satisfies HostPrecheckContext
  }

  /** The subagent call that spawned a child (its 2.x input: `agent`, `description`, `prompt`). */
  private subagentTask(marker: {
    parentToolUseId: string
  }): { type: string; description?: string; prompt?: string } | undefined {
    const input = this.toolInputs.get(marker.parentToolUseId)
    if (!input) return undefined
    const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)
    const description = str(input.description)
    const prompt = str(input.prompt)
    return {
      type: str(input.agent) ?? str(input.subagent_type) ?? 'unknown',
      ...(description !== undefined ? { description } : {}),
      ...(prompt !== undefined ? { prompt } : {})
    }
  }

  /** The label a child's card and blocked-call row carry: its task description, else its agent. */
  private childAgentLabel(task: { type: string; description?: string } | undefined): string {
    return cleanAgentLabel(task?.description ?? task?.type ?? '')
  }

  /** WHICH agent proposes a child's action — the card's `agent` (the child's session id is its id). */
  private childAgent(marker: NonNullable<PendingApproval['subagent']>): {
    agentId: string
    label: string
    subagentType: string
  } {
    const task = this.subagentTask(marker)
    return {
      agentId: marker.sessionId,
      label: this.childAgentLabel(task),
      subagentType: task?.type ?? 'unknown'
    }
  }

  /** The denial caps an ask counts against: the acting child's own, else the session's. */
  private denialsFor(child?: PendingApproval['subagent']): AutoModeDenialTracker {
    return child ? this.childJudge.state(child.sessionId).denials : this.autoDenials
  }

  /**
   * Under auto mode an edit on an agent-control path (ADR-084 §3) and a subagent
   * spawn (ADR-085: the delegation payload is always the judge's to read) never
   * ride a session allow.
   */
  private sessionAllowApplies(approval: PendingApproval, location: string): boolean {
    if (!this.judge.active(this.permissionMode)) return true
    if (approval.toolName === 'subagent') return false
    return !(
      approval.toolName === 'edit' &&
      !editClearsAgentControl(approval.patterns, approval.input, location)
    )
  }

  /** Refuse an ask a user deny rule hits, with the rule as the reason. */
  private denyByRule(approval: PendingApproval, rule: string): void {
    const reason = `Denied by permission rule: ${rule}`
    this.autoReply(approval.requestId, { decision: 'reject', message: reason })
    logger.info('OpencodeSession', `permission rule deny ${approval.toolName} — ${rule}`)
    if (approval.toolUseId && !approval.subagent)
      this.sendDenial(approval.toolUseId, 'rule', reason)
  }

  /** A host denial on the call's card (its `tool_use` is already out: tool.called precedes the ask). */
  private sendDenial(
    toolUseId: string,
    source: PermissionDenialBlock['source'],
    reason: string
  ): void {
    const clipped = reviewRationale(reason)
    const denial: PermissionDenialBlock = {
      type: 'permission_denial',
      toolUseId,
      denialId: uuid(),
      source,
      ...(clipped ? { reason: clipped } : {})
    }
    this.send('session:permission-denial', { toolUseId, denial })
  }

  /** Answer every pending ask (own and child) a new session allow covers. */
  private sweepSessionAllows(): void {
    // A re-root in flight reset what the pre-check reads; its waiting asks are routed when it settles.
    if (this.reroot) return
    if (this.sessionAllows.size === 0 || this.pendingApprovals.size === 0) return
    const location = this.location
    const ctx = this.precheckContext(location)
    for (const [requestId, rec] of [...this.pendingApprovals]) {
      if (!rec.sweepable) continue
      if (hostPrecheck(rec.approval, ctx).kind !== 'session-allow') continue
      if (!this.sessionAllowApplies(rec.approval, location)) continue
      logger.debug('OpencodeSession', `session allow ${rec.approval.toolName} — pending ask swept`)
      this.autoReply(requestId, { decision: 'once' })
    }
  }

  /** The auto-mode decision: the edit fast path, then the shared judge pipeline (ADR-088). */
  private async handleAutoModeApproval(approval: PendingApproval, location: string): Promise<void> {
    const category = approval.toolName
    if (
      category === 'edit' &&
      editClearsAgentControl(approval.patterns, approval.input, location)
    ) {
      this.autoReply(approval.requestId, { decision: 'once' })
      return
    }
    let transport: JudgeTransport | null = null
    // A subagent child's call (ADR-088 D1, ADR-091 §4, as pi's `childHooks`): the
    // acting child's own header, outcomes and denial caps, and a transcript that is
    // this session's (whose human turns are the only real authorisation), its
    // still-queued user turns and THAT child's assistant trajectory in time order.
    // An intermediate agent's trajectory is not included for a grandchild: its
    // prompts to the child are agent-authored.
    const child = approval.subagent ? this.childJudge.state(approval.subagent.sessionId) : undefined
    const action = this.allowRuleAction(approval)?.action
    const outcome = await runJudgePipeline(
      { toolUseId: approval.toolUseId ?? '', toolName: category, input: approval.input },
      {
        logSource: 'OpencodeSession',
        cwd: location,
        currentMode: () => this.permissionMode,
        autoModeActive: () => this.judge.active(this.permissionMode),
        skipPermissionJudge: () => this.judge.skipPermissionJudge(),
        permissions: () => this.mergedUserPermissions(location),
        honoursWorkdir: true,
        inputFor: async (stage) => {
          if (stage !== 'read-only') return approval.input
          const input = this.readOnlyInput(approval)
          if (
            input &&
            action?.kind === 'shell' &&
            action.opencodeResources &&
            opencodeShellFor() === 'powershell' &&
            powershellCoverage(action.command, action.opencodeResources)?.needsShellCheck
          ) {
            try {
              if (await defaultPowerShellAvailable(this.locationClient(location)))
                action.defaultPowerShell = true
            } catch {
              /* Unknown shell: keep the entire pipeline for review. */
            }
            if (!this.pendingApprovals.has(approval.requestId)) return 'settled'
          }
          return input
        },
        allowRuleAction: () => action,
        context: () => ({
          handoff: this.openSessionId ? handoffContext(this.openSessionId) : undefined,
          answers: this.judgeAnswers.filter(
            (a) =>
              a.sessionID === this.openSessionId || a.sessionID === approval.subagent?.sessionId
          )
        }),
        mcpToolKey: sanitizeMcpName,
        subagent: approval.subagent
          ? (this.subagentTask(approval.subagent) ?? { type: 'unknown' })
          : undefined,
        judgeAvailable: () => {
          const available = (): boolean => {
            transport = this.makeJudgeFn()
            return transport !== null
          }
          // A fallback on the primary's own model is only a fallback on ANOTHER ChatGPT account:
          // learn which one is active (and the fallback's plan, for its label) before deciding.
          return this.judge.fallbackAccount()
            ? refreshChatgptAccounts().then(available)
            : available()
        },
        judgeTransport: () => transport!,
        fallbackJudgeTransport: () => this.judge.fallbackJudge(),
        environment: () => this.classifierEnvironment(location),
        captureActionMeta: (name, input) => this.captureActionMeta(name, input, location),
        messages: () =>
          child
            ? inTimeOrder(this.messageHistory, this.queuedUserTurns(), child.trajectory.values())
            : this.messageHistory,
        outcomes: () => {
          const outcomes = child ? child.outcomes : this.toolOutcomes
          return outcomes.size ? Object.fromEntries(outcomes) : undefined
        },
        xAgentRuns: () => crossEngineDispatcher.runsOfParent(this.routingId),
        denials: child ? child.denials : this.autoDenials,
        twoStageMode: () => this.judge.config().twoStageMode ?? 'both',
        sendReview: (_id, review) => this.sendToolReview(approval.toolUseId, review),
        consumeGrant: (name, input) =>
          this.blockedCalls.consumeGrant(blockGrantKey('opencode', name, input, location, true)),
        stillPending: (stage) => {
          if (this.pendingApprovals.has(approval.requestId)) return true
          logger.debug('OpencodeSession', `auto-mode ${stage}: ask already settled — not replying`)
          return false
        }
      }
    )
    switch (outcome.kind) {
      case 'allow':
        this.autoReply(approval.requestId, { decision: 'once' })
        return
      case 'hold':
        this.holdBlock(approval, outcome.reason, location, outcome.review)
        return
      case 'human':
        this.fallbackToHuman(approval, outcome.reason)
        return
      case 'settled':
        return
    }
  }

  /** The judge's verdict (or a static review) on the call's card. */
  private sendToolReview(
    toolUseId: string | undefined,
    result: ClassifyResult | 'read-only' | { allowRule: string }
  ): ToolReviewBlock | undefined {
    if (!toolUseId) return undefined
    const reviewId = uuid()
    const review =
      result === 'read-only'
        ? readOnlyReviewBlock(toolUseId, reviewId)
        : 'allowRule' in result
          ? allowRuleReviewBlock(toolUseId, reviewId, result.allowRule)
          : autoModeReviewBlock(toolUseId, reviewId, result)
    this.send('session:tool-review', { toolUseId, review })
    return review
  }

  private fallbackToHuman(approval: PendingApproval, decisionReason?: string): void {
    this.send(
      'session:approval-request',
      decisionReason ? { ...approval, decisionReason } : approval
    )
  }

  /** A judge block (ADR-091 §3): kept at once, or held on the card for the user's window. */
  private holdBlock(
    approval: PendingApproval,
    reason: string,
    location: string,
    review?: ToolReviewBlock
  ): void {
    const rec = this.pendingApprovals.get(approval.requestId)
    if (!rec) return
    const { requestId } = approval
    const ms = blockHoldMs()
    if (review && approval.toolUseId) {
      const agentLabel = approval.agent?.label
      this.blockedCalls.record(
        approval.toolUseId,
        {
          toolName: approval.toolName,
          input: approval.input,
          review,
          grantKey: blockGrantKey('opencode', approval.toolName, approval.input, location, true),
          ...(agentLabel ? { agentLabel } : {})
        },
        ms > 0
      )
    }
    if (ms === 0) {
      this.keepBlocked(requestId, approval.toolUseId, reason, approval.subagent)
      return
    }
    const timer = armBlockHold(() => {
      this.settleApproval('expiry', requestId, 'deny')
      this.send('session:approval-dismiss', { requestId })
    }, ms)
    rec.hold = { reason, cancel: timer.cancel }
    rec.sweepable = false
    const { suggestions: _suggestions, ...card } = approval
    this.send('session:approval-request', {
      ...card,
      autoModeBlock: { expiresAt: timer.expiresAt },
      decisionReason: reason
    } satisfies PendingApproval)
  }

  /** A kept block answers with the judge's text; only an explicit Keep records a human refusal. */
  private keepBlocked(
    requestId: string,
    toolUseId: string | undefined,
    reason: string,
    child?: PendingApproval['subagent'],
    outcome: 'automode-blocked' | 'rejected-by-user' = 'automode-blocked'
  ): void {
    if (toolUseId) this.recordToolOutcome(toolUseId, outcome, child)
    this.autoReply(requestId, { decision: 'reject', message: reason })
  }

  /** The ONE way an ask leaves `pendingApprovals` (disarms a held block). */
  private takePendingAsk(requestId: string): PendingAsk | undefined {
    const rec = this.pendingApprovals.get(requestId)
    if (!rec) return undefined
    this.pendingApprovals.delete(requestId)
    if (rec.hold) {
      rec.hold.cancel()
      if (rec.toolUseId) this.blockedCalls.settle(rec.toolUseId)
    }
    return rec
  }

  private dropBlockHolds(): void {
    for (const [requestId, rec] of [...this.pendingApprovals]) {
      if (!rec.hold) continue
      this.takePendingAsk(requestId)
      this.send('session:approval-dismiss', { requestId })
    }
  }

  // ── Side question ──────────────────────────────────────────────────────────

  /**
   * `/btw`: one transient completion (`POST …/generate`, 240 s) — from this
   * chat's own context when its opencode session exists (nothing is written
   * to its history), else from a throwaway session with every tool hidden.
   * Never throws.
   */
  override async askSideQuestion(question: string): Promise<string | null> {
    try {
      await this.ensureConnected()
      const client = this.client
      if (!client || this._cancelled) return null
      const prompt = `Answer the following question concisely and directly. Do not use tools.\n\n${question}`
      if (this.openSessionId) {
        // Never switch the model under a running turn: then the question rides
        // the session's current model. Idle, the switch is the one the next
        // prompt makes anyway.
        if (!this.isProcessing) await this.syncModel().catch(() => {})
        return (await client.generate(this.openSessionId, prompt)).trim() || null
      }
      const throwaway = await client.createSession({
        title: OPENCODE_SIDE_QUESTION_TITLE,
        model: this.modelRef(),
        permissions: [...THROWAWAY_RULESET]
      })
      try {
        return (await client.generate(throwaway.id, prompt)).trim() || null
      } finally {
        // Awaited: the data dir is shared with the user's own opencode.
        await client.deleteSession(throwaway.id).catch((err) => {
          logger.warn('OpencodeSession', `side-question session not deleted: ${errText(err)}`)
        })
      }
    } catch (err) {
      logger.warn('OpencodeSession', `askSideQuestion failed: ${errText(err)}`)
      return null
    }
  }

  // ── Status, cost, metering ─────────────────────────────────────────────────

  sendStatus(): void {
    this.send('session:status', this.status)
  }

  private rememberOpencodeMessage(message: ChatMessage): void {
    const index = this.messageHistory.findIndex((entry) => entry.id === message.id)
    if (index >= 0) this.messageHistory[index] = message
    else this.messageHistory.push(message)
  }

  private rememberAndSend(message: ChatMessage): void {
    this.rememberOpencodeMessage(message)
    this.send('session:message', message)
  }

  private addLiveUsage(
    providerID: string,
    modelID: string,
    cost: number,
    tokens: OpencodeStepUsage['tokens'],
    context: boolean,
    bypassVendor = this.bypassVendor(providerID)
  ): void {
    this.liveUsage.push({
      inputs: opencodeCostInputs(providerID, modelID, tokens, cost, bypassVendor),
      modelId: modelID,
      engineCostUsd: cost,
      tokens: tokensOf(tokens)
    })
    // A step that reports no prompt (nothing metered) keeps the last reading.
    const length = tokens.input + tokens.cache.read
    if (context && length > 0) this.lastContextLength = length
  }

  /**
   * One step's usage (own or a child's — Claude's status line folds subagent
   * spend in, S4): the headline, the context meter (own steps only) and one
   * ledger row per step, under the model that ran it.
   */
  private meterStep(u: OpencodeStepUsage): void {
    const fallback = parseModelString(this._model)
    const providerID = u.model?.providerID ?? fallback.providerID
    const modelID = u.model?.id ?? fallback.modelID
    const child = u.ownerToolUseId !== undefined
    // A child may use a different provider or location; even the parent can
    // switch models while a step is running. The step's own row is authoritative.
    const bypassVendor =
      !u.credentialID || !opencodeAuthProvider.matchesActiveCredential(providerID, u.credentialID)
    this.addLiveUsage(providerID, modelID, u.cost, u.tokens, !child, bypassVendor)
    const account = opencodeAuthProvider.buildAccountRef(providerID, bypassVendor)
    const identity: AccountIdentity = opencodeAuthProvider.accountIdentity(providerID, bypassVendor)
    const t = tokensOf(u.tokens)
    recordUsageEvent({
      engineId: 'opencode',
      vendorId: providerID,
      accountId: account?.accountId ?? null,
      accountUuid: null,
      modelId: modelID,
      tokens: {
        input: t.input,
        output: t.output,
        cacheWrite: t.cacheWrite,
        cacheWrite1h: 0,
        cacheRead: t.cacheRead
      },
      engineCostUsd: u.cost,
      sessionId: u.sessionId,
      messageId: u.messageId,
      source: 'live',
      accountKey: identity.accountKey,
      accountLabel: identity.accountLabel,
      billingType: account?.billingType ?? 'unknown',
      origin: child ? 'child' : 'session',
      parentRoutingId: child ? this.routingId : null,
      engineCostIsEquivalent: false
    })
    this.sendStatusLine()
  }

  private costTally(): TotalCosts {
    return totalCosts(
      [...this.costBase, ...this.liveUsage.map((u) => u.inputs)].map(resolveOpencodeCosts)
    )
  }

  private get totalCostUsd(): number | null {
    return this.costTally().displayCostUsd
  }

  private get engineReportedCostUsd(): number {
    return this.rawCostBaseUsd + this.liveUsage.reduce((sum, u) => sum + u.engineCostUsd, 0)
  }

  private get modelCostEntries(): ModelCostEntry[] {
    const merged = new Map<string, number>(this.modelCostBase)
    for (const usage of this.liveUsage) {
      const display = resolveOpencodeCosts(usage.inputs).displayCostUsd
      if (display === null) continue
      merged.set(usage.modelId, (merged.get(usage.modelId) ?? 0) + display)
    }
    return [...merged.entries()].map(([modelId, costUsd]) => ({
      engineId: 'opencode' as const,
      modelId,
      costUsd
    }))
  }

  /** This process's tokens (the status line adds the history base). */
  private sumLiveTokens(): OpencodeHistoryTokens {
    const sum: OpencodeHistoryTokens = { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 }
    for (const { tokens } of this.liveUsage) {
      sum.input += tokens.input
      sum.output += tokens.output
      sum.cacheWrite += tokens.cacheWrite
      sum.cacheRead += tokens.cacheRead
    }
    return sum
  }

  private buildStatusLine(): StatusLineData {
    const live = this.sumLiveTokens()
    const sum = {
      input: this.tokenBase.input + live.input,
      output: this.tokenBase.output + live.output,
      cacheWrite: this.tokenBase.cacheWrite + live.cacheWrite,
      cacheRead: this.tokenBase.cacheRead + live.cacheRead
    }
    const ctx = this.contextWindowSize().size
    const usedPercentage =
      ctx > 0 && this.lastContextLength > 0
        ? Math.round((this.lastContextLength / ctx) * 100)
        : null
    const cachedTokens = sum.cacheRead + sum.cacheWrite
    const costs = this.costTally()
    return {
      totalCostUsd: costs.displayCostUsd,
      billedCostUsd: costs.billedCostUsd,
      ...(costs.unknownMessages > 0 ? { unknownCostMessages: costs.unknownMessages } : {}),
      totalDurationMs: this.accTotalDurationMs,
      totalApiDurationMs: 0,
      totalInputTokens: sum.input,
      totalOutputTokens: sum.output,
      cachedTokens,
      totalTokens: sum.input + sum.output + cachedTokens,
      contextWindow: { used: this.lastContextLength, size: ctx },
      usedPercentage,
      remainingPercentage: usedPercentage !== null ? 100 - usedPercentage : null,
      turnStartedAtMs: this.isProcessing && this.startTimeMs > 0 ? this.startTimeMs : null,
      modelCosts: [...this.modelCostEntries, ...this.dispatchedCostEntries()]
    }
  }

  private sendStatusLine(): void {
    const line = this.buildStatusLine()
    this.shownContextWindow = line.contextWindow.size
    this.send('session:status-line', line)
    // A cold or dropped catalog: refill it. The refill re-sends this line when
    // the window it shows changes — no new step needed.
    if (!this.contextWindowSize().cached) this.refreshCatalog()
  }

  /** The engine-neutral MeteringSnapshot (cumulative meter; opencode has no window). */
  private sendMetering(): void {
    try {
      const parsed = parseModelString(this._model)
      const account = opencodeAuthProvider.buildAccountRef(
        parsed.providerID,
        this.bypassVendor(parsed.providerID)
      )
      const { input, output, cacheWrite, cacheRead } = this.sumLiveTokens()
      const snapshot: MeteringSnapshot = {
        engineId: 'opencode',
        vendorId: parsed.providerID,
        billingType: account?.billingType ?? 'unknown',
        tokens: {
          input,
          output,
          cacheWrite,
          cacheRead,
          total: input + output + cacheWrite + cacheRead
        },
        equivalentCostUsd: equivalentCostUsd(parsed.providerID, parsed.modelID, {
          inputTokens: input,
          outputTokens: output,
          cacheWriteTokens: cacheWrite,
          cacheWrite1hTokens: 0,
          cacheReadTokens: cacheRead
        }),
        engineReportedCostUsd: this.engineReportedCostUsd,
        contextWindow: { used: this.lastContextLength, size: this.contextWindowSize().size }
      }
      this.send('session:metering', snapshot)
    } catch {
      /* advisory — never breaks the turn */
    }
  }

  discoverSkills(cwd: string): Promise<SkillInfo[]> {
    return discoverOpencodeSkills(cwd)
  }
}
