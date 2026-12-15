import { query as sdkQuery } from '../sdk'
import { ensureHostTokenFresh, hostTokenDir } from '../sdk/host-token'
import { claudeLoginSignal } from './claude-login-state'
import type {
  QueryHandle,
  SDKMessage,
  AssistantMessage,
  StreamEventMessage,
  SystemMessage,
  ResultMessage,
  ToolProgressMessage,
  RateLimitEventMessage,
  BashOutputMessage,
  CommandLifecycleMessage,
  ControlResponseMessage
} from '../sdk'
import { v4 as uuid } from 'uuid'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import type { HostWindowHandle } from '../host'
import { computeTokenMetrics } from './session-history'
import { cwdToProjectKey } from '../../shared/project-key'
import { backgroundBashOutputFile, backgroundBashTaskId } from '../../shared/claude-background-bash'
import { taskWakesParent } from '../../shared/waking-task-types'
import { locateClaudeTranscript } from './claude-transcript-locator'
import { transformAssistantMessage } from './assistant-message'
import { ClaudeItemStreamLifecycle, streamEventParent } from './claude-item-stream'
import { claudeToolResults, claudeUsageTokens, claudeContextLength } from './claude-transcript'
import {
  AGENT_ID_RE,
  readAgentIdentity,
  readAgentSidecar,
  type AgentIdentity
} from './agent-identity'
import {
  isTaskNotificationDelivery,
  parseTaskNotificationXml,
  taskNotificationNoteText,
  handbackNotificationFields,
  isHandbackPointerResult,
  taskNotificationNoteTitle,
  taskTerminalStatus,
  liveTaskNoteSummary
} from './task-notification-xml'
import { agentNoteMessage, peerRowParts, sessionMessageNote } from './agent-note'
import { BoundedSet } from './bounded-set'
import { findPeerRow, type PeerRow } from './claude-peer-row'
import {
  stopHookFeedbackText,
  applyGoalCommand,
  applyGoalInformational,
  applyGoalStatusRow,
  applyStopHookFeedback,
  applyUserSend,
  goalCheckNote,
  goalFeedbackReason,
  goalCommandText,
  goalFromStatusRow,
  RESUME_GOAL_TAIL,
  readLastGoalStatus,
  type GoalChange
} from './claude-goal'
import type { GoalState } from '../../shared/goal'
import {
  buildCrossSessionEnvelope,
  envelopeName,
  sanitizeWrapperKey,
  sanitizeWrapperTitle,
  wrapperSender
} from '../../shared/session-message-wrapper'
import { classifyApiError } from './api-error'
import { permissionDecisionBlock, readPermissionDecisionFrame } from './claude-permission-decision'
import { ANTHROPIC_AUTH_PROVIDER_ID } from '../auth/auth-providers'
import { unwatchAllSubagents } from './subagent-watcher'
import { loadEngineConfig, saveSlashCommands } from './ui-config'
import { claudeBehaviorSettings, claudeStopKeepsBackgroundAgents } from '../sdk/args'
import { claudeSandboxFlags } from './claude-sandbox-settings'
import { readDisabledMcpServers } from './claude-mcp'
import { loadClaudeUiLegacyMcpServers } from './claude-mcp-files'
import { resolveClaudeSkillCatalog } from './claude-skill-catalog'
import {
  claudeSkillEntryToInfo,
  claudeSkillSlashCommands,
  mergeSlashCommandLists
} from './claude-skill-info'
import { logger } from './logger'
import { getContextWindowSize } from './context-window'
import { parseCliContextWindow, type CliContextWindow } from './cli-context-window'
import { isSyntheticModel } from './block-usage'
import { usageFetcher } from './usage-fetcher'
import { createMermaidServer } from './mermaid-tool'
import { createMockupServer } from './mockup-tool'
import { createCollabServer } from './collab-tool'
import { mediaKindsEnabled } from './media-availability'
import { createMediaServer } from './media-tool'
import { MEDIA_PLAN_MODE_REFUSAL } from './media-tool-handler'
import {
  CLAUDE_MEDIA_MCP_SERVER,
  CLAUDE_MEDIA_TOOL_PREFIX,
  MEDIA_KINDS
} from '../../shared/media-generation'
import { currentWorkdir } from './session-workdir'
import { syncCore } from './sync-host'
import { ToolUseOwners } from './tool-use-owners'
import {
  createSessionToolsServer,
  SESSION_TOOLS_PREFIX,
  SESSION_TOOLS_SERVER_NAME
} from './session-tools-server'
import {
  auditSessionToolDenial,
  sessionToolsAvailable,
  sessionToolsGate,
  type SessionToolCaller
} from './session-tools'
import { crossEngineDispatcher, crossEngineDispatchAvailable } from './cross-engine-dispatcher'
import { accountState, buildClaudeAccountRef, updateClaudeAuthSource } from '../host'
import { equivalentCostUsd } from '../../shared/pricing'
import { withoutToolUses } from '../../shared/content-blocks'
import { resolveUsageProvider } from './usage-provider'
import { modelFallbackText, retractedMessageIds, retractionKey } from './claude-model-fallback'
import {
  claudeThinkingRequest,
  isClaudeModelAlias,
  resolveClaudeCapabilities
} from '../../shared/model-capabilities'
import type { ResolvedCapabilities } from '../../shared/model-capabilities'

import { reloadMcpUntil, type McpReloadExpectation } from './claude-mcp-reload'
import { locateBunClaude } from '../sdk'
// Straight from the module, not the '../sdk' barrel: several suites replace the
// barrel with a factory that lists only `query`, and `capabilities` is read on
// every status emission.
import { harnessHasPatch, readHarnessInfo } from '../sdk/harness'
import { voicePackPlatformKey } from '../../shared/voice-pack'
import { harnessUnavailableMessage, resolveHarness } from '../harness/resolve'

export { getCliVersion } from '../sdk'

/**
 * Path to the Claude Code binary the app spawns: the resolver's answer
 * (ClaudeUI's managed copy, ADR-127, or a System install).
 */
export function getCliJsPath(): string {
  return locateBunClaude()
}

/**
 * SDK options for the CLI spawn. They name no executable: `query()` spawns the
 * harness resolver's launch for Claude Code (`locateClaudeLaunch`, ADR-082 §2),
 * so a launch with leading args or its own env reaches every caller that
 * spreads these. Claude Code is Anthropic's native binary; it carries its own
 * assets (ripgrep, native addons, helper scripts), and needs no
 * `ELECTRON_RUN_AS_NODE` or `NODE_PATH`.
 */
export function getSdkExecutableOpts(): Record<string, unknown> {
  return {
    standaloneExecutable: true,
    env: {}
  }
}
import type {
  AttachmentUpload,
  ChatMessage,
  McpServerConfig,
  SessionStatus,
  ApprovalDecision,
  PendingApproval,
  PermissionSuggestion,
  AccountRef,
  ModelCostEntry,
  EngineId,
  QueuedItem,
  TaskTerminalStatus
} from '../../shared/types'
import { claudeModel } from '../../shared/types'
import { BaseSession } from '../providers/BaseSession'
import type {
  EngineSpawnOptions,
  NonUserItem,
  NonUserOutcome,
  VoiceEndpoint
} from '../providers/ISession'
import {
  dispatchAgentPromptSection,
  OWN_SUBAGENT_TOOL
} from '../../shared/dispatch-agent-description'
import { isSessionToolName, sessionToolsGuidance } from '../../shared/session-tools-description'

/**
 * The system-prompt section for the `claude-ui-collab` dispatch tool, from the
 * shared constants (the same targets and steer as its tool description in
 * collab-tool.ts — ADR-033, ADR-089 messaging v2).
 */
const CROSS_ENGINE_DISPATCH_SECTION = dispatchAgentPromptSection({
  toolName: 'mcp__claude-ui-collab__dispatch_agent',
  targets: ['opencode', 'pi', 'antigravity'],
  ownSubagentTool: OWN_SUBAGENT_TOOL.claude
})

interface ApprovalResult {
  decision: ApprovalDecision
  answers?: Record<string, string>
  updatedPermissions?: PermissionSuggestion[]
}

interface PendingApprovalEntry {
  resolve: (result: ApprovalResult) => void
  /** The subagent asking (`canUseTool`'s `agentId`); absent for the main thread's own card. */
  agentId?: string
}

/**
 * Push-based async iterable for feeding user messages into the SDK's
 * streaming input mode. This keeps the CLI subprocess alive so background
 * agents can report back via task_notification.
 */
class MessageChannel<T> {
  private queue: T[] = []
  private waiting: ((result: IteratorResult<T>) => void) | null = null
  private isDone = false

  /** True once end() has been called — pushes silently no-op from here on, so
   *  callers (run()'s send path, H17) must (re-)establish a fresh channel
   *  rather than push into this one. */
  get isEnded(): boolean {
    return this.isDone
  }

  push(msg: T): void {
    if (this.isDone) return
    if (this.waiting) {
      const resolve = this.waiting
      this.waiting = null
      resolve({ value: msg, done: false })
    } else {
      this.queue.push(msg)
    }
  }

  end(): void {
    this.isDone = true
    if (this.waiting) {
      const resolve = this.waiting
      this.waiting = null
      resolve({ value: undefined as T, done: true })
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return this
  }

  async next(): Promise<IteratorResult<T>> {
    if (this.queue.length > 0) {
      return { value: this.queue.shift()!, done: false }
    }
    if (this.isDone) {
      return { value: undefined as T, done: true }
    }
    return new Promise((resolve) => {
      this.waiting = resolve
    })
  }
}

const TASK_ID_RE = /task_id:\s*(\S+)/

const TAIL_SIZE = 64 * 1024

interface BackgroundPoller {
  interval?: ReturnType<typeof setInterval>
  filePath: string
  lastSize: number
  done: boolean
}

export class ClaudeSession extends BaseSession {
  readonly engineId = 'claude' as const

  get capabilities(): ResolvedCapabilities {
    // Judged on the model system/init reported once it has, `[1m]` included.
    const model = this.effectiveModel
    const base = resolveClaudeCapabilities(model, this.resolvedModelId ? model : null)
    // ADR-030/ADR-033 M4-A: the static flag is true (both directions ship),
    // but the HONEST per-session value also requires an opencode binary the
    // harness resolver can run — otherwise there is no possible dispatch target.
    // Voice likewise (ADR-127): cloud dictation needs ClaudeUI's patch in the
    // binary this session spawned (before a spawn, the one it would spawn);
    // without it, or once cli.js turned dictation down, voice is the on-device
    // worker, which needs a host the speech pack supports.
    return {
      ...base,
      crossEngineDispatch: base.crossEngineDispatch && crossEngineDispatchAvailable('claude'),
      voice: base.voice && (this.canDictate() || voicePackPlatformKey() !== null)
    }
  }

  /**
   * The binary this session spawned carries ClaudeUI's `dictate` patch
   * (ADR-127), read once per spawn from the `version.json` beside it; null
   * before the first spawn.
   */
  private spawnedDictate: boolean | null = null
  /**
   * cli.js turned dictation down for good (`services/voice-relay.ts` reports
   * it through the endpoint's `unsupported()`): this session's voice is
   * on-device until it respawns.
   */
  private dictateFallback = false

  private canDictate(): boolean {
    return !this.dictateFallback && (this.spawnedDictate ?? harnessHasPatch('dictate'))
  }

  private sessionId: string | null = null
  /**
   * Wire-frame uuid → ChatMessage id, keyed by the first 24 chars of the uuid
   * (cli.js's own retraction matching truncates to 24 so per-block derived
   * uuids resolve to their base frame). Used to evict refused partials when a
   * model_refusal_fallback arrives with retracted_message_uuids.
   */
  private wireUuidToMessageId = new Map<string, string>()
  private readonly itemStreams = new ClaudeItemStreamLifecycle({
    open: (target, message, startedAt) =>
      this.send('session:item-open', {
        target,
        message,
        ...(startedAt === undefined ? {} : { startedAt })
      }),
    delta: (target, chunk) => this.send('session:item-delta', { target, chunk }),
    seal: (target, message, ownerToolUseId) =>
      this.send('session:item-seal', {
        ...(target ? { target } : {}),
        message,
        ...(ownerToolUseId ? { ownerToolUseId } : {})
      }),
    updateLocal: (message, ownerToolUseId) => {
      if (!ownerToolUseId) this.upsertMessage(message)
    },
    // Same two sends the ordinary (non-item) assistant path makes, so a block the
    // item lane does not carry is in the transcript before anything can refer to
    // it. Upsert-by-id on every client, so a later seal folds over it.
    publish: (message, ownerToolUseId) => {
      if (ownerToolUseId) {
        this.send('session:subagent-message', { toolUseId: ownerToolUseId, message })
        return
      }
      this.upsertMessage(message)
      this.send('session:message', message)
    },
    // Only the root transcript is kept main-side; a sub-agent's messages live in
    // canonical state alone, which the channel's reducer fold covers.
    retractToolUses: (messageId, toolUseIds, ownerToolUseId) => {
      if (!ownerToolUseId) this.retractToolUsesFromHistory(messageId, toolUseIds)
      this.send('session:tool-uses-retracted', {
        messageId,
        toolUseIds,
        ...(ownerToolUseId ? { ownerToolUseId } : {})
      })
    }
  })
  private abortController: AbortController | null = null
  private isProcessing = false
  /**
   * A `SubagentHandback` for the MAIN agent reached cli.js's queue after the
   * last model round began, so cli.js will start an extra turn right behind the
   * next `result` to deliver it (it drains its queue only at the START of a
   * round). Set by the hand-back `task_notification`, cleared by the next
   * main-level `system/status requesting` (the round that drains the queue, or
   * the extra turn's first), carried on that `result` as `pendingWake`
   * (docs/protocol-cc/03-inbound-messages.md §3.7).
   */
  private pendingHandbackWake = false
  /** Tasks a SUBAGENT launched (`parent_task_id` / `spawn_depth` > 1) and not yet reported: their hand-back goes to that subagent, not to main. */
  private readonly nestedTaskIds = new Set<string>()
  /** Commands cli.js started that ClaudeUI looked up on disk as native peer messages (by uuid). */
  private readonly nativePeerTried = new BoundedSet()
  /** Native peer messages already shown as a note (by uuid). */
  private readonly nativePeerNoted = new BoundedSet()
  /**
   * Uuids this session put on the wire itself (`run()`): cli.js answers them with
   * `command_lifecycle` frames too, but they are the session's own prompts, never a
   * peer message to look up on disk.
   */
  private readonly sentUuids = new BoundedSet()
  private wasInterrupted = false
  /**
   * Whether the running cli.js process was spawned declaring
   * `perTaskStopAffordance` (engines/claude.json
   * `claudeConfig.stopKeepsBackgroundAgents`). Kept per spawn, not re-read: cli.js
   * binds the capability for the process's life, so `interrupt()` must follow what
   * THIS process was told, not a setting changed since.
   */
  private stopSparesBackgroundAgents = false
  private pendingApprovals = new Map<string, PendingApprovalEntry>()
  private taskIdMap = new Map<string, string>() // agentId → the CURRENT run's toolUseId
  /**
   * Who owns each tool call (root agent or a subagent), filled from the wire ahead
   * of the message loop and from `canUseTool`. The session tools read it to refuse
   * a subagent in modes that never call `canUseTool`.
   */
  private readonly toolUseOwners = new ToolUseOwners()
  /**
   * An agent's identity, and the three maps that keep it (ADR-073).
   *
   * `task_id` is stable for the life of an agent; `tool_use_id` identifies one
   * RUN of it. `SendMessage` to a finished agent restarts it, and cli.js
   * re-emits the whole lifecycle under the SendMessage call's tool_use id
   * (`docs/protocol-cc/04-system-subtypes.md` §4.5) — while the resumed child's
   * completed assistant message still arrives under the ORIGINAL Agent call's
   * id. Everything downstream (subagentMessages, itemStreams, activeTasks, the
   * stop path) is keyed by tool_use id, so runs are normalized onto the origin
   * here, at the one seam that sees the wire.
   *
   * `originByTaskId` is NOT evicted on a terminal notification — that eviction
   * is what made run 2 unattributable and the card read "complete" while the
   * agent was working.
   *
   * Nor is any of it cleared when the PROCESS goes (ADR-073 §5): an agent
   * outlives the cli.js process that spawned it — a `--resume` reaps it by
   * task id alone and a `SendMessage` resumes it — so its identity belongs to
   * the conversation. `cancel()` keeps the maps for this object's next run();
   * a new object resuming a transcript seeds them from it (`identitySeed`).
   */
  private originByTaskId = new Map<string, string>() // taskId → origin toolUseId
  private runAliasByToolUseId = new Map<string, string>() // a run's toolUseId → origin
  private runCountByOrigin = new Map<string, number>() // origin toolUseId → runs started
  /**
   * The resume target's agent identity, read at construction and merged in
   * before the first wire message is handled — the reap of an orphaned agent
   * arrives ahead of `system/init`, so it cannot wait for anything later.
   * Null once merged, or for a session that resumes nothing.
   */
  private identitySeed: Promise<AgentIdentity> | null = null
  /**
   * Tasks the CURRENT process has started and not yet ended: task id → the
   * tool_use id its card is keyed by, the task's type and whether its end wakes
   * the main agent (`wakesParent`, judged once at start). They run inside
   * cli.js, so when the process goes they go with it — and nothing else will
   * ever say so until a `--resume` reaps them. `settleOrphanedTasks` reports
   * them stopped.
   */
  private liveTasks = new Map<string, { owner: string; taskType: string; wakes: boolean }>()
  /**
   * Tasks cli.js reported as BACKGROUNDED (task_started `is_backgrounded`, or
   * a later `task_updated` flip). Only a background run's end is delivered to
   * the model as a notification, so only it gets an agent note; a foreground
   * run's result returns through its tool_result (cli.js still emits a
   * `system/task_notification` for it).
   */
  private backgroundedTaskIds = new Set<string>()
  /**
   * Each task's type and description from `task_started` — what cli.js builds
   * its own notification `<summary>` from, and so the live note's title.
   */
  private taskDescriptions = new Map<string, { taskType: string; description: string }>()
  /** `${taskId}#${runIndex}` of every run that already got its agent note. */
  private notedTaskRuns = new Set<string>()
  /** Agent ids whose stream events were dropped unplaced — logged once each. */
  private unplacedAgentIds = new Set<string>()
  private backgroundFilePaths = new Map<string, string>() // toolUseId → filePath (permanent)
  private backgroundPollers = new Map<string, BackgroundPoller>() // toolUseId → poller state
  private pendingBackgroundWatches = new Set<string>() // toolUseId waiting for poller registration
  private _initMcpServers: Array<{ name: string; status: string }> = [] // cached from init message
  private _mcpAllServers: Record<string, McpServerConfig> = {} // full config loaded at session start
  private _mcpDisabledServers = new Set<string>() // servers disabled via toggle
  /**
   * Cost tracking — base + live overlay (Slice B fix for the pre-existing
   * cumulative double-count bug: `total_cost_usd`/`modelUsage` are CUMULATIVE
   * WITHIN one cli.js process and reset to zero on `--resume`, so a naive `+=`
   * on every `result` re-adds the whole running total on turn 2+).
   *
   * - costBaseUsd / modelCostBase: everything that happened BEFORE the
   *   CURRENT cli.js process — seeded once from the resume transcript at
   *   construction (see reconcileAccumulatorsFromTranscript's seedCost param),
   *   and folded forward across a same-object respawn (a ClaudeSession CAN
   *   spawn cli.js more than once: run() takes the "first run" branch again
   *   whenever messageChannel is null, e.g. after cancel()'s idle-timeout
   *   teardown followed by a later session:send on the same routingId/object —
   *   see the fold in run()'s finally block).
   * - liveTotalCostUsd / liveModelCosts: the latest `result` message's
   *   cumulative values for the CURRENT process — REPLACED (never added) on
   *   every result, per the wire semantics above.
   *
   * Reported totalCostUsd = costBaseUsd + liveTotalCostUsd; per-model = the
   * base map merged with the live map, summed per model id.
   */
  private costBaseUsd = 0
  private modelCostBase = new Map<string, number>()
  private liveTotalCostUsd = 0
  private liveModelCosts = new Map<string, number>()
  private messageChannel: MessageChannel<unknown> | null = null
  /**
   * Set once by dispose() — the object has been permanently retired (replaced
   * under its routingId by SessionManager.create, or torn down at app quit).
   * Distinct from cancel(), which tears down the current cli.js process but
   * leaves the object usable for a later run() (idle timeout / user Stop). A
   * disposed object must NOT emit on the shared routingId or re-arm its idle
   * timer — otherwise its late run()-finally / idle-fired cancel() would clobber
   * the LIVE session that now owns the routingId (M-CL3).
   */
  private disposed = false
  /**
   * Set by cancel() (user Stop / idle timeout), cleared at the start of every
   * run(). cancel() broadcasts a terminal `disconnected` status; without this
   * flag the dying run's finally then re-emits its computed `idle` status a
   * moment later (the abort it triggers only reaches the parked for-await
   * asynchronously), clobbering `disconnected`, and re-arms the inactivity
   * timer cancel() just cleared. The disposed/superseded fences don't cover a
   * plain cancel(), so this guards that path specifically.
   */
  private cancelled = false
  /** Single source of truth for query method signatures: the SDK layer's
   *  QueryHandle. Previously duplicated here as an inline interface; drift
   *  between the two kept biting us when new methods shipped. */
  private activeQuery: QueryHandle | null = null
  /**
   * The window cli.js reported through `get_context_usage` for this spawn and model, or null
   * until learned (the model mirror stands in). The window only moves at enrolment, a model
   * change or a local command, so the probe runs once per spawn and model and again after a
   * local command: `ctxProbed` marks it done and `ctxProbeEpoch` lets a late reply from a
   * previous spawn or model be dropped.
   */
  private cliContextWindow: CliContextWindow | null = null
  private ctxProbed = false
  private ctxProbeEpoch = 0
  /** Resolved once the query handle is available to callers that want to
   *  drive control methods without spawning a polling loop. Replaces the
   *  old 100ms-poll + 15s-deadline dance in ensureActiveQuery(). */
  private activeQueryPromise: Promise<QueryHandle> | null = null
  private resolveActiveQuery: ((handle: QueryHandle) => void) | null = null
  private rejectActiveQuery: ((err: Error) => void) | null = null
  private slug: string | null = null
  private permissionMode: string = 'default'
  private effort: string
  private thinkingMode: 'adaptive' | 'enabled' | 'disabled'
  private model: string = 'default'
  /** Canonical model id reported by system/init — what `default` and the family
   *  aliases actually map to for this account (ADR-100). See `effectiveModel`. */
  private resolvedModelId: string | null = null
  /** One-shot bootstrap facts (slash commands, skills, MCP servers, the init
   *  permission-mode reconciliation) are captured from the FIRST system/init only.
   *  `resolvedModelId` above is deliberately NOT one-shot — cli.js re-emits
   *  system/init every turn with the model actually in force. */
  private initCaptured = false
  private resumeSessionId: string | undefined
  /** Fork ("branch off") seeding: when set on creation, the FIRST run resumes
   *  `resumeSessionId` truncated to this line uuid with `--fork-session`, so a
   *  brand-new session UUID is minted carrying messages 1..N. Cleared once the
   *  fork has materialized (sessionId established) so later turns resume the
   *  new session normally. See resolveForkAnchor() in session-history.ts. */
  private resumeSessionAt: string | undefined
  private forkSession = false
  private statusLineTimer: ReturnType<typeof setTimeout> | null = null

  // In-memory token accumulators — updated from each assistant message's usage
  private accInputTokens = 0
  private accOutputTokens = 0
  private accCachedTokens = 0
  private accTotalDurationMs = 0
  private accTotalApiDurationMs = 0
  private lastContextLength = 0
  /** Epoch ms when the currently in-flight turn started; null while idle. */
  private turnStartedAtMs: number | null = null
  /** The `/goal` state derived from frames and the transcript (claude-goal.ts); null = none. */
  private goal: GoalState | null = null
  /** The spawn-time seed of the accumulators from the resume transcript; null once settled. */
  private resumeSeed: Promise<void> | null = null

  constructor(
    routingId: string,
    win: HostWindowHandle | null,
    cwd: string,
    opts: EngineSpawnOptions = {}
  ) {
    const {
      effort,
      resumeSessionId,
      permissionMode,
      model,
      thinkingMode,
      resumeSessionAt,
      forkSession
    } = opts
    super(routingId, win, cwd)
    this.effort = effort || 'medium'
    this.thinkingMode =
      thinkingMode === 'adaptive' || thinkingMode === 'enabled' || thinkingMode === 'disabled'
        ? thinkingMode
        : 'adaptive'
    this.resumeSessionId = resumeSessionId
    this.resumeSessionAt = resumeSessionAt
    this.forkSession = !!forkSession && !!resumeSessionAt

    // Never `--resume` a transcript that does not exist. A cli.js that was
    // spawned but never prompted — or whose first prompt died before it wrote
    // anything — leaves no transcript, yet every renderer path that respawns a
    // session with history (doSend, ensureSession, restartSdkSession,
    // retrySend) asks to resume it, and cli.js then exits `No conversation
    // found with session ID …` on every attempt. Decided here, once, rather
    // than in each caller: the spawn goes out fresh, cli.js mints its own id,
    // and the post-init rekey moves this session onto it exactly as it does for
    // any brand-new session. The seeds below key off `resumeSessionId`, so they
    // are skipped with it — they would only have read a missing file.
    //
    // Forks are exempt on purpose: a missing fork SOURCE is a real error, and
    // quietly turning a branch into an unrelated empty session would hide it.
    // Located, not derived from cwd, so a transcript cli.js relocated into a
    // worktree's project dir still counts as existing.
    if (
      this.resumeSessionId &&
      !this.forkSession &&
      !locateClaudeTranscript(this.resumeSessionId, cwd)
    ) {
      logger.warn(
        'ClaudeSession',
        `Resume target ${this.resumeSessionId} has no transcript on disk — starting fresh`
      )
      this.resumeSessionId = undefined
    }

    if (permissionMode) this.permissionMode = permissionMode
    if (model) this.model = model
    this.sendStatus()

    // Slice C (ADR-033 cross-engine dispatch): seed durable dispatched-cost
    // rows unconditionally — a fresh session simply gets zero rows back, so
    // this is safe regardless of whether resumeSessionId is set.
    this.seedDispatchedCosts()

    // Resume seeding: the post-result reconciliation only runs after a turn
    // completes, so a RESUMED session's accumulators would otherwise sit at 0
    // until then — and the turn-start status-line emission (run()/dispatch)
    // would clobber the renderer's history-loaded statusLine with zeros (a
    // visible backwards jump at prompt-send). Seed once from the resume
    // target's transcript, async and non-blocking; the Math.max duration
    // guard inside makes a late-arriving seed safe even if a turn has already
    // started. Forks are excluded: the source transcript still contains the
    // post-anchor turns the fork truncates away, and the max() guard would
    // make that over-count permanent — a fork's fresh transcript reconciles
    // normally after its first result instead.
    // `sendPrompt` waits on this (`resumeSeedReady`): the seed used to finish well
    // before any prompt only because the canonical read it also waited on was slow.
    if (this.resumeSessionId && !this.forkSession) {
      const seed: Promise<void> = this.reconcileAccumulatorsFromTranscript(
        this.transcriptPathFor(this.resumeSessionId),
        true
      ).finally(() => {
        if (this.resumeSeed === seed) this.resumeSeed = null
      })
      this.resumeSeed = seed
    }

    // A resumed conversation's goal (cli.js restores an active one) is the last goal_status row.
    if (this.resumeSessionId && !this.forkSession) {
      const resumed = this.resumeSessionId
      void readLastGoalStatus(this.transcriptPathFor(resumed), RESUME_GOAL_TAIL).then((row) => {
        if (this.disposed || this.goal) return
        const goal = goalFromStatusRow(row)
        if (goal) this.setGoal(goal)
      })
    }

    // The agents this conversation already spawned (ADR-073 §5). Forks too,
    // unlike the cost seed: an agent spawned before the anchor is resumable
    // from the fork, and an id the fork never reaches is simply never looked up.
    if (this.resumeSessionId) {
      this.identitySeed = readAgentIdentity(this.transcriptPathFor(this.resumeSessionId))
    }
  }

  /** See {@link ISession.taintsOnRead}. */
  readonly taintsOnRead = true

  get willQueue(): boolean {
    return this.isProcessing
  }

  /** See {@link ISession.resumeSeedReady}. */
  resumeSeedReady(): Promise<void> | undefined {
    return this.resumeSeed ?? undefined
  }

  /** costBaseUsd + liveTotalCostUsd (see the field doc comment for the split). */
  private get totalCostUsd(): number {
    return this.costBaseUsd + this.liveTotalCostUsd
  }

  /** modelCostBase merged with liveModelCosts, summed per model id. */
  private get modelCosts(): ModelCostEntry[] {
    const merged = new Map<string, number>(this.modelCostBase)
    for (const [modelId, cost] of this.liveModelCosts) {
      merged.set(modelId, (merged.get(modelId) ?? 0) + cost)
    }
    return [...merged.entries()].map(([modelId, costUsd]) => ({
      engineId: 'claude' as const,
      modelId,
      costUsd
    }))
  }

  get status(): SessionStatus {
    // Resolve session.account from the auth provider probe + active accountId (ADR-021 / Phase 4).
    // The provider caches the cli.js init signal — no credential-file reads.
    const activeAccountId = this.resolveActiveAccountId()
    const account: AccountRef | null = buildClaudeAccountRef(activeAccountId)

    return {
      state: this.isProcessing ? 'running' : 'idle',
      sessionId: this.sessionId,
      model: this.model ? claudeModel(this.model) : null,
      cwd: this.cwd,
      totalCostUsd: this.totalCostUsd,
      account,
      ...this.baseStatusFields()
    }
  }

  /** Resolve the active multi-account ID for the current session, if any. */
  private resolveActiveAccountId(): string | null {
    try {
      const st = accountState()
      return st?.enabled ? st.activeId : null
    } catch {
      return null
    }
  }

  /** Get the SDK session UUID (available after first message exchange). */
  getSessionId(): string | null {
    return this.sessionId
  }

  /**
   * The current permission mode, for a dispatch run to read AFTER the call that launched
   * it (ADR-105): the run's parent facade asks whichever session object answers to this
   * session's id, so a respawned session is read afresh.
   */
  getAutonomyMode(): string {
    return this.permissionMode
  }

  protected override resetInactivityTimer(): void {
    this.clearInactivityTimer()
    if (this.idleTimerHeld()) return
    if (this.inactivityTimeoutMs > 0) {
      this.inactivityTimer = setTimeout(() => {
        logger.info(
          'ClaudeSession',
          `Idle timeout (${this.inactivityTimeoutMs / 60000} min) — auto-disconnecting`
        )
        this.cancel()
      }, this.inactivityTimeoutMs)
    }
  }

  /** Slice C — re-emit the status line so a dispatched-cost update reaches the
   *  TopBar tooltip live (BaseSession.addDispatchedCost's hook). */
  protected override onDispatchedCostsChanged(): void {
    this.send('session:status-line', this.buildStatusLineFromAccumulators())
  }

  /**
   * `wireUuid` becomes the user frame's `uuid` — the id cli.js names the
   * message by in its `command_lifecycle` frames and in `cancel_async_message`,
   * and the transcript uuid it persists the message under. A queued item passes
   * its `itemId` so both sides key the same message the same way; every other
   * send gets a fresh one. It must be unique per message: cli.js skips an
   * inbound frame whose uuid it has already received or persisted as a
   * duplicate.
   */
  async run(
    prompt: string | null,
    attachments?: AttachmentUpload[],
    wireUuid?: string,
    nonUser?: { origin: Record<string, unknown>; note: ChatMessage }
  ): Promise<void> {
    this.clearInactivityTimer()
    // A fresh run reactivates a session a prior cancel() retired — re-enable the
    // finally's status emit / idle-timer re-arm (see the `cancelled` field doc).
    this.cancelled = false

    if (prompt !== null && !nonUser) this.applyGoal(applyUserSend(this.goal))

    // null prompt = spawn-only mode (for voice server, etc.)
    // Just ensure the SDK process is running without sending a message.
    const spawnOnly = prompt === null

    if (!spawnOnly) {
      // Only the idle→processing transition marks a new turn start. A queued
      // prompt sent while a turn is already in flight (run() called again
      // before the channel push above returns) must NOT reset the in-flight
      // turn's start time.
      const wasIdle = !this.isProcessing
      this.isProcessing = true
      this.wasInterrupted = false
      if (wasIdle) {
        this.turnStartedAtMs = Date.now()
      }
      this.sendStatus()
      if (wasIdle) {
        this.send('session:status-line', this.buildStatusLineFromAccumulators())
      }
    }

    // Build SDK message (skip if spawn-only)
    let sdkMessage: Record<string, unknown> | null = null
    if (!spawnOnly) {
      // Build content: plain string when text-only, ContentBlockParam[] when attachments present
      let content: string | Array<Record<string, unknown>> = prompt
      if (attachments && attachments.length > 0) {
        const blocks: Array<Record<string, unknown>> = []
        for (const att of attachments) {
          if (att.mediaType === 'application/pdf') {
            blocks.push({
              type: 'document',
              source: { type: 'base64', media_type: att.mediaType, data: att.base64Data }
            })
          } else {
            blocks.push({
              type: 'image',
              source: { type: 'base64', media_type: att.mediaType, data: att.base64Data }
            })
          }
        }
        if (prompt) {
          blocks.push({ type: 'text', text: prompt })
        }
        content = blocks
      }

      const messageUuid = wireUuid ?? uuid()
      this.sentUuids.add(messageUuid)
      sdkMessage = {
        type: 'user' as const,
        session_id: this.sessionId || '',
        message: { role: 'user' as const, content },
        parent_tool_use_id: null,
        // Without a uuid cli.js emits no command_lifecycle frames for the
        // message and cancel_async_message cannot name it (03 §3.21).
        uuid: messageUuid,
        // A message from another session (slice 1a): see deliverNonUser.
        ...(nonUser ? { origin: nonUser.origin } : {})
      }
      // The user's own turn in this session's transcript (ADR-088 D1: the
      // judge of a target this session dispatches reads it as the only real
      // authorisation; cli.js never echoes a prompt back). A queued item is
      // recorded when cli.js takes it (recordConsumedPrompt), not now.
      const queued = wireUuid
        ? this.queue.pending().some((item) => item.itemId === wireUuid)
        : false
      if (nonUser) {
        // Not the user's turn: a note, shown now (a busy session reads it at its
        // next tool boundary), and a `system` row the judge never reads as a
        // `User:` line.
        this.upsertMessage(nonUser.note)
        this.send('session:message', nonUser.note)
      } else if (prompt !== null && !queued) {
        this.recordUserPrompt(messageUuid, prompt, attachments)
      }
    }

    if (this.messageChannel && !this.messageChannel.isEnded) {
      // Session already active — push message (or no-op for spawn-only)
      if (sdkMessage) {
        this.messageChannel.push(sdkMessage)
      } else {
        // hardening-6: run() cleared the idle timer above. A pushed message
        // starts a turn whose `result` re-arms it; a spawn-only run(null)
        // (voice server, etc.) starts nothing, so without this the timer stays
        // disarmed forever and the cli.js child is never reaped.
        this.resetInactivityTimer()
      }
      return
    }

    // H17: the channel exists but is ENDED — cancel() (user Stop, or an
    // idle-timeout auto-cancel firing as the user hit Enter) ended it, but the
    // run()-finally that nulls it hasn't executed yet. Pushing here would
    // silently vanish AFTER sendPrompt already broadcast session:user-message.
    // Fall through to the first-run branch to (re-)establish a fresh cli.js
    // process; the run()-finally of the superseded run is fenced by channel
    // identity below so it can't clobber this new run's state.

    // First run — start persistent session with streaming input mode.
    // Passing an AsyncIterable (instead of a string) keeps the CLI subprocess
    // alive so background agents can report back via task_notification.
    const channel = new MessageChannel<unknown>()
    this.messageChannel = channel
    if (sdkMessage) channel.push(sdkMessage)
    this.abortController = new AbortController()
    // Captured for the finally: `this.abortController`/`this.messageChannel` may
    // be REPLACED by a superseding run (H17 re-establish on an ended channel)
    // before this run's for-await unwinds. The finally aborts THIS run's own
    // controller and only touches the shared fields when they still point here.
    const myAbort = this.abortController
    const myChannel = channel

    // Reset the active-query promise for this run. ensureActiveQuery() awaits
    // it instead of polling. Rejection path fires on any failure before
    // sdkQuery() returns (e.g. missing cli.js).
    this.activeQueryPromise = new Promise<QueryHandle>((resolve, reject) => {
      this.resolveActiveQuery = resolve
      this.rejectActiveQuery = reject
    })
    // Handled here, not only by ensureActiveQuery(): a run that fails before
    // sdkQuery() returns (no cli.js, or a multi-account spawn refused for want
    // of a token) rejects this in the finally below with nobody awaiting it,
    // which Node reports as an unhandled rejection. Awaiters still see it.
    this.activeQueryPromise.catch(() => {})

    // Collect stderr chunks so we can include them in error messages. Bounded
    // to the last STDERR_MAX_CHUNKS entries (see the push site) so a chatty
    // child can't grow this unbounded for the process lifetime.
    const STDERR_MAX_CHUNKS = 200
    const stderrChunks: string[] = []

    try {
      const execOpts = getSdkExecutableOpts()
      const cliPath = locateBunClaude()
      const cliExists = fs.existsSync(cliPath)
      // What this spawn's binary can do (ADR-127): read once, here, so a later
      // selection change does not move a running session's voice path.
      this.spawnedDictate = readHarnessInfo(cliPath).patches.has('dictate')
      this.dictateFallback = false
      logger.debug('ClaudeSession', `CLI path: ${cliPath} (exists: ${cliExists})`)
      if (!cliExists) {
        // The resolver's reason when it found nothing (a System or ClaudeUI
        // copy that could not be used); otherwise the file vanished after it
        // was resolved.
        this.send(
          'session:error',
          resolveHarness('claude').path === null
            ? harnessUnavailableMessage('claude')
            : `CLI not found at: ${cliPath}`
        )
        return
      }
      // Load MCP servers from config files and pass explicitly via mcpServers.
      // This supplements the SDK's own settingSources config loading. Plugin MCP
      // servers are connected by the `reload_plugins` query() sends after
      // initialize; passing config-file servers via mcpServers ensures they're
      // always available even if settingSources parsing differs.
      // The SDK deduplicates by name, so there are no duplicate connections.
      // Only the ClaudeUI legacy layer rides --mcp-config: cli.js reads
      // `<cwd>/.mcp.json` itself (walk-up, disabledMcpjsonServers), and injecting
      // it would bypass both. Same files as the catalog's legacy layer. `query()`
      // passes them as a private file, never as JSON on argv (#329); cli.js keeps
      // them in memory, so a toggle or reconnect after the file is unlinked works
      // (probed on 2.1.346).
      this._mcpAllServers = loadClaudeUiLegacyMcpServers(this.cwd)
      this._mcpDisabledServers.clear()

      // Read disabledMcpServers from ~/.claude.json's project entry for logging.
      // The CLI persists disabled state here via the TR() check. The SDK reads
      // this internally and marks servers as disabled.
      //
      // IMPORTANT: We pass ALL servers (including disabled) via mcpServers.
      // The SDK's TR() function checks disabledMcpServers from ~/.claude.json
      // and marks them as disabled (type: "disabled") in the client list.
      // We must NOT remove them — they need to be in the client list for
      // toggleMcpServer(name, true) to find them when re-enabling.
      const disabledNames = readDisabledMcpServers(this.cwd)
      for (const name of disabledNames) {
        this._mcpDisabledServers.add(name)
      }

      if (Object.keys(this._mcpAllServers).length > 0) {
        logger.debug(
          'ClaudeSession',
          `Loaded ${Object.keys(this._mcpAllServers).length} MCP server(s): ${Object.keys(this._mcpAllServers).join(', ')}`
        )
      }
      if (this._mcpDisabledServers.size > 0) {
        logger.debug(
          'ClaudeSession',
          `Disabled MCP server(s) (from ~/.claude.json): ${[...this._mcpDisabledServers].join(', ')}`
        )
      }

      // Create in-process MCP servers for UI tools
      const uiMcpServer = createMermaidServer()
      const mockupMcpServer = createMockupServer(this.cwd)
      // Cross-engine dispatch (ADR-033): a SEPARATE server so dispatch_agent
      // does NOT ride the auto-allowed `mcp__claude-ui__` prefix — it goes
      // through canUseTool like an ordinary tool. Gated on the named
      // crossEngineDispatchAvailable('claude') capability (ADR-030/M4-A) —
      // same underlying check (an opencode binary resolves) as before, but now
      // routed through the honest capability helper instead of a raw proxy.
      const collabServer = crossEngineDispatchAvailable('claude')
        ? createCollabServer({
            engineId: this.engineId,
            getRoutingId: () => this.routingId,
            cwd: this.cwd,
            getWorkingDirectory: () =>
              currentWorkdir(
                this.cwd,
                syncCore.getCanonicalState().worktreeInfoMap[this.routingId]
              ),
            getAutonomyMode: () => this.permissionMode,
            getMessages: () => this.getMessages(),
            getQueuedUserTurns: () => this.queuedUserTurns(),
            blockedCalls: this.blockedCalls,
            emit: (channel, data) => this.send(channel, data),
            addDispatchedCost: (engineId: EngineId, modelId: string, costUsd: number) =>
              this.addDispatchedCost(engineId, modelId, costUsd),
            // The background default is the root agent's only (ADR-105 §2).
            callOwner: (toolUseId) => this.toolUseOwners.ownerOf(toolUseId)
          })
        : null

      // Media generation: its own server too (outside `allowedTools`, so a call is asked), only while
      // the Claude toggle is on, per kind that is not Off (Off registers nothing); read per spawn,
      // so a change applies at the next one.
      // No await here: the query must be reached in the same tick (H17), so only the toggle and Off are
      // read; a kind with no connected model answers the call with the job service's own error.
      const mediaEnabled = mediaKindsEnabled('claude')
      const mediaKinds = MEDIA_KINDS.filter((kind) => mediaEnabled[kind])
      const mediaServer =
        mediaKinds.length > 0
          ? createMediaServer({
              kinds: mediaKinds,
              engineId: this.engineId,
              getRoutingId: () => this.routingId,
              getWorkingDirectory: () =>
                currentWorkdir(
                  this.cwd,
                  syncCore.getCanonicalState().worktreeInfoMap[this.routingId]
                ),
              getAutonomyMode: () => this.permissionMode,
              callOwner: (toolUseId) => this.toolUseOwners.ownerOf(toolUseId)
            })
          : null

      // The session tools (slice 1c): their own server for the same reason —
      // outside the auto-allowed `claude-ui` prefix, every call through canUseTool
      // and the session-tools gate. Registered only where the host has wired them
      // (a ClaudeSession is always an interactive root session; dispatch targets,
      // automations and side questions run on raw queries and never reach here).
      const sessionCaller = (): SessionToolCaller => ({
        routingId: this.routingId,
        engine: this.engineId,
        cwd: this.cwd,
        permissionMode: this.permissionMode,
        callOwner: (toolUseId) => this.toolUseOwners.ownerOf(toolUseId)
      })
      const sessionToolsServer = sessionToolsAvailable()
        ? createSessionToolsServer({ getCaller: sessionCaller })
        : null

      // Multi-account: renew the active account's token if it is about to
      // expire, or refuse the spawn (HostTokenUnavailableError, whose message
      // reaches the chat as session:error in the catch below) when there is no
      // usable one. Guarded rather than awaited unconditionally so single-account
      // mode reaches sdkQuery() in the same tick as before. A cancel() that lands
      // during the wait ends the run here: the finally tears down as for any
      // run that never produced a handle.
      if (hostTokenDir()) {
        await ensureHostTokenFresh()
        if (myAbort.signal.aborted) return
      }

      // The shared sandbox setting, read per spawn (a resume or respawn binds the file's value now).
      const sandbox = claudeSandboxFlags('session')
      // The Claude engine's own switches, read once per spawn: a change binds the
      // next session start/respawn.
      const claudeConfig = loadEngineConfig('claude').claudeConfig
      this.stopSparesBackgroundAgents = claudeStopKeepsBackgroundAgents(claudeConfig)
      const q = sdkQuery({
        prompt: channel as AsyncIterable<never>,
        options: {
          ...execOpts,
          cwd: this.cwd,
          model: this.model,
          permissionMode: this.permissionMode as import('../sdk').PermissionMode,
          systemPrompt: {
            type: 'preset' as const,
            preset: 'claude_code' as const,
            append: `
## Mermaid Diagram Rendering
You have a \`mcp__claude-ui__render_mermaid\` tool that renders Mermaid.js diagrams as interactive SVGs in the chat UI. Use it when a visual diagram would help explain architecture, data flow, state machines, sequences, class relationships, or any visual concept. The tool validates syntax and returns errors if the diagram is malformed — fix the syntax and retry if that happens.

Parameters:
- \`source\` (required): Complete Mermaid diagram syntax
- \`title\` (optional): Caption shown on the diagram card

The diagram appears inline as a dedicated card with rendered SVG and source tabs.

## UI Mockup Preview
You have mockup tools for creating visual UI prototypes that render inline in the chat:

\`mcp__claude-ui-mockup__create_mockup\` — Create a new mockup. Writes HTML to a persistent directory on disk.
- \`html\` (required): HTML body content. Tailwind CSS is automatically available — use utility classes for all styling.
- \`title\` (optional): Title shown on the preview card.
- Returns a directory ID. Use the standard Edit tool on the returned file path for incremental changes.

\`mcp__claude-ui-mockup__show_mockup\` — Display a mockup from disk (useful to show a mockup created in a previous conversation).
- \`directory\` (required): The directory ID from create_mockup.

Workflow: create_mockup → Edit the HTML file for changes (the preview auto-refreshes on file change — no need to call show_mockup after edits).
The mockup appears as an interactive preview card with preview/code tabs and expand-to-panel support.${
              collabServer
                ? `

## Cross-Engine Agent Dispatch
${CROSS_ENGINE_DISPATCH_SECTION}`
                : ''
            }${
              sessionToolsServer
                ? `

## ClaudeUI Sessions
${sessionToolsGuidance({ toolPrefix: SESSION_TOOLS_PREFIX })}`
                : ''
            }`
          },
          // The user block of Claude Code's own settings file, bound at flag priority while the
          // shared switch is on; nothing while it is off.
          ...(sandbox ? { sandbox } : {}),
          settingSources: ['user', 'project', 'local'],
          // `--settings` flag settings: the two cli.js behaviour switches the
          // Claude engine's settings own (read fresh per spawn, so a change
          // binds the next session start/respawn). No allow rule for our own
          // UI files under `<cwd>/.claude/ui/`: `.claude` is a protected
          // directory whose safety check cli.js runs before any allow rule
          // (probed on 2.1.346, docs/protocol-cc/02-cli-flags.md `--settings`),
          // so such a rule could never spare the card (#328).
          settings: claudeBehaviorSettings(claudeConfig),
          mcpServers: {
            ...(this._mcpAllServers as Record<string, never>),
            'claude-ui': uiMcpServer as never,
            'claude-ui-mockup': mockupMcpServer as never,
            // Deliberately NOT in allowedTools and NOT auto-allowed in
            // canUseTool — dispatch_agent must hit the normal approval path.
            ...((collabServer ? { 'claude-ui-collab': collabServer } : {}) as Record<
              string,
              never
            >),
            ...((mediaServer ? { [CLAUDE_MEDIA_MCP_SERVER]: mediaServer } : {}) as Record<
              string,
              never
            >),
            // Same: never in allowedTools, never auto-allowed outside the gate.
            ...((sessionToolsServer
              ? { [SESSION_TOOLS_SERVER_NAME]: sessionToolsServer }
              : {}) as Record<string, never>)
          },
          allowedTools: ['mcp__claude-ui__*', 'mcp__claude-ui-mockup__*'],
          abortController: this.abortController,
          onInboundFrame: (frame) => this.toolUseOwners.noteFrame(frame),
          // Stop spares running background agents: each keeps its own Stop
          // (`stopTask`) on its card and in the Tasks panel.
          perTaskStopAffordance: this.stopSparesBackgroundAgents,
          includePartialMessages: true,
          // The session's mode coerced for the model, with summarized display (Opus 4.7+ shows no
          // thinking text without it).
          thinking: claudeThinkingRequest(this.model, this.thinkingMode),
          effort: this.effort as 'low' | 'medium' | 'high',
          stderr: (chunk) => {
            const text = chunk.toString().trim()
            if (text) {
              for (const line of text.split('\n')) {
                const trimmed = line.trim()
                if (trimmed) logger.error('SDK', `stderr: ${trimmed}`)
              }
              stderrChunks.push(text)
              // Bound retention: only the last handful is ever surfaced (error
              // display slices -30/-20). A chatty child would otherwise grow
              // this array for the whole process lifetime. 200 keeps ample
              // crash-diagnostic context while capping memory.
              if (stderrChunks.length > STDERR_MAX_CHUNKS) {
                stderrChunks.splice(0, stderrChunks.length - STDERR_MAX_CHUNKS)
              }
            }
          },
          // Resume precedence: once cli.js has minted a stable sessionId
          // (post-init), always resume THAT — critical for forks, where the
          // new branch's id differs from the source we resumed/truncated from.
          // Before init, fall back to the requested resume target (the source
          // session for a fork, or self for a plain historical resume).
          ...(this.sessionId
            ? { resume: this.sessionId }
            : this.resumeSessionId
              ? { resume: this.resumeSessionId }
              : {}),
          // Fork truncation applies only on the FIRST run, against the source
          // transcript. After init, sessionId is set and we resume the new
          // branch in place — no re-fork, no re-truncate.
          ...(this.forkSession && this.resumeSessionAt && !this.sessionId
            ? { resumeSessionAt: this.resumeSessionAt, forkSession: true }
            : {}),
          canUseTool: async (toolName, input, opts) => {
            // cli.js's own word on who is asking, for the session tools to read later.
            if (opts.toolUseId) this.toolUseOwners.note(opts.toolUseId, !!opts.agentId)
            // Auto-allow our in-process UI tools (mermaid, etc.) — no user approval needed
            if (toolName.startsWith('mcp__claude-ui__')) {
              return { behavior: 'allow' as const, updatedInput: input }
            }

            // Media generation: plan mode hides it, even for a tool the user allowed by rule (the
            // handler re-checks: cli.js skips this callback for an allowed tool). Otherwise the
            // ordinary approval card below, with the normal suggestions.
            if (toolName.startsWith(CLAUDE_MEDIA_TOOL_PREFIX) && this.permissionMode === 'plan') {
              return { behavior: 'deny' as const, message: MEDIA_PLAN_MODE_REFUSAL }
            }

            // The session tools: the gate decides allow / ask / deny. 'ask' falls
            // through to the ordinary approval card below.
            if (toolName.startsWith(SESSION_TOOLS_PREFIX)) {
              const bare = toolName.slice(SESSION_TOOLS_PREFIX.length)
              if (isSessionToolName(bare)) {
                const caller = sessionCaller()
                const decision = sessionToolsGate(caller, bare, input, { agentId: opts.agentId })
                if (decision.behavior === 'allow') {
                  return { behavior: 'allow' as const, updatedInput: input }
                }
                if (decision.behavior === 'deny') {
                  // The service never runs for a denied call, so the refusal is audited here.
                  auditSessionToolDenial(caller, bare, input, decision.message)
                  return { behavior: 'deny' as const, message: decision.message }
                }
              }
            }

            // A cancel/interrupt racing this callback's entry may have ALREADY
            // fired opts.signal's 'abort'. The listener added below only fires on
            // a FUTURE abort, so without this pre-check the approval promise would
            // hang forever and its card would linger in the UI. Bail before we
            // even surface a request.
            if (opts.signal.aborted) {
              return { behavior: 'deny' as const, message: 'Cancelled' }
            }

            const isSessionTool = toolName.startsWith(SESSION_TOOLS_PREFIX)
            const requestId = uuid()
            const approval: PendingApproval = {
              requestId,
              // Forward cli.js's tool_use_id so the renderer can bind this
              // approval to a specific tool_use block rather than matching
              // by toolName+input signature (which collapses repeated
              // identical calls and shows the prompt on every old card).
              toolUseId: opts.toolUseId,
              toolName,
              input,
              // No "always allow" for a session tool: the rule it would persist
              // makes cli.js stop calling canUseTool for it, which silently removes
              // the scope and mode-parity checks the gate makes (spec 7.3).
              suggestions: isSessionTool
                ? undefined
                : (opts.suggestions as PendingApproval['suggestions']),
              decisionReason: opts.decisionReason,
              blockedPath: opts.blockedPath
            }
            this.send('session:approval-request', approval)

            const { decision, answers, updatedPermissions } = await new Promise<ApprovalResult>(
              (resolve) => {
                this.pendingApprovals.set(requestId, { resolve, agentId: opts.agentId })

                opts.signal.addEventListener(
                  'abort',
                  () => {
                    this.pendingApprovals.delete(requestId)
                    resolve({ decision: 'deny' })
                    this.send('session:approval-dismiss', { requestId })
                  },
                  { once: true }
                )
              }
            )

            this.pendingApprovals.delete(requestId)
            // Mirror OpencodeSession's approval-resolved emit (M-OC2): tells
            // remote/multi-window views to drop the card even though they
            // never saw the local click. The renderer's removal is
            // idempotent by requestId, so this echo is harmless locally.
            this.send('session:approval-dismiss', { requestId })

            if (decision === 'allow') {
              const updatedInput = answers ? { ...input, answers } : input
              // updatedPermissions originates from SDK suggestions and round-trips
              // through IPC with loose string types — cast back to SDK's union types
              return {
                behavior: 'allow' as const,
                updatedInput,
                ...(updatedPermissions?.length && !isSessionTool
                  ? {
                      updatedPermissions:
                        updatedPermissions as unknown as import('../sdk').PermissionUpdate[]
                    }
                  : {})
              }
            }
            const message = answers?.feedback || 'User denied'
            return { behavior: 'deny' as const, message }
          }
        }
      })

      this.activeQuery = q
      this.resetContextProbe()
      this.resolveActiveQuery?.(q)
      this.resolveActiveQuery = null
      this.rejectActiveQuery = null

      // Drive the proactive sign-in banner (ADR-014) from the initialize
      // response's `account`. NOT from the system/init `apiKeySource`: that
      // reports the *API-key* source, which is legitimately "none" for every
      // logged-in *subscription* (OAuth-token) user — using it as a login signal
      // falsely flags subscribers as logged out.
      void q
        .initializationResult()
        .then((init) => {
          // Single-account: `account.email` present = logged in (subscription or
          // API key). A logged-out cli.js returns an account with no email
          // (tokenSource "none"); an expired-but-cached login still has an email
          // — that 401s on send and is handled by the reactive auth card, not
          // this banner. Multi-account runs on a host token, whose `account` has
          // no email: the active account's own credential answers instead
          // (claude-login-state.ts). In neither mode does this read cli.js's
          // credential store (ADR-014 Keychain-prompt avoidance).
          const { loggedIn, account: oauthAccount } = claudeLoginSignal(
            (init as Record<string, unknown>)?.account
          )
          const authSource = loggedIn ? 'authenticated' : 'none'

          // Update the ClaudeAuthProvider probe cache from the same signal.
          updateClaudeAuthSource(authSource, oauthAccount)

          this.send('session:auth-source', authSource)
          // Re-emit status with the freshly-resolved account field.
          this.sendStatus()
        })
        .catch(() => {
          /* leave banner state unchanged on init-result failure */
        })

      for await (const message of q) {
        if (!message || typeof message !== 'object') continue
        // Here, not in run(): waiting in the message loop delays only this
        // process's first message and cannot reorder concurrent run() calls.
        if (this.identitySeed) await this.mergeIdentitySeed()
        await this.dispatchMessage(message as SDKMessage, stderrChunks)
      }
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err)
      const stack = err instanceof Error ? err.stack : undefined
      const stderrContext =
        stderrChunks.length > 0 ? `\nCollected stderr:\n${stderrChunks.join('\n')}` : ''
      logger.error('ClaudeSession', `SDK error: ${errorMsg}${stderrContext}`, err)
      if (!errorMsg.includes('abort') && errorMsg !== '') {
        // Build a structured error message:
        // Line 1: human-readable summary
        // Rest: stack trace + CLI stderr (expandable in the UI)
        const parts: string[] = []

        // For CLI crashes, lead with a clear summary instead of the raw SDK error
        if (errorMsg.includes('process exited with code')) {
          const code = errorMsg.match(/code (\d+)/)?.[1] || '?'
          parts.push(`CLI process crashed (exit code ${code})`)
        } else {
          parts.push(errorMsg)
        }

        if (stack) parts.push('\nStack trace:\n' + stack)
        if (stderrChunks.length > 0) {
          parts.push('\nCLI stderr:\n' + stderrChunks.slice(-30).join('\n'))
        }

        this.send('session:error', parts.join('\n'))
      }
    } finally {
      // A superseding run (H17 re-establish, or a same-object respawn) has
      // already swapped in a fresh channel/controller/query when this no longer
      // holds. In that case this run's teardown must touch ONLY its own child,
      // never the shared fields the new run now owns.
      const superseded = this.messageChannel !== myChannel

      // H16: guarantee THIS run's cli.js child is torn down. If the for-await
      // above exited via a next() rejection, IteratorClose (the handle's
      // return()/killChild) is skipped — abort this run's OWN controller
      // (captured locally) to fire killChild. Idempotent on the normal exit
      // path (child already exited, abort listener already removed) and when
      // cancel() already aborted it.
      myAbort.abort()

      if (!superseded) {
        if (!this.disposed) this.itemStreams.sealAll()
        this.messageChannel?.end()
        this.messageChannel = null
        // Reject any in-flight ensureActiveQuery() awaits so callers don't
        // hang forever on a session that never produced a handle.
        this.rejectActiveQuery?.(new Error('Session ended before query handle was produced'))
        this.resolveActiveQuery = null
        this.rejectActiveQuery = null
        this.activeQueryPromise = null
        this.activeQuery = null
        this.abortController = null
        this.isProcessing = false
        this.turnStartedAtMs = null
      }
      // Respawn-boundary fold (Slice B): a ClaudeSession object CAN spawn
      // cli.js more than once — messageChannel is now null, so the NEXT
      // run() call on this same object takes the "first run" branch again and
      // spawns a fresh process that resumes via `this.sessionId`. That fresh
      // process's modelUsage/total_cost_usd start their cumulative counting
      // over from zero (verified wire fact), so whatever the live overlay held
      // for the process that just ended must be folded into the base now —
      // otherwise the next process's first `result` would REPLACE (not add to)
      // a live overlay that's about to reset, silently dropping this session's
      // cost so far. Folding is a no-op for the externally-visible total
      // (costBaseUsd + liveTotalCostUsd is unchanged by moving value between
      // the two), so this never causes a visible jump — it just protects the
      // next spawn.
      this.costBaseUsd += this.liveTotalCostUsd
      for (const [modelId, cost] of this.liveModelCosts) {
        this.modelCostBase.set(modelId, (this.modelCostBase.get(modelId) ?? 0) + cost)
      }
      this.liveTotalCostUsd = 0
      this.liveModelCosts.clear()
      // M-CL3 / H17: only the run that still owns the shared state may emit
      // status + re-arm the idle timer. A run superseded by a same-object
      // re-establish must leave the new run's status/timer alone; a DISPOSED
      // object (replaced under its routingId) must never emit on the shared
      // routingId or re-arm a timer whose later cancel() would tear down the
      // LIVE session that now owns that routingId.
      // This run's process is gone, and the tasks it was running with it. A
      // superseded run leaves them to its successor, whose --resume reaps them;
      // a disposed object must not speak on the shared routingId at all.
      if (!superseded && !this.disposed) this.settleOrphanedTasks()
      if (!superseded && !this.disposed && !this.cancelled) {
        this.sendStatus()
        this.resetInactivityTimer()
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Inbound message dispatch
  //
  // Split out from the giant for-await switch so each inbound message
  // `type` has a dedicated named method. Behavior is intentionally identical
  // to the inline switch it replaced — nothing here introduces new logic.
  // The dispatch is unmistakably transport-level (message `type`) so every
  // branch stays small and focused on a single wire event.
  // ---------------------------------------------------------------------------

  private setGoal(next: GoalState | null): void {
    if (JSON.stringify(next) === JSON.stringify(this.goal)) return
    this.goal = next
    this.send('session:goal', next)
  }

  private applyGoal(change: GoalChange): void {
    if (change !== undefined) this.setGoal(change)
  }

  /**
   * A turn ended with a goal live: its outcome is the last `goal_status` row cli.js wrote,
   * which can trail the `result` by a moment, so the read retries. No row (an interrupted
   * turn, a pause) leaves the goal as the frames put it.
   */
  private settleGoalFromTranscript(): void {
    const goal = this.goal
    const sessionId = this.sessionId
    if (!goal || !sessionId || (goal.status !== 'active' && goal.status !== 'paused')) return
    void (async () => {
      for (const delay of [0, 300, 1200]) {
        if (delay) await new Promise((resolve) => setTimeout(resolve, delay))
        if (this.disposed || this.goal?.setAt !== goal.setAt) return
        const row = await readLastGoalStatus(this.transcriptPathFor(sessionId))
        const change = row ? applyGoalStatusRow(this.goal, row, Date.now()) : undefined
        if (change !== undefined) {
          this.setGoal(change)
          return
        }
      }
    })()
  }

  /** The main agent is working: flip the idle session to running (status, turn clock, status line). */
  private beginMainTurn(): void {
    // A Stop hides only the stopped turn's own teardown error (its `result` came
    // before this idle → running flip). A turn cli.js starts by itself after it
    // (a spared background agent's report waking the session) is a new turn whose
    // errors must show; `run()` clears the flag for a user prompt the same way.
    this.wasInterrupted = false
    this.isProcessing = true
    this.turnStartedAtMs = Date.now()
    this.sendStatus()
    this.send('session:status-line', this.buildStatusLineFromAccumulators())
  }

  /** Route a single CLI stream-json message to the appropriate handler.
   *  The `SDKMessage` union is keyed on `type`, so each `case` below
   *  narrows the branch to the matching variant without hand-casting. */
  private async dispatchMessage(msg: SDKMessage, stderrChunks: string[]): Promise<void> {
    const type = msg.type

    // Session-wide bootstrap: capture session_id / slug / init payload.
    // These run regardless of the per-type handler because the first message
    // can arrive under any `type` that includes session_id.
    this.captureSessionBootstrap(msg, type)

    // Any assistant or stream content means we're processing a turn. Covers
    // the queued-prompt case: a second prompt pushed onto the message channel
    // while the first was in flight doesn't get its own run() turn-start (the
    // channel push already happened), so this is where its turn actually
    // starts once cli.js begins working on it.
    //
    // Only the MAIN agent's frames: a background agent keeps streaming while the
    // session is idle (an idle self-resume, or a child still working after the
    // turn ended), and its frames would otherwise flip the idle session to
    // "running" — Stop button, typing indicator, turn clock, a prompt queued
    // behind no turn — until some later result reset it. "An agent is working"
    // is the task roster's to say, not the main turn's.
    if (
      (type === 'assistant' || type === 'stream_event') &&
      !this.isProcessing &&
      !msg.parent_tool_use_id &&
      !msg.agent_id
    ) {
      this.beginMainTurn()
    }

    switch (msg.type) {
      case 'assistant':
        this.handleAssistantMessage(msg)
        return
      case 'user':
        await this.handleUserMessage(msg)
        return
      case 'stream_event':
        this.handleStreamEvent(msg)
        return
      case 'tool_progress':
        this.handleToolProgress(msg)
        return
      case 'system':
        this.handleSystemMessage(msg)
        return
      case 'control_response':
        // NOTE: currently unreachable. sdk/query.ts's handleInbound consumes
        // every `control_response` via ControlChannel.handleResponse and returns
        // before pushing to the queue, so dispatchMessage never sees one — the
        // session:error surfacing in handleControlResponse cannot fire from here.
        // Control errors DO surface as rejections of the specific awaited control
        // request. Making the generic surfacing fire would need a control-error
        // hook exposed from the SDK layer (sdk/control.ts); left in place as a
        // forward-compat safety net if query.ts ever routes these up.
        this.handleControlResponse(msg)
        return
      case 'rate_limit_event':
        this.handleRateLimitEvent(msg)
        return
      case 'bash_output':
        this.handleBashOutput(msg)
        return
      case 'command_lifecycle':
        this.handleCommandLifecycle(msg)
        return
      case 'result':
        this.handleResultMessage(msg, stderrChunks)
        return
      default:
        // Unknown top-level type. Swallow — forward-compat; if it matters the
        // wire log has it. Logging here would spam on newly-added stream
        // types; use DEBUG_SDK=1 on the SDK side to surface those.
        return
    }
  }

  /**
   * Extract session_id, init metadata (slash commands, skills, mcp_servers,
   * permissionMode), and slug from whichever message carries them first.
   *
   * The session_id latch and the system/init capture are INDEPENDENT. They used
   * to be nested — init metadata was only read from the first message that also
   * established the session id — and a frame that carries a `session_id` and
   * lands BEFORE `system/init` on every turn tripped that latch first, so the
   * init branch never ran at all. The retired `queue-control` patch's
   * `queued_command_consumed` was that frame; today `command_lifecycle`
   * `queued`/`started` are, since every user frame carries a uuid.
   */
  private captureSessionBootstrap(msg: SDKMessage, type: string): void {
    const isInit = type === 'system' && (msg as SystemMessage).subtype === 'init'

    if (msg.session_id && !this.sessionId) {
      this.sessionId = msg.session_id
      this.sendStatus()
    }

    if (isInit) {
      const sys = msg as SystemMessage
      // Resolved canonical model id ("default" → "claude-opus-5[1m]"), which
      // `effectiveModel` follows for every alias. cli.js re-emits system/init
      // at the head of EVERY turn carrying the model actually in force (verified
      // on 2.1.268: --model haiku → "claude-haiku-4-5-20251001", then a set_model
      // to "default" → "claude-opus-5[1m]" on the next turn), so this is
      // re-captured every time and a mid-session setModel self-heals.
      if (sys.model && sys.model !== this.resolvedModelId) {
        // A change cli.js made by itself (`/model`, a refusal fallback): the learned window
        // was the previous model's. (setModel already nulled the id and re-armed.)
        if (this.resolvedModelId !== null) this.resetContextProbe()
        this.resolvedModelId = sys.model
        // The window just changed — re-emit the derived figures.
        this.send('session:status-line', this.buildStatusLineFromAccumulators())
        this.sendMetering()
      }

      if (!this.initCaptured) {
        this.initCaptured = true
        // CLI-only commands that produce no output through the SDK
        const CLI_ONLY = new Set(['context', 'cost', 'login', 'logout', 'release-notes', 'doctor'])
        const raw = sys.slash_commands || []
        const cliCommands = raw
          .filter((name) => !CLI_ONLY.has(name))
          .map((name) => ({ name: name.startsWith('/') ? name : '/' + name }))
        // cli.js's list plus the catalog's typed-invocable names it lacks (the catalog is
        // what the other engines' menus are built from, so every engine offers the same set).
        let catalogCommands: ReturnType<typeof claudeSkillSlashCommands> = []
        let catalogNames = new Set<string>()
        try {
          const { entries } = resolveClaudeSkillCatalog(this.cwd)
          catalogCommands = claudeSkillSlashCommands(entries)
          catalogNames = new Set(entries.map((e) => '/' + e.name))
        } catch (err) {
          logger.warn('ClaudeSession', `skill catalog failed: ${err}`)
        }
        this.send('session:slash-commands', mergeSlashCommandLists(cliCommands, catalogCommands))
        // The cache seeds the next session, whatever its folder: keep cli.js's built-ins,
        // bundled skills and MCP prompts, not this folder's skills (create-session re-adds
        // the new folder's).
        saveSlashCommands(cliCommands.filter((c) => !catalogNames.has(c.name)))

        const mcpServers = sys.mcp_servers || []
        this._initMcpServers = mcpServers
        logger.debug(
          'ClaudeSession',
          `init mcp_servers (${mcpServers.length}): ${JSON.stringify(mcpServers).slice(0, 500)}`
        )
        if (mcpServers.length > 0) {
          this.send('session:mcp-servers', mcpServers)
        }

        // Sync permission mode from init — the CLI may have rejected the
        // requested mode (e.g. auto-mode gate/model check failed) and fallen
        // back to default.
        const initMode = sys.permissionMode
        if (initMode && initMode !== this.permissionMode) {
          this.permissionMode = initMode
          this.send('session:permission-mode', initMode)
        }
      }
    }

    if (msg.slug && !this.slug) {
      this.slug = msg.slug
    }
  }

  private handleAssistantMessage(msg: AssistantMessage): void {
    // Aliased to the agent's origin: a resumed run's partials arrive under the
    // SendMessage call's id while its completed message arrives under the
    // original Agent call's, and both belong on the one card (ADR-073).
    const parentToolUseId = this.resolveTaskOwner(msg.parent_tool_use_id ?? undefined)
    const isSidechain = !!parentToolUseId

    // `/goal` prints its reply as an assistant frame; the frame still renders as before.
    const goalText = goalCommandText(msg as unknown as Record<string, unknown>)
    if (goalText !== null) this.applyGoal(applyGoalCommand(this.goal, goalText, Date.now()))

    // cli.js surfaces API failures (401/auth, rate_limit, overloaded, …) as a
    // synthetic "assistant" frame. On disk the frame is flagged
    // `isApiErrorMessage`, but the SDK stdout frame omits that field and instead
    // carries a top-level `error` code (e.g. "authentication_failed"); the
    // benign "No response requested." synthetic message has no `error`, so the
    // field's presence is the reliable live discriminator. We emit a structured
    // `api_error` block (matching history-reload rendering and giving the auth
    // variant its Login action) instead of plain text. Main channel only —
    // subagent errors fall through to the normal text path. See ADR-014.
    const isApiErrorFrame = msg.isApiErrorMessage === true || typeof msg.error === 'string'
    if (isApiErrorFrame && !parentToolUseId) {
      const errMsg = this.transformApiErrorMessage(msg)
      if (errMsg) {
        this.upsertMessage(errMsg)
        this.send('session:message', errMsg)
        // ADR-068 §4: the block stays in the transcript as DATA; the OWED
        // SIGN-IN is a separate fact every engine now reports the same way, so
        // the one row and the one dialog serve Claude too. Only the
        // `authentication` class — a rate limit is not a sign-in problem.
        //
        // ADR-070 §1: the block's own `errorMessage` also rides on the event, so
        // the row's disclosure reads cli.js's words on Claude exactly as it reads
        // the vendor's on the other three. The block carries the provider too
        // (see `transformApiErrorMessage`) — the event's copy is nulled when the
        // failure settles and the block's is not.
        const authBlock = errMsg.content.find(
          (block) => block.type === 'api_error' && block.errorType === 'authentication'
        )
        if (authBlock) {
          this.send('session:auth-required', {
            providerId: ANTHROPIC_AUTH_PROVIDER_ID,
            ...(authBlock.type === 'api_error' && authBlock.errorMessage
              ? { message: authBlock.errorMessage }
              : {})
          })
        }
        return
      }
    }

    const chatMsg = transformAssistantMessage(msg)

    // Accumulate usage from every assistant message (main + sidechain)
    const hadUsage = this.accumulateUsage(msg, isSidechain)

    if (chatMsg) {
      if (!parentToolUseId && typeof msg.uuid === 'string') {
        this.wireUuidToMessageId.set(retractionKey(msg.uuid), chatMsg.id)
      }
      const snapshot = this.itemStreams.handleSnapshot(chatMsg, parentToolUseId)
      if (snapshot !== 'none') {
        if (hadUsage && !parentToolUseId) this.scheduleStatusLineUpdate()
        return
      }
      if (parentToolUseId) {
        this.send('session:subagent-message', { toolUseId: parentToolUseId, message: chatMsg })
      } else {
        this.upsertMessage(chatMsg)
        this.send('session:message', chatMsg)
        // Only update status line when usage actually changed (final message per API call)
        if (hadUsage) this.scheduleStatusLineUpdate()
      }
    }
  }

  private handleStreamEvent(msg: StreamEventMessage): void {
    const event = msg.event
    if (!event) return
    const owner = this.streamEventOwner(msg)
    if (owner === null) return
    this.itemStreams.handleEvent(event, owner)
  }

  /**
   * The item lane a stream event belongs to: a sub-agent's card, `undefined`
   * for the main agent, or `null` for a sub-agent frame nothing can place
   * (see {@link streamEventParent}). An agent_id-only frame goes through the
   * same origin the agent's snapshots resolve to — `originByTaskId` first,
   * then `taskIdMap` (which the spawn's tool_result also feeds).
   */
  private streamEventOwner(msg: StreamEventMessage): string | undefined | null {
    const toolUseId = streamEventParent(
      msg,
      (agentId) => this.originByTaskId.get(agentId) ?? this.taskIdMap.get(agentId)
    )
    if (toolUseId !== null) return this.resolveTaskOwner(toolUseId)
    const agentId = msg.agent_id ?? ''
    if (!this.unplacedAgentIds.has(agentId)) {
      this.unplacedAgentIds.add(agentId)
      logger.debug(
        'ClaudeSession',
        `dropping stream events of unknown agent ${agentId} (no parent_tool_use_id)`
      )
    }
    return null
  }

  private handleToolProgress(msg: ToolProgressMessage): void {
    const reportedId = msg.tool_use_id || ''
    const toolUseId = this.resolveTaskOwner(reportedId) || ''
    // A resumed run's clock is reported against the SendMessage call, whose
    // tool_name is "SendMessage". The row it lands on is the Agent call's, so
    // the name is withheld and the reducer's merge keeps the origin's; only the
    // elapsed time is this run's to report (ADR-073).
    const aliased = toolUseId !== reportedId
    this.send('session:task-progress', {
      toolUseId,
      ...(aliased ? {} : { toolName: msg.tool_name || '' }),
      parentToolUseId: this.resolveTaskOwner(msg.parent_tool_use_id ?? undefined) ?? null,
      elapsedTimeSeconds: msg.elapsed_time_seconds || 0
    })
  }

  private handleSystemMessage(msg: SystemMessage): void {
    if (msg.subtype === 'status') {
      // `requesting` is emitted as a main-agent model round starts (a subagent's
      // rounds emit none), and cli.js drains its queue only at that point — so a
      // hand-back notification seen BEFORE it was folded into the round, and one
      // seen after it is still waiting. Deliberately NOT the round's first
      // `message_start` / assistant frame: those trail the request by seconds, and
      // a notification landing in that gap would be cleared although the request
      // (and the drain) were already past.
      if (msg.status === 'requesting') {
        this.pendingHandbackWake = false
        // A main-agent model round has begun, so the main agent is working: say so
        // now rather than at the round's first content frame (seconds later). It is
        // the extra turn a hand-back promised (so the renderer's fallback timer for
        // a turn that never comes is not racing a slow first token), and any turn
        // cli.js starts by itself behind an intermediate `result` — a background
        // task's notification continuing the work — whose gap would otherwise read
        // as `idle`: the dot blinking idle between two running stretches. A
        // subagent's rounds emit no `requesting` (a frame that names an agent is
        // ignored all the same), and the zero-turn pointer result emits none.
        if (!this.isProcessing && !msg.parent_tool_use_id && !msg.agent_id) this.beginMainTurn()
      }
      const newMode = msg.permissionMode
      if (newMode && newMode !== this.permissionMode) {
        this.permissionMode = newMode
        this.send('session:permission-mode', newMode)
      }
      return
    }
    if ((msg.subtype as string) === 'informational') {
      const content = (msg as unknown as { content?: unknown }).content
      if (typeof content === 'string') this.applyGoal(applyGoalInformational(this.goal, content))
      return
    }
    if ((msg.subtype as string) === 'peer_message_hold') {
      this.handlePeerMessageHold(msg as unknown as Record<string, unknown>)
      return
    }
    if (msg.subtype === 'task_notification') {
      this.handleTaskNotification(msg)
      return
    }
    if (msg.subtype === 'task_started') {
      this.handleTaskStarted(msg)
      return
    }
    if (msg.subtype === 'task_progress') {
      this.handleTaskProgressSnapshot(msg)
      return
    }
    if (msg.subtype === 'task_updated') {
      this.handleTaskUpdated(msg)
      return
    }
    if (msg.subtype === 'model_refusal_fallback' || msg.subtype === 'model_fallback') {
      this.handleModelFallback(msg)
      return
    }
    if (msg.subtype === 'permission_denied') {
      this.handlePermissionDecision(msg)
      return
    }
    if (msg.subtype === 'compact_boundary') {
      // cli.js compacted the transcript (docs/protocol-cc/04-system-subtypes.md
      // § 4.8). It was dropped live and only ever appeared on a JSONL reload, so
      // the conversation silently lost its history mid-session with no marker at
      // all until the next open. The `compact_metadata` carries no summary text,
      // so this is the HAIRLINE form of the separator; the expandable amber card
      // is what the reload path builds from the `isCompactSummary` user line
      // that follows.
      //
      // Idempotent by id: the reload path keys the same boundary off `uuid`, so
      // a session that compacts and is then reopened shows ONE separator.
      const boundary: ChatMessage = {
        id: typeof msg.uuid === 'string' ? msg.uuid : `compact-${uuid()}`,
        role: 'system',
        content: [{ type: 'compact_separator' }],
        timestamp: Date.now()
      }
      this.upsertMessage(boundary)
      this.send('session:message', boundary)
      return
    }
    // Unknown / init — init is already consumed in captureSessionBootstrap.
    // Fall through silently.
  }

  /**
   * The fate of a message we sent, keyed by the `uuid` its user frame carried
   * (docs/protocol-cc/03-inbound-messages.md §3.21). Only a queued item's uuid
   * is known to the queue — it is the item's `itemId` — so the frames for an
   * ordinary send, and for commands cli.js enqueues itself, fall through the
   * lookups as no-ops.
   *
   * - `started` is the consumption point: cli.js folded the message into the
   *   running turn at a tool boundary (the frame follows that boundary's
   *   tool_result), or drained it as a fresh turn's prompt. The reducer appends
   *   the steer bubble when the consumed item is broadcast, so consuming HERE
   *   is what puts the bubble where the model actually read the message.
   * - `cancelled` / `discarded` / `refused` mean the message will not run.
   *   Only a still-queued item changes: `cancelled` also arrives after
   *   `started` when the consuming turn is aborted, and a consumed item stays
   *   consumed. Our own `cancel_async_message` emits `cancelled` too, before its
   *   response — `recallById` makes that a single transition either way.
   * - `discarded` (the session ended with it queued) and `refused` (cli.js
   *   declined it) happen without the user asking, so they say so.
   * - `queued` and `completed` change nothing here.
   */
  private handleCommandLifecycle(msg: CommandLifecycleMessage): void {
    const itemId = msg.command_uuid
    if (typeof itemId !== 'string') return
    // A message from another session ClaudeUI delivered (slice 1a): `started` is
    // the model reading it; refused / discarded / cancelled mean it never will.
    if (this.pendingNonUser.has(itemId)) {
      if (msg.state === 'started') {
        this.pendingNonUser.delete(itemId)
        // cli.js reads it now: tainted from here, even when the user's own queued
        // prompt (consumed earlier) had just cleaned the ledger.
        this.originLedger.nonUserDelivered()
      } else if (msg.state === 'refused') this.reholdNonUser(itemId, 'Claude Code refused it')
      else if (msg.state === 'discarded' || msg.state === 'cancelled')
        this.reholdNonUser(itemId, 'the session ended before it could run')
      return
    }
    switch (msg.state) {
      case 'started': {
        const item = this.queue.consumeById(itemId)
        if (!item) {
          // A prompt this session sent directly is not a queue item either: it is no peer message.
          if (!this.sentUuids.has(itemId)) void this.noteNativePeerTurn(itemId)
          return
        }
        this.recordConsumedPrompt(item)
        this.queue.emit()
        return
      }
      case 'cancelled':
        if (this.queue.recallById(itemId)) this.queue.emit()
        return
      case 'discarded':
      case 'refused': {
        const item = this.queue.recallById(itemId)
        if (!item) return
        this.queue.emit()
        const preview = item.text.length > 60 ? `${item.text.slice(0, 57)}...` : item.text
        const why =
          msg.state === 'refused'
            ? 'Claude Code refused it'
            : 'the session ended before it could run'
        this.send(
          'session:warning',
          preview
            ? `Queued message "${preview}" was not delivered: ${why}.`
            : `A queued message was not delivered: ${why}.`
        )
        return
      }
      default:
        return
    }
  }

  /**
   * The CLI silently swapped models mid-session: `model_refusal_fallback`
   * (safety refusal → permanent swap for the session) or `model_fallback`
   * (availability error → swap for this turn only). Surface it as a warning
   * banner so the user knows which model is actually answering — without this,
   * the only trace is the `model` field on subsequent assistant messages.
   * Shapes in docs/protocol-cc/04-system-subtypes.md §4.20–4.21.
   */
  private handleModelFallback(msg: SystemMessage): void {
    const text = modelFallbackText(msg)
    logger.warn(
      'ClaudeSession',
      `${msg.subtype}: ${msg.original_model} -> ${msg.fallback_model} (trigger=${msg.trigger})`
    )
    this.send('session:warning', text)

    // Refusal retraction: evict the refused partial (and its tombstoned tool
    // results) from transcript state. Unknown uuids are a no-op per protocol.
    // Sent even when nothing resolves — the renderer also clears any streamed
    // partial text the retracted message left behind.
    if (msg.subtype === 'model_refusal_fallback') {
      const messageIds = retractedMessageIds(msg, (key) => this.wireUuidToMessageId.get(key))
      if (messageIds.length > 0) {
        this.messageHistory = this.messageHistory.filter((m) => !messageIds.includes(m.id))
      }
      this.itemStreams.retract(messageIds)
      this.send('session:messages-retracted', { messageIds })
    }
  }

  /**
   * A tool call refused BEFORE any prompt was raised — cli.js's
   * `permission_denied` (docs/protocol-cc/04-system-subtypes.md §4.25).
   *
   * Claude is the one engine whose auto-mode judge we do not run ourselves: the
   * two-stage classifier lives inside cli.js, so this frame is the ONLY way its
   * verdict reaches a card. Without it an auto-mode block showed up as a bare
   * `is_error` tool_result with no reason and no reviewer — where pi and opencode
   * both render a verdict. cli.js emits no frame for an allow.
   *
   * Which block a frame becomes — a verdict or a denial — is decided entirely by
   * `permissionDecisionBlock` in `claude-permission-decision.ts`, which owns the
   * wire contract; this method only narrows, logs and sends.
   *
   * Frames from INSIDE a subagent carry `agent_id` and go out on the same two
   * channels: the reducer binds by `tool_use_id`, searching the subagent
   * buckets after the top-level transcript, so no owner id is needed. No hold
   * is needed either. The subagent's `assistant` line carrying the `tool_use`
   * precedes the frame on stdout (probed 2.1.280, same order as a top-level
   * call), and every stdout line is handled synchronously and in order, so the
   * call is already in `subagentMessages` when the frame folds.
   */
  /** A top-level call's input, for the after-the-fact approval's nudge (ADR-091 part 6). */
  private toolInputOf(toolUseId: string): Record<string, unknown> | undefined {
    for (let i = this.messageHistory.length - 1; i >= 0; i--) {
      for (const b of this.messageHistory[i].content) {
        if (b.type === 'tool_use' && b.toolUseId === toolUseId) return b.toolInput
      }
    }
    return undefined
  }

  private handlePermissionDecision(msg: SystemMessage): void {
    const frame = readPermissionDecisionFrame(msg as unknown as Record<string, unknown>)
    if (!frame) {
      logger.debug(
        'ClaudeSession',
        `${msg.subtype} with no tool_use_id/uuid — nothing to bind it to`
      )
      return
    }
    if (frame.agentId) {
      logger.debug(
        'ClaudeSession',
        `${msg.subtype} for ${frame.toolUseId} decided inside subagent ${frame.agentId}`
      )
    }

    const block = permissionDecisionBlock(frame)
    if (block.type === 'tool_review') {
      logger.info(
        'ClaudeSession',
        `auto-mode BLOCK${block.rule ? ` (rule=${block.rule})` : ''} ${msg.tool_name ?? '?'}`
      )
      this.send('session:tool-review', { toolUseId: frame.toolUseId, review: block })
      // ADR-091 part 6 — approvable after the fact, as a nudge only: cli.js
      // owns this judge, so no grant can clear the retry (ADR-076); the
      // user's own message is what its judge reads.
      if (block.decision === 'denied') {
        const label = frame.agentId ? this.taskDescriptions.get(frame.agentId)?.description : ''
        this.blockedCalls.record(
          frame.toolUseId,
          {
            toolName: msg.tool_name ?? 'tool',
            input: this.toolInputOf(frame.toolUseId) ?? {},
            review: block,
            ...(label ? { agentLabel: label } : {})
          },
          false
        )
      }
      return
    }

    const denial = block
    logger.info(
      'ClaudeSession',
      `pre-ask denial (${denial.source}) ${msg.tool_name ?? '?'}${denial.reason ? ` — ${denial.reason}` : ''}`
    )
    this.send('session:permission-denial', { toolUseId: frame.toolUseId, denial })
  }

  /**
   * `task_started` is emitted the moment cli.js spawns a background Bash or
   * Agent task — BEFORE the corresponding tool_result arrives. It carries
   * task_id ↔ tool_use_id directly, so we can register the mapping early and
   * stop depending on the regex-extraction inside detectTaskMapping for the
   * notification plumbing. (We still need recordBackgroundOutput for the
   * output file path, which only ships in tool_result.)
   *
   * Also relayed to the renderer as `session:task-started` — the only
   * reliable "this task is running" signal since 2.1.219 made Agent/Task
   * background-by-default: the tool_use input usually omits
   * `run_in_background`, and the immediate "Async agent launched
   * successfully" tool_result would otherwise read as completion. The
   * renderer treats a task as running until the matching `session:task-
   * notification` arrives, regardless of tool_result/background-flag state.
   */
  private handleTaskStarted(msg: SystemMessage): void {
    const taskId = msg.task_id || ''
    const toolUseId = msg.tool_use_id || ''
    if (!taskId || !toolUseId) return
    this.taskIdMap.set(taskId, toolUseId)

    const taskType = msg.task_type || ''
    if (msg.parent_task_id || (msg.spawn_depth ?? 1) > 1) this.nestedTaskIds.add(taskId)
    // Foreground or background, when cli.js says: only a foreground task can
    // be sent to the background, so this gates the card's button.
    const background =
      typeof msg.is_backgrounded === 'boolean' ? { isBackgrounded: msg.is_backgrounded } : {}
    if (msg.is_backgrounded === true) this.backgroundedTaskIds.add(taskId)
    else if (msg.is_backgrounded === false) this.backgroundedTaskIds.delete(taskId)
    this.taskDescriptions.set(taskId, { taskType, description: msg.description || '' })
    // An ambient task is cli.js housekeeping (an artifact's comment watcher, a
    // skip_transcript task): it can stay armed for the whole session, and every
    // busy predicate upstream skips it, so it never counts as work in flight.
    const wakesParent = taskWakesParent(taskType) && msg.ambient !== true
    const origin =
      this.originByTaskId.get(taskId) ?? this.sidecarOrigin(taskId, taskType, toolUseId)

    // First run: this call IS the agent's identity.
    if (origin === undefined) {
      this.originByTaskId.set(taskId, toolUseId)
      this.runCountByOrigin.set(toolUseId, 1)
      this.liveTasks.set(taskId, { owner: toolUseId, taskType, wakes: wakesParent })
      this.send('session:task-started', {
        toolUseId,
        taskId,
        taskType,
        runIndex: 1,
        ...background,
        wakesParent,
        startedAt: Date.now()
      })
      return
    }

    this.liveTasks.set(taskId, { owner: origin, taskType, wakes: wakesParent })

    // A start we have already counted — the same call re-reported. Re-arm the
    // card (the record may have been dropped by a notification) without
    // inflating the run counter, so a replayed event can't read as a resume.
    const known = toolUseId === origin || this.runAliasByToolUseId.get(toolUseId) === origin
    if (known) {
      this.send('session:task-started', {
        toolUseId: origin,
        taskId,
        taskType,
        runIndex: this.runCountByOrigin.get(origin) ?? 1,
        ...background,
        wakesParent,
        startedAt: Date.now()
      })
      return
    }

    // A resume: a new tool call (the SendMessage) started another run of an
    // agent we already know. Alias it so this run's output, tool results and
    // terminal event all land on the card that spawned the agent.
    this.runAliasByToolUseId.set(toolUseId, origin)
    const runIndex = (this.runCountByOrigin.get(origin) ?? 1) + 1
    this.runCountByOrigin.set(origin, runIndex)
    this.send('session:task-started', {
      toolUseId: origin,
      taskId,
      taskType,
      runToolUseId: toolUseId,
      runIndex,
      ...background,
      wakesParent,
      startedAt: Date.now()
    })
  }

  /**
   * A running task moved to the background: "Send to background" on any
   * client, or any other path cli.js takes to background it. cli.js reports
   * the flip as a `task_updated` patch (`is_backgrounded: true`) and sends it
   * before it answers `background_tasks` (docs/protocol-cc/04-system-subtypes.md
   * §4.6). Re-arm the task's record as backgrounded so every client's card
   * leaves the foreground state. It is the same run, so the run counter is
   * unchanged (ADR-073).
   */
  private reportBackgrounded(taskId: string): void {
    const live = this.liveTasks.get(taskId)
    if (!live) return
    this.send('session:task-started', {
      toolUseId: live.owner,
      taskId,
      taskType: live.taskType,
      runIndex: this.runCountByOrigin.get(live.owner) ?? 1,
      isBackgrounded: true,
      wakesParent: live.wakes,
      // Read only when the record was dropped: a re-arm of the same run keeps
      // that run's clock in the reducer.
      startedAt: Date.now()
    })
  }

  /**
   * The origin of an agent this object has never seen start, from the agent's
   * `.meta.json` sidecar — or undefined, meaning this call is its first run.
   *
   * Only a session that resumed a transcript can meet an agent spawned by an
   * earlier process, and the transcript seed (ADR-073 §5) already names every
   * agent the MAIN agent spawned. What it cannot name is a NESTED agent: that
   * spawn lives in the spawning sub-agent's transcript. When SendMessage
   * resumes one, its task_started carries the SendMessage call's id while the
   * relay parents its snapshots to the origin it reads from this same sidecar
   * (ADR-078). A sidecar id that differs from the call's is therefore a
   * resume; one that matches is the spawn itself.
   *
   * Recorded in `originByTaskId`, so the file is read at most once per agent:
   * a miss makes this call the origin in the caller, which records it too.
   */
  private sidecarOrigin(taskId: string, taskType: string, toolUseId: string): string | undefined {
    if (!this.resumeSessionId || taskType === 'local_bash') return undefined
    // The transcript cli.js is writing now — the one whose sidecars it reads.
    const sidecar = readAgentSidecar(
      this.transcriptPathFor(this.sessionId ?? this.resumeSessionId),
      taskId
    )
    if (!sidecar) {
      logger.debug(
        'ClaudeSession',
        `no sidecar for unknown agent ${taskId}; ${toolUseId} is its origin`
      )
      return undefined
    }
    if (sidecar.toolUseId === toolUseId) return undefined
    logger.debug(
      'ClaudeSession',
      `agent ${taskId} (depth ${sidecar.spawnDepth ?? '?'}, parent ${sidecar.parentAgentId ?? 'main'}) resumed by ${toolUseId}; origin ${sidecar.toolUseId} from its sidecar`
    )
    this.originByTaskId.set(taskId, sidecar.toolUseId)
    return sidecar.toolUseId
  }

  /**
   * `system/task_progress` (§4.7) — the periodic snapshot cli.js already sends
   * and we used to drop on the floor. It is the only live source of a running
   * task's token spend and of the tool it is on right now; `tool_progress`
   * (the separate message handled in handleToolProgress) carries the elapsed
   * clock and nothing else. Both land on `session:task-progress`, each
   * contributing the fields it knows, and the reducer merges them — so neither
   * can blank the other's half of the row.
   */
  private handleTaskProgressSnapshot(msg: SystemMessage): void {
    const toolUseId = this.resolveTaskOwner(msg.tool_use_id || '')
    if (!toolUseId) return

    const rawUsage = msg.usage
    this.send('session:task-progress', {
      toolUseId,
      ...(msg.last_tool_name ? { lastToolName: msg.last_tool_name } : {}),
      ...(rawUsage
        ? {
            usage: {
              totalTokens: rawUsage.total_tokens || 0,
              toolUses: rawUsage.tool_uses || 0,
              durationMs: rawUsage.duration_ms || 0
            }
          }
        : {})
    })
  }

  /**
   * The tool_use id that owns a subagent signal: a resumed run's id maps back
   * to the agent's origin, everything else passes through untouched.
   */
  private resolveTaskOwner(toolUseId: string | undefined): string | undefined {
    if (!toolUseId) return toolUseId
    return this.runAliasByToolUseId.get(toolUseId) ?? toolUseId
  }

  /** The agent id for an owner tool_use id — current run first, then origin. */
  private taskIdForOwner(toolUseId: string): string | null {
    for (const [tid, tuid] of this.taskIdMap.entries()) {
      if (tuid === toolUseId) return tid
    }
    for (const [tid, origin] of this.originByTaskId.entries()) {
      if (origin === toolUseId) return tid
    }
    return null
  }

  /**
   * `task_updated` is the proactive completion signal for background Bash
   * and Agent tasks. cli.js emits it when the task's status transitions
   * (running → completed/killed/failed), and it arrives via `patch.status`.
   * Without handling this, the tool card stays stuck on "running" forever
   * even though the assistant can see the completed status via BashOutput.
   */
  private handleTaskUpdated(msg: SystemMessage): void {
    const taskId = msg.task_id || ''
    const patch = msg.patch
    if (!taskId || !patch) return
    if (patch.is_backgrounded === true) {
      this.backgroundedTaskIds.add(taskId)
      this.reportBackgrounded(taskId)
    }
    if (typeof patch.status !== 'string') return

    const status = patch.status
    // Only act on terminal states. Intermediate transitions (e.g. running →
    // backgrounded) don't imply completion and would wrongly dismiss the UI.
    if (status !== 'completed' && status !== 'killed' && status !== 'failed') return

    // The origin first: after a resume, taskIdMap holds the LATEST run's id,
    // but every renderer key belongs to the agent's origin call (ADR-073).
    const toolUseId = this.originByTaskId.get(taskId) ?? this.taskIdMap.get(taskId) ?? null
    if (!toolUseId) return

    this.itemStreams.sealOwner(toolUseId, true)
    this.markBackgroundDone(toolUseId)
    this.endTask(taskId)

    // Normalize cli.js's "killed" to the SDK's "stopped" vocabulary so the
    // renderer's resolveToolVisualState treats it uniformly.
    const normalized: 'completed' | 'failed' | 'stopped' =
      status === 'killed' ? 'stopped' : (status as 'completed' | 'failed')

    this.send('session:task-notification', {
      taskId,
      toolUseId,
      status: normalized,
      outputFile: this.backgroundFilePaths.get(toolUseId) || '',
      summary: '',
      usage: undefined,
      runIndex: this.runCountByOrigin.get(toolUseId) ?? 1
    })
  }

  private handleTaskNotification(msg: SystemMessage): void {
    const taskId = msg.task_id || ''
    const outputFile = msg.output_file || ''
    // The agent's ORIGIN call owns every renderer key, so it is consulted
    // first: on a resume the wire's own tool_use_id is the SendMessage call's,
    // which no card is keyed by (ADR-073). taskIdMap is the next best thing
    // (populated by task_started/detectTaskMapping), and the wire's
    // tool_use_id (docs/protocol-cc/04-system-subtypes.md §4.4) remains the
    // fallback for the rare case both lookups miss — task_started never
    // arrived, or an earlier stopTask/task_updated race evicted the mapping.
    const matchedToolUseId =
      this.originByTaskId.get(taskId) || this.taskIdMap.get(taskId) || msg.tool_use_id || null
    if (matchedToolUseId) {
      this.itemStreams.sealOwner(matchedToolUseId, true)
      this.markBackgroundDone(matchedToolUseId)
      this.endTask(taskId)
    }

    // cli.js's task_notification carries the run's usage natively (04 §4.4).
    const rawUsage = msg.usage
    const usage = rawUsage
      ? {
          totalTokens: rawUsage.total_tokens || 0,
          toolUses: rawUsage.tool_uses || 0,
          durationMs: rawUsage.duration_ms || 0
        }
      : undefined

    // A SubagentHandback subagent's `summary` is a pointer sentence; its report
    // (and the auto-mode warning on a flagged one) is `handback_report`.
    const report = handbackNotificationFields(msg)
    // A hand-back to the MAIN agent that cli.js has not drained yet starts an
    // extra turn after the parent's next `result` (see pendingHandbackWake). A
    // nested child reports to the subagent that launched it, which is no turn of
    // the main agent's.
    const nested = this.nestedTaskIds.delete(taskId)
    if ((msg.handback === 'send' || msg.handback === 'flagged') && !nested)
      this.pendingHandbackWake = true
    const runIndex = matchedToolUseId ? (this.runCountByOrigin.get(matchedToolUseId) ?? 1) : 1
    this.send('session:task-notification', {
      taskId,
      toolUseId: matchedToolUseId,
      // cli.js reports a free string; its documented values are the terminal statuses.
      status: (msg.status || 'completed') as TaskTerminalStatus,
      outputFile,
      ...report,
      usage,
      ...(matchedToolUseId ? { runIndex } : undefined)
    })

    // The agent note (ADR-088 S4 amendment). This frame IS the live signal:
    // without `--replay-user-messages` cli.js never puts the delivered
    // <task-notification> user message on stdout (docs/protocol-cc/
    // 03-inbound-messages.md §3.4). Only a BACKGROUND run's end reaches the
    // model as a notification; runs the model never sees (`skip_transcript`,
    // `ambient`) get none. Text is built from the frame's own fields.
    const backgrounded = this.backgroundedTaskIds.delete(taskId)
    if (!taskId || !backgrounded || msg.skip_transcript === true || msg.ambient === true) return
    const status = taskTerminalStatus(msg.status) ?? 'completed'
    // A flagged report keeps its security warning above it, as on the card.
    const summary = report.warning
      ? `Security warning: ${report.warning}\n\n${report.summary}`
      : report.summary
    // The title is cli.js's own `<summary>` line, rebuilt from task_started's
    // description — never this frame's `summary`, which for an agent is its
    // (model-authored) result. It stays in the note's text below.
    const known = this.taskDescriptions.get(taskId)
    const titleLine = known ? liveTaskNoteSummary({ ...known, status }) : null
    this.emitAgentNote(
      taskId,
      runIndex,
      typeof msg.uuid === 'string' && msg.uuid ? msg.uuid : uuid(),
      taskNotificationNoteTitle({ taskId, status, summary: titleLine ?? '', outputFile, raw: '' }),
      taskNotificationNoteText({ taskId, status, summary, usage }),
      Boolean(report.warning)
    )
  }

  /**
   * One agent note per task run, from whichever signal arrives first: the
   * `system/task_notification` frame (always, live) or the delivered XML user
   * message (only when cli.js replays user messages). The second is dropped.
   */
  private emitAgentNote(
    taskId: string | undefined,
    runIndex: number,
    id: string,
    title: string,
    text: string,
    alert = false
  ): void {
    if (taskId) {
      const key = `${taskId}#${runIndex}`
      if (this.notedTaskRuns.has(key)) return
      this.notedTaskRuns.add(key)
    }
    const note = agentNoteMessage({ id, title, text, timestamp: Date.now(), alert })
    this.upsertMessage(note)
    this.send('session:message', note)
  }

  private handleControlResponse(msg: ControlResponseMessage): void {
    const response = msg.response
    if (!response || response.subtype !== 'error') return
    const errText =
      typeof response.error === 'string' ? response.error : JSON.stringify(response.error, null, 2)
    logger.error('ClaudeSession', `Control response error: ${errText}`)
    this.send('session:error', `SDK control error: ${errText}`)
  }

  private handleRateLimitEvent(msg: RateLimitEventMessage): void {
    // Real-time rate limit data from inference response headers — no extra
    // API call needed. cli.js sends one whenever a window's rounded percentage
    // or reset time moves (docs/protocol-cc/03-inbound-messages.md §3.11).
    const windows = msg.rate_limit_info?.unifiedWindows
    if (windows) usageFetcher.updateFromRateLimitWindows(windows)
  }

  private handleBashOutput(msg: BashOutputMessage): void {
    // Live bash output from the bash-output-streaming patch.
    const toolUseId = msg.tool_use_id || ''
    if (!toolUseId) return
    this.send('session:bash-output', {
      toolUseId,
      output: msg.output || '',
      totalLines: msg.total_lines || 0,
      totalBytes: msg.total_bytes || 0
    })
  }

  private handleResultMessage(msg: ResultMessage, stderrChunks: string[]): void {
    // total_cost_usd / modelUsage are CUMULATIVE WITHIN this cli.js process —
    // REPLACE the live overlay, never add (see the field doc comment on
    // liveTotalCostUsd/liveModelCosts for the full explanation of why `+=`
    // here was a real bug: turn N would re-add the whole running total).
    const cost = msg.total_cost_usd || 0
    this.liveTotalCostUsd = cost

    const modelUsage = msg.modelUsage
    if (modelUsage && typeof modelUsage === 'object') {
      const next = new Map<string, number>()
      for (const [modelId, usage] of Object.entries(modelUsage)) {
        const modelCost = typeof usage?.costUSD === 'number' ? usage.costUSD : 0
        next.set(modelId, modelCost)
      }
      this.liveModelCosts = next
    } else {
      // No per-model breakdown on this result — attribute the whole turn's
      // cost to the currently selected model rather than dropping it.
      //
      // Keyed on the id init resolved, never the alias: `default` is not a
      // model, so it prices as the $3/$15 unknown-model guess if this map ever
      // reaches the pricing table, and it renders as "default" in the cost
      // breakdown either way. The respawn-boundary fold above copies these keys
      // straight into modelCostBase, so an alias here outlives the process that
      // produced it.
      //
      // Not `effectiveModel`: that keeps a concrete pick's own spelling and an
      // alias's `[1m]` for the window, while a cost KEY is the id cli.js reported.
      this.liveModelCosts = new Map([[this.resolvedModelId ?? this.model, cost]])
    }

    // The pointer result of a SubagentHandback notification (zero turns, no
    // model round) is NOT a turn end: the hand-back prompt that woke the parent
    // is its own turn, with its own result. Treating this one as a turn end
    // would flip a running parent to idle, flush its queue and raise "Ready for
    // input" for nothing. The cost above is cumulative and identical to the
    // previous result's, so only the status line needs the (unchanged) figure.
    if (isHandbackPointerResult(msg)) {
      this.sendStatus()
      return
    }

    this.itemStreams.sealOwner(undefined)
    this.isProcessing = false

    // NOTE (Phase 7): Claude usage_event rows are NOT recorded live here.
    // The streaming `usage` is cumulative-within-a-message and the JSONL is the
    // codebase's source of truth for Claude tokens (accInputTokens is overwritten
    // from computeTokenMetrics below). Claude usage_event rows come from the
    // Pass-2 reconciler (block-usage JSONL parse → insertUsageEvents per message,
    // source 'backfill', dedup by message_id) — authoritative + per-message.

    // Handle error results
    const subtype = msg.subtype
    if (subtype && subtype !== 'success') {
      // When the user clicked Stop, the SDK sends error results as it tears
      // down the interrupted turn. These aren't real failures — suppress.
      if (!this.wasInterrupted) {
        const errors = msg.errors || []
        const stderrContext =
          stderrChunks.length > 0 ? '\n\nCLI stderr:\n' + stderrChunks.slice(-20).join('\n') : ''
        if (errors.length) {
          logger.error('ClaudeSession', `Result error: ${errors.join('; ')}`)
          this.send('session:error', errors.join('; ') + stderrContext)
        } else {
          const fallback = `Session ended with status: ${subtype}`
          logger.error('ClaudeSession', fallback)
          this.send('session:error', fallback + stderrContext)
        }
      }
    }

    // Accumulate duration from result — this turn just completed, so it's
    // no longer in flight (turnStartedAtMs → null) and its wall-clock cost
    // moves from the live "in flight" delta into the completed-turns total.
    const resultDurationMs = msg.duration_ms || 0
    const resultApiDurationMs = msg.duration_api_ms || 0
    this.accTotalDurationMs += resultDurationMs
    this.accTotalApiDurationMs += resultApiDurationMs
    this.turnStartedAtMs = null

    this.send('session:result', {
      totalCostUsd: this.totalCostUsd,
      durationMs: resultDurationMs,
      result: msg.result || '',
      sessionId: this.sessionId,
      // The flag stays set: the extra turn's first round clears it.
      ...(this.pendingHandbackWake ? { pendingWake: true } : undefined)
    })
    this.sendStatus()
    this.resetInactivityTimer()
    this.settleGoalFromTranscript()

    // Cancel any pending debounced update — we'll send one immediately.
    if (this.statusLineTimer) {
      clearTimeout(this.statusLineTimer)
      this.statusLineTimer = null
    }

    // Send accumulator-based status line immediately so the UI updates
    // without waiting for the JSONL read (which may not be fully flushed yet).
    this.send('session:status-line', this.buildStatusLineFromAccumulators())
    this.sendMetering()
    // duration_api_ms is per turn: 0 means this result queried no model (a local slash
    // command, a hand-back pointer result, a turn that failed before sending), so a session
    // that has not queried yet is not enrolled and would report the pre-enrolment window.
    // Wait for a turn that reached the API. Absent (older builds): probe.
    this.probeContextWindow(msg.duration_api_ms !== 0)

    // Then reconcile from JSONL with a delay to let the SDK flush. Only
    // overwrite accumulators if JSONL returns meaningful data.
    const logPath = this.getSessionLogPath()
    if (logPath) {
      setTimeout(() => {
        void this.reconcileAccumulatorsFromTranscript(logPath)

        // Phase 7 Pass 2 — near-live metering: now that the JSONL is flushed,
        // re-run the Claude reconciler so this turn's messages land in
        // usage_event (authoritative per-message parse, dedup by message_id).
        // Lazy import to avoid a static import cycle (usage-reconciler →
        // block-usage → claude-session). Best-effort; never breaks the turn.
        import('./usage-reconciler')
          .then(({ usageReconciler }) => usageReconciler.reconcileClaude())
          .catch(() => {})
      }, 500) // delay to let SDK flush JSONL to disk
    }

    this.flushQueueAtTurnEnd()
  }

  /**
   * Treat cli.js's `result` as a queue-flush boundary (ADR-053 addendum).
   *
   * CLAUDE ONLY — opencode/pi hold their items in core and forward them at
   * `result` through {@link BaseSession.flushQueuedItems}, where a real
   * post-send ack consumes each one. Claude has no such hold:
   * {@link onPromptQueued} pushes into cli.js's native queue the instant an item
   * lands, and a push that races the turn's `result` is taken by cli.js as the
   * NEXT turn's fresh prompt.
   *
   * A SAFETY NET, not the mechanism. `command_lifecycle` `started` consumes an
   * item at the moment cli.js takes it ({@link handleCommandLifecycle}): at the
   * tool boundary where a running turn folds it in, or when the between-turns
   * drain makes it the next turn's prompt. The drain runs AFTER this `result`,
   * so an item still queued here — the turn ended with no further tool
   * boundary to fold it at, or the push raced the turn's end — has its
   * `started` in flight behind this frame (verified on 2.1.280: the drained
   * message's `queued`/`started` follow the previous `result`).
   *
   * Marking it 'consumed' now is truthful — cli.js runs it next turn — and puts
   * the steer bubble exactly where its `started` would: after this turn's
   * answer, ahead of the turn it starts. The late `started` then no-ops
   * (`consumeById` matches `state === 'queued'` only, and `emit()` has pruned
   * the item). Consuming here rather than waiting also takes the item off the
   * card the moment the turn ends, and covers an item whose frame never
   * arrives. One broadcast covers the whole list, and renderer synthesis stays
   * exactly-once because the chat message id is derived from the item id
   * (`steer-${itemId}`).
   *
   * KNOWN MICRO-RACE (accepted; documented, not fixed): a `recallQueued` in
   * flight at this exact instant can `cancel_async_message` an item AFTER we
   * marked it consumed — the item then never runs but is shown as a chat
   * message (its `cancelled` frame finds nothing to recall). The window is one
   * IPC round trip at turn end, and the card empties on this flush so the
   * take-back affordance disappears immediately.
   */
  private flushQueueAtTurnEnd(): void {
    const pending = this.queue.pending()
    if (pending.length === 0) return
    for (const item of pending) {
      this.queue.setState(item, 'consumed')
      this.recordConsumedPrompt(item)
    }
    this.queue.emit()
  }

  /**
   * Record one of the user's prompts in `messageHistory` (local only: the
   * renderer adds the bubble itself from `session:user-message`, so nothing is
   * emitted — OpencodeSession/PiSession follow the same rule). Keyed by the
   * wire uuid and recorded once: a queued item's late `started` after the
   * turn-end flush finds it already there.
   */
  private recordUserPrompt(id: string, prompt: string, attachments?: AttachmentUpload[]): void {
    if (this.messageHistory.some((m) => m.id === id)) return
    this.messageHistory.push({
      id,
      role: 'user',
      content: this.userMessageContent(prompt, attachments),
      timestamp: Date.now()
    })
  }

  /**
   * A queued prompt cli.js took (ADR-053): now it is part of the conversation.
   * Its bytes come from `queuedUploads` (the item itself carries blob refs
   * only); called before the queue's `emit()`, which drops them.
   */
  private recordConsumedPrompt(item: QueuedItem): void {
    this.recordUserPrompt(item.itemId, item.text, this.queuedUploads(item))
  }

  /**
   * Reconcile the in-memory accumulators from a transcript JSONL and re-emit
   * the status line. Shared by the post-result reconciliation (500ms after
   * each turn) and the one-time resume seeding at spawn — both need the same
   * rules:
   * - Skip when the transcript yields nothing (not flushed yet / missing).
   * - Token accumulators + context length are full replacements (the
   *   transcript is the source of truth for the whole session to date).
   * - totalDurationMs is a full reconstruction too (turn-span sums across
   *   every completed turn), but guarded with max() so a conservative read
   *   (e.g. JSONL not fully flushed) can never regress a value already shown
   *   — duration only ever moves forward.
   * - totalApiDurationMs has no transcript-reconstruction path (real
   *   transcripts carry no `result` lines, the only place duration_api_ms
   *   ever appeared), so the live accumulator is left untouched instead of
   *   being clobbered with the permanent 0 computeTokenMetrics returns.
   * - Emit from accumulators (not the raw metrics) so the guarded duration
   *   and preserved API duration actually reach the renderer.
   * - Cost is NEVER touched here unless `seedCost` is set — costBaseUsd /
   *   modelCostBase are seeded ONCE, at construction, from the resume target's
   *   transcript (the recompute path is only for seeding; a live session's
   *   cost comes from cli.js's authoritative `result` messages). The recurring
   *   post-result reconciliation (500ms after every turn) must NOT overwrite
   *   them with the same pricing-table recompute — that would clobber the
   *   authoritative live overlay with a less-precise historical estimate.
   * Best-effort: failures are logged, never thrown.
   */
  private async reconcileAccumulatorsFromTranscript(
    logPath: string,
    seedCost = false
  ): Promise<void> {
    try {
      const metrics = await computeTokenMetrics(logPath, this.model)
      if (metrics.totalTokens === 0 && metrics.totalCostUsd === 0) {
        // A resume seed that finds nothing is suspicious (the transcript we
        // are resuming from should have content) — say so instead of silently
        // no-opping. A wrong projectKey derivation hid behind this guard once.
        if (seedCost) {
          logger.warn('ClaudeSession', `Resume seed found no usable transcript at ${logPath}`)
        }
        return
      }
      this.accInputTokens = metrics.totalInputTokens
      this.accOutputTokens = metrics.totalOutputTokens
      this.accCachedTokens = metrics.cachedTokens
      this.accTotalDurationMs = Math.max(this.accTotalDurationMs, metrics.totalDurationMs)
      this.lastContextLength = metrics.contextWindow.used
      if (seedCost) {
        // The transcript recompute always yields a figure (StatusLineData's
        // cost is nullable for engines that cannot price a turn; this one
        // prices from the table, so null never reaches here).
        this.costBaseUsd = metrics.totalCostUsd ?? 0
        this.modelCostBase = new Map((metrics.modelCosts ?? []).map((m) => [m.modelId, m.costUsd]))
      }
      this.send('session:status-line', this.buildStatusLineFromAccumulators())
      this.sendMetering()
    } catch (err) {
      logger.warn('ClaudeSession', 'JSONL reconciliation failed', err)
    }
  }

  protected readonly liveConfig = {
    model: (v: string) => this.setModel(v),
    permissionMode: (v: string) => this.setPermissionMode(v),
    effort: (v: string) => this.setEffort(v),
    thinkingMode: (v: string) => this.setThinkingMode(v),
    reasoningVariant: null
  }

  async setPermissionMode(mode: string): Promise<void> {
    const previousMode = this.permissionMode

    this.permissionMode = mode
    this.send('session:permission-mode', mode)
    if (this.activeQuery) {
      try {
        // Caller (IPC boundary) ships mode as a plain string; trust the SDK
        // layer to validate against cli.js's permitted set.
        await this.activeQuery.setPermissionMode(mode as import('../sdk').PermissionMode)
      } catch (err) {
        if (mode === 'auto') {
          // SDK rejected auto mode — org admin disabled it, or a model/feature
          // gate failed. Fall back to manual approval rather than silently
          // substituting our own classifier (that would bypass the org's
          // policy). Surface a visible notice so the user knows why.
          logger.debug('ClaudeSession', 'SDK rejected auto mode, falling back to default')
          this.permissionMode = 'default'
          this.send('session:permission-mode', 'default')
          this.send(
            'session:warning',
            'Auto mode was rejected (disabled by your organization?) — falling back to manual approvals.'
          )
          await this.activeQuery.setPermissionMode('default')
          return
        }
        // Other mode changes that fail — revert to previous
        this.permissionMode = previousMode
        this.send('session:permission-mode', previousMode)
        throw err
      }
    }
  }

  async setModel(model: string): Promise<void> {
    const previousModel = this.model
    const previousResolved = this.resolvedModelId
    const previousWindow = this.cliContextWindow
    const previousProbed = this.ctxProbed
    this.model = model
    // The resolved id was the OLD model's; the next turn's system/init reports the new one.
    if (model !== previousModel) {
      this.resolvedModelId = null
      this.resetContextProbe()
    }
    if (this.activeQuery) {
      try {
        await this.activeQuery.setModel(model)
      } catch (err) {
        // Revert on failure — leaving this.model on a model cli.js rejected
        // skews capabilities, context-window sizing and the cost fallback
        // against a model the session isn't actually running (setPermissionMode
        // reverts the same way). Re-emit so the renderer resyncs to the real
        // model, then propagate so the caller sees the failure.
        this.model = previousModel
        this.resolvedModelId = previousResolved
        // The old model still runs: keep what was learned for it.
        this.resetContextProbe()
        this.cliContextWindow = previousWindow
        // A probe still in flight was just dropped by the epoch bump: re-arm unless one landed.
        this.ctxProbed = previousProbed && previousWindow !== null
        this.sendStatus()
        throw err
      }
    }
    // Re-emit status so capabilities (derived from model) are up to date in the renderer.
    this.sendStatus()
    // Recalculate status line with new context window size
    this.send('session:status-line', this.buildStatusLineFromAccumulators())
    this.sendMetering()
  }

  setEffort(effort: string): void {
    this.effort = effort
  }

  setThinkingMode(mode: string): void {
    if (mode === 'adaptive' || mode === 'enabled' || mode === 'disabled') {
      this.thinkingMode = mode
    }
  }

  /**
   * cli.js's own queue already has native sub-turn timing AND a real per-item
   * take-back, so a claude item is pushed the moment it is queued — core holds
   * nothing (ADR-053). The frame carries the item's id as its `uuid`, which is
   * how `command_lifecycle` and `cancel_async_message` name it.
   */
  protected override onPromptQueued(item: QueuedItem): void {
    void this.run(item.text, this.queuedUploads(item), item.itemId)
  }

  /**
   * Slice 1a: a message from another session or an agent as a cli.js PEER turn.
   * The model reads "Another Claude session sent a message … not typed by your
   * user" and cli.js's own auto-mode classifier files it as non-user (live wire
   * evidence: docs/protocol-cc/15-peer-sessions.md §15.2.1, §15.2.9). `origin` alone does
   * nothing on stdin — cli.js decides peer-ness from the content envelope — so
   * the content is the `<cross-session-message>` envelope and `origin` rides
   * beside it for the name and `fromMode`.
   *
   * `fromMode` is the RECEIVER's class (only `bypassPermissions` is "bypass"):
   * cli.js holds a peer turn whose asserted class differs from the receiver's
   * and nothing on stdin ever releases it, so ClaudeUI — the approval surface,
   * having already passed its own gate — asserts the class that delivers.
   *
   * The frame goes through {@link run} like any other: idle starts a turn, busy
   * lands in cli.js's native queue. Not awaited — a first run lasts as long as
   * the process.
   */
  async deliverNonUser(item: NonUserItem): Promise<NonUserOutcome> {
    const busy = this.isProcessing
    const id = uuid()
    // An X-Agent's result is named as one: the key sits behind `x-agent:` and the name reads
    // "X-Agent <name>". Only `from` and `from-name` change: cli.js still wraps every peer
    // envelope in its own lead ("Another Claude session sent a message:") and teammate trailer
    // (protocol-cc 15.2.6). What marks the text as an untrusted X-Agent report is the
    // `[X-Agent report]` header inside the body; the transcript row says "Report from X-Agent".
    const from = wrapperSender(item)
    const key = sanitizeWrapperKey(from.key)
    const name = envelopeName(from)
    const origin = {
      kind: 'peer',
      from: key,
      ...(name ? { name } : {}),
      fromMode: this.permissionMode === 'bypassPermissions' ? 'bypass' : 'prompting'
    }
    const note = sessionMessageNote({
      id,
      fromTitle: name,
      fromKey: key,
      text: item.text,
      timestamp: Date.now()
    })
    // cli.js has not accepted it yet: until its `started` lifecycle frame the item
    // is pending, and a refusal, a hold that expires, a stop or a failed spawn
    // puts it back in the held inbox (reholdNonUser) instead of losing it.
    this.pendingNonUser.set(id, item)
    const firstRun = !this.messageChannel || this.messageChannel.isEnded
    const running = this.run(buildCrossSessionEnvelope(from, item.text), undefined, id, {
      origin,
      note
    })
    if (firstRun) {
      // A first run lasts as long as the process. If it ends with the frame still
      // pending, the spawn was refused or the process died before reading it.
      const lost = (): void => this.reholdNonUser(id, 'Claude Code stopped before it read it')
      running.then(lost, lost)
    }
    return busy ? 'queued' : 'started'
  }

  /** The cli.js process is up and taking input — a message never respawns one. */
  isEngineLive(): boolean {
    return !!this.messageChannel && !this.messageChannel.isEnded
  }

  /**
   * `system/peer_message_hold` for a frame ClaudeUI delivered (stdin lane): cli.js
   * parked it instead of running it (its own `crossSessionInbound` setting or a
   * permission-class check), released it later, or dropped it at exit. Only our
   * pending frames are handled here; rendering the hold for native peers is the
   * peer-message item.
   */
  private handlePeerMessageHold(msg: Record<string, unknown>): void {
    const id = msg.message_uuid
    if (typeof id !== 'string') return
    const item = this.pendingNonUser.get(id)
    if (!item) {
      this.noteNativePeerHold(id, msg)
      return
    }
    if (msg.state === 'dropped') {
      this.reholdNonUser(id, 'Claude Code dropped it')
    } else if (msg.state === 'held') {
      this.paintNonUserNote(
        id,
        item,
        'Held by Claude Code (its crossSessionInbound setting or a permission-mode check); the model has not read it.'
      )
    } else if (msg.state === 'released') {
      this.paintNonUserNote(id, item)
    }
  }

  /**
   * A hold frame for a message another Claude Code process sent over cli.js's
   * socket (none of ClaudeUI's own): cli.js parked it (`held`), delivered it
   * after all (`released`) or gave it up (`dropped`). One transcript row per
   * message, updated as the frames arrive. The row is live state — cli.js writes
   * nothing to the transcript for a message it never ran — so a reload shows no
   * hold, which is right: the hold is over when the process is.
   */
  private noteNativePeerHold(id: string, msg: Record<string, unknown>): void {
    const state = msg.state
    if (state !== 'held' && state !== 'released' && state !== 'dropped') return
    const rowId = `peer-hold-${id}`
    const before = this.messageHistory.find((m) => m.id === rowId)?.content[0]
    const prior = before?.type === 'peer_hold' ? before : undefined
    const text = (value: unknown): string | undefined =>
      typeof value === 'string' && value ? value : undefined
    const cause = text(msg.cause) ?? prior?.cause
    const outcome = text(msg.outcome) ?? prior?.outcome
    const row: ChatMessage = {
      id: rowId,
      role: 'system',
      content: [
        {
          type: 'peer_hold',
          holdId: id,
          state,
          lane: (text(msg.lane) ?? prior?.lane) === 'stdin' ? 'stdin' : 'socket',
          fromName: text(msg.from_name) ?? prior?.fromName ?? '',
          ...(cause ? { cause } : {}),
          ...(outcome ? { outcome } : {})
        }
      ],
      timestamp: this.messageHistory.find((m) => m.id === rowId)?.timestamp ?? Date.now()
    }
    this.upsertMessage(row)
    this.send('session:message', row)
  }

  /**
   * `apply_flag_settings {crossSessionInbound:'accept'}`: cli.js stops holding
   * peer messages whose permission class differs from this session's, and
   * releases the ones it holds (live: docs/protocol-cc/15-peer-sessions.md §15.2.5). It lasts as long as
   * this cli.js process; a settings file may still tighten it.
   */
  async allowPeerMessages(): Promise<{ success: boolean; error?: string }> {
    if (!this.activeQuery) return { success: false, error: 'No active session' }
    try {
      await this.activeQuery.applyFlagSettings({ crossSessionInbound: 'accept' })
      return { success: true }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  /**
   * A turn cli.js started for a command ClaudeUI did not queue and did not
   * send: when it is a message another Claude Code process sent, show it as the
   * note it is (the text comes off the transcript — see claude-peer-row.ts). A
   * task notification or any other command finds no peer row and is ignored.
   */
  private async noteNativePeerTurn(uuid: string): Promise<void> {
    if (this.nativePeerTried.has(uuid)) return
    this.nativePeerTried.add(uuid)
    const sessionId = this.sessionId
    if (!sessionId) return
    // Idle when the turn began? (An assistant frame has not flipped it yet.)
    const wasIdle = !this.isProcessing
    const file = this.transcriptPathFor(sessionId)
    for (const delay of [150, 500, 1500, 4000]) {
      await new Promise((resolve) => setTimeout(resolve, delay))
      if (this.disposed || this.nativePeerNoted.has(uuid)) return
      const row = await findPeerRow(file, uuid)
      // In the file but no peer message (a task notification, say): nothing more to find.
      if (row === 'not-a-peer') return
      if (row) {
        this.emitNativePeerNote(uuid, row, wasIdle)
        return
      }
    }
  }

  /**
   * The note for a native peer message, once per message. It is non-user for the
   * ledger like any other: taint now. When it started a turn on an idle session
   * it also counts toward the agent-turn budget — which here only INFORMS: cli.js
   * has already delivered it, so unlike a ClaudeUI delivery nothing can hold it.
   */
  private emitNativePeerNote(
    uuid: string,
    row: PeerRow,
    wasIdle: boolean,
    countLedger = true
  ): void {
    if (this.nativePeerNoted.has(uuid)) return
    this.nativePeerNoted.add(uuid)
    const note = sessionMessageNote({
      id: uuid,
      fromTitle: sanitizeWrapperTitle(row.fromTitle),
      text: row.body,
      timestamp: Date.now(),
      native: row.native
    })
    this.upsertMessage(note)
    this.send('session:message', note)
    // A replayed frame is not news: a resume re-yields old rows (protocol-cc 03,
    // trigger 2), so only the live lifecycle path counts toward the ledger.
    if (!countLedger) return
    this.originLedger.nonUserDelivered()
    if (wasIdle) this.originLedger.agentTurnStarted()
  }

  /** (Re)paint the note for a pending frame, with a delivery status line when it is not simply read. */
  private paintNonUserNote(id: string, item: NonUserItem, status?: string): void {
    const note = sessionMessageNote({
      id,
      fromTitle: envelopeName(wrapperSender(item)),
      fromKey: wrapperSender(item).key,
      text: item.text,
      timestamp: this.messageHistory.find((m) => m.id === id)?.timestamp ?? Date.now()
    })
    if (status) {
      const block = note.content[0]
      if (block.type === 'context_note') {
        block.fragments.push({ text: status, label: 'delivery status' })
        // A held delivery must stay visible whatever the hide toggles say.
        block.alert = true
      }
    }
    this.upsertMessage(note)
    this.send('session:message', note)
  }

  /**
   * Ask cli.js to drop this exact message from its queue, by id.
   * `cancelled: false` means cli.js no longer holds it — folded into the turn
   * or drained — so it stays put and its `started` will arrive, never a silent
   * clear (ADR-053). A failed request is not a take-back either: the message
   * is still in cli.js's queue as far as anyone knows.
   */
  protected override async tryRecallQueuedItem(item: QueuedItem): Promise<boolean> {
    // Consumed while an earlier item of the same recall was in flight.
    if (item.state !== 'queued' || !this.activeQuery) return false
    try {
      const { cancelled } = await this.activeQuery.cancelAsyncMessage(item.itemId)
      return cancelled
    } catch (err) {
      logger.warn('ClaudeSession', 'cancel_async_message failed; item left queued', err)
      return false
    }
  }

  async askSideQuestion(question: string): Promise<string | null> {
    if (!this.activeQuery) return null
    return await this.activeQuery.askSideQuestion(question)
  }

  // ---------------------------------------------------------------------------
  // Voice input
  // ---------------------------------------------------------------------------

  /**
   * Ensure the SDK process is running so control messages can be sent.
   * Calls run(null) which spawns the CLI without sending any prompt —
   * zero API tokens consumed. The CLI loads settings/MCP and waits for
   * input. When a real message is sent later, run() finds the existing
   * channel and just pushes into it.
   */
  private async ensureActiveQuery(): Promise<void> {
    if (this.activeQuery) return
    // Fire-and-forget — run(null) spawns the SDK and drains in background.
    // The run() bootstrap creates activeQueryPromise synchronously before
    // awaiting anything, so we can grab it right after the call.
    this.run(null)
    const pending = this.activeQueryPromise
    if (!pending) throw new Error('SDK session did not initialize a query promise')
    const deadline = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('Timed out waiting for SDK session to start')), 15_000)
    )
    await Promise.race([pending, deadline])
  }

  /**
   * Where this session's voice goes (ADR-127): cli.js's own cloud dictation,
   * through `dictate` requests on the live query, when the binary carries
   * ClaudeUI's patch and cli.js has not turned it down; the host's on-device
   * worker (ADR-101) otherwise. A dictation spawns cli.js when it is not
   * running (no prompt, no tokens).
   */
  override async voiceStartServer(): Promise<VoiceEndpoint> {
    if (this.canDictate()) {
      await this.ensureActiveQuery()
      const query = this.activeQuery
      // The spawn just read the binary: it may lack the patch after all.
      if (query && this.canDictate()) {
        return {
          kind: 'dictate',
          channel: { request: (request, timeoutMs) => query.dictate(request, timeoutMs) },
          unsupported: () => {
            // Only for the cli.js that said so: a respawn reads its binary afresh.
            if (this.activeQuery === query) this.dictateFallback = true
          }
        }
      }
    }
    return super.voiceStartServer()
  }

  /**
   * Fetch account usage via the CLI's internal OAuth usage API.
   * Returns the raw API response (e.g., { five_hour, seven_day, ... })
   * or null if no active query.
   */
  async getUsage(): Promise<Record<string, unknown> | null> {
    if (!this.activeQuery) return null
    try {
      return await this.activeQuery.getUsage()
    } catch (err) {
      logger.warn('ClaudeSession', 'getUsage failed', err)
      return null
    }
  }

  // ---------------------------------------------------------------------------
  // Permission rules hot-reload
  // ---------------------------------------------------------------------------

  /**
   * Notify the running CLI session that settings files changed on disk so it
   * re-reads them and rebuilds its internal `toolPermissionContext`.
   *
   * cli.js DOES run its chokidar settings watcher in the headless bootstrap
   * ClaudeUI spawns (only `CLAUDE_CODE_SIMPLE`/`--bare` skip it, and we set
   * neither), so a disk write propagates on its own — but not for ~1-1.5s
   * (awaitWriteFinish: stabilityThreshold 1000ms / pollInterval 500ms), and
   * not at all if the watcher drops the event. This call is the immediate,
   * deterministic trigger: an empty `apply_flag_settings({})` whose merge is a
   * no-op (nothing injected into the flag layer) but which still fires
   * `notifyChange("flagSettings")`, invalidating the settings cache and
   * re-reading every source from disk. Both paths converge on the same state,
   * so a duplicate refresh is harmless.
   *
   * Safe for managed/enterprise policies: we inject no rules into the flag
   * layer, so the CLI re-evaluates its own setting sources, respecting
   * `allowManagedPermissionRulesOnly` and the normal priority hierarchy.
   *
   * RULES ONLY. The settings-change subscriber rebuilds allow/deny/ask +
   * additionalDirectories but never re-derives `toolPermissionContext.mode`:
   * `permissions.defaultMode` is read once at session bootstrap. A live
   * session's mode changes only via `setPermissionMode` (the
   * `set_permission_mode` control request).
   */
  async notifySettingsChanged(): Promise<void> {
    if (!this.activeQuery) {
      logger.debug('ClaudeSession', 'notifySettingsChanged: no active query, skipping')
      return
    }
    try {
      await this.activeQuery.applyFlagSettings({})
      logger.debug('ClaudeSession', 'notifySettingsChanged: CLI notified')
    } catch (err) {
      logger.warn('ClaudeSession', 'notifySettingsChanged failed', err)
    }
  }

  // ---------------------------------------------------------------------------
  // MCP server management (delegated to SDK Query object)
  // ---------------------------------------------------------------------------

  async mcpServerStatus(): Promise<unknown[]> {
    if (!this.activeQuery) {
      logger.debug(
        'ClaudeSession',
        'mcpServerStatus: no activeQuery, returning cached init servers'
      )
      return this._initMcpServers
    }
    try {
      const result = await this.activeQuery.mcpServerStatus()
      // Log each server's name and status for debugging
      const summary = Array.isArray(result)
        ? (result as Array<Record<string, unknown>>).map((s) => `${s.name}:${s.status}`).join(', ')
        : 'not-array'
      logger.debug(
        'ClaudeSession',
        `mcpServerStatus: ${Array.isArray(result) ? result.length : 0} servers → [${summary}]`
      )
      logger.debug('ClaudeSession', `mcpServerStatus raw: ${JSON.stringify(result).slice(0, 1000)}`)
      return result
    } catch (err) {
      logger.error('ClaudeSession', 'mcpServerStatus failed, returning cached init servers', err)
      return this._initMcpServers
    }
  }

  async mcpToggleServer(serverName: string, enabled: boolean): Promise<void> {
    if (!this.activeQuery) throw new Error('No active session')

    // Use the SDK's native toggleMcpServer which:
    // 1. Updates disabledMcpServers in ~/.claude.json (persists across restarts)
    // 2. Actually disconnects/reconnects the MCP server process
    // 3. Updates internal client state (type: "disabled" / "connected")
    logger.debug('ClaudeSession', `mcpToggle: ${serverName} → ${enabled ? 'enable' : 'disable'}`)

    // Log pre-toggle state from ~/.claude.json
    const preDis = readDisabledMcpServers(this.cwd)
    logger.debug('ClaudeSession', `mcpToggle PRE: disabledMcpServers=[${preDis.join(', ')}]`)

    try {
      await this.activeQuery.toggleMcpServer(serverName, enabled)
      logger.debug('ClaudeSession', `mcpToggle: SDK toggleMcpServer completed successfully`)
    } catch (err) {
      logger.error('ClaudeSession', `mcpToggle: SDK toggleMcpServer FAILED`, err)
      throw err
    }

    // Log post-toggle state
    const postDis = readDisabledMcpServers(this.cwd)
    logger.debug('ClaudeSession', `mcpToggle POST: disabledMcpServers=[${postDis.join(', ')}]`)

    // Verify the toggle had the expected effect
    if (enabled && postDis.includes(serverName)) {
      logger.error(
        'ClaudeSession',
        `mcpToggle BUG: enabled=${enabled} but ${serverName} is still in disabledMcpServers!`
      )
    }
    if (!enabled && !postDis.includes(serverName)) {
      logger.error(
        'ClaudeSession',
        `mcpToggle BUG: enabled=${enabled} but ${serverName} is NOT in disabledMcpServers!`
      )
    }

    // Also query status to see the SDK's view
    try {
      const status = await this.activeQuery.mcpServerStatus()
      const summary = Array.isArray(status)
        ? (status as Array<Record<string, unknown>>).map((s) => `${s.name}:${s.status}`).join(', ')
        : 'not-array'
      logger.debug('ClaudeSession', `mcpToggle POST-STATUS: [${summary}]`)
    } catch {
      // Non-critical
    }
  }

  async mcpReconnectServer(serverName: string): Promise<void> {
    if (!this.activeQuery) throw new Error('No active session')
    logger.debug('ClaudeSession', `mcpReconnect: ${serverName}`)
    await this.activeQuery.reconnectMcpServer(serverName)

    // Query status after reconnect
    try {
      const status = await this.activeQuery.mcpServerStatus()
      const summary = Array.isArray(status)
        ? (status as Array<Record<string, unknown>>).map((s) => `${s.name}:${s.status}`).join(', ')
        : 'not-array'
      logger.debug('ClaudeSession', `mcpReconnect POST-STATUS: [${summary}]`)
    } catch {
      // Non-critical
    }
  }

  async mcpSetServers(servers: Record<string, unknown>): Promise<unknown> {
    if (!this.activeQuery) throw new Error('No active session')
    logger.debug('ClaudeSession', `mcpSetServers: setting [${Object.keys(servers).join(', ')}]`)
    // IPC-bounded caller hands us a permissive Record — the shared
    // McpServerConfig is a loose bag, the SDK layer uses a discriminated
    // union. Trust the SDK's splitMcpServers() + cli.js to validate.
    const result = await this.activeQuery.setMcpServers(
      servers as unknown as Parameters<QueryHandle['setMcpServers']>[0]
    )
    logger.debug('ClaudeSession', `mcpSetServers result: ${JSON.stringify(result).slice(0, 500)}`)
    return result
  }

  /**
   * Re-read the MCP config after a native `claude mcp add-json` / `remove` wrote it.
   * A running stream-json cli.js does not watch those files (probed 2.1.317);
   * `reload_plugins` re-resolves every scope and adds/removes the difference.
   */
  async mcpReloadServers(expect?: McpReloadExpectation): Promise<void> {
    if (!this.activeQuery) throw new Error('No active session')
    const ok = await reloadMcpUntil(this.activeQuery, expect)
    if (!ok) logger.warn('ClaudeSession', 'mcpReloadServers: change not visible yet, giving up')
  }

  /** ISession.discoverSkills: the shared catalog for `cwd`, which is what cli.js loads. */
  async discoverSkills(cwd: string): Promise<import('../../shared/types').SkillInfo[]> {
    return resolveClaudeSkillCatalog(cwd).entries.map((e) => claudeSkillEntryToInfo(e))
  }

  /**
   * Extract usage from an assistant message and accumulate in-memory counters.
   * Returns true if usage was found and accumulated.
   */
  private accumulateUsage(msg: Record<string, unknown>, isSidechain: boolean): boolean {
    const betaMessage = msg.message as Record<string, unknown> | undefined
    // A synthetic line (cli.js's own, zero usage) would reset the context length to 0.
    if (!betaMessage || isSyntheticModel(betaMessage.model)) return false
    if (!betaMessage.usage) return false

    const tokens = claudeUsageTokens(betaMessage.usage)

    this.accInputTokens += tokens.input
    this.accOutputTokens += tokens.output
    this.accCachedTokens += tokens.cacheRead + tokens.cacheWrite

    // Context length from the most recent non-sidechain assistant message
    if (!isSidechain) {
      this.lastContextLength = claudeContextLength(tokens)
    }

    return true
  }

  /**
   * The model this session runs, for its window, capabilities and price. cli.js
   * resolves `default` and the family aliases per account, and that answer moves
   * without a release (ADR-100: `haiku` went from Haiku 4.5 to 5.5 overnight on
   * the same binary), so once system/init has reported the resolved id it wins
   * over ClaudeUI's alias table. An `<alias>[1m]` pick keeps its `[1m]` if the
   * reported id dropped it. A concrete pick is already what it runs.
   */
  private get effectiveModel(): string {
    const resolved = this.resolvedModelId
    if (!resolved || !isClaudeModelAlias(this.model)) return this.model
    return /\[1m\]$/i.test(this.model) && !/\[1m\]/i.test(resolved) ? `${resolved}[1m]` : resolved
  }

  /** Context window size of the model this session runs ({@link effectiveModel}). */
  private get contextWindowSize(): number {
    return this.cliContextWindow?.size ?? getContextWindowSize(this.effectiveModel)
  }

  /** Forget the learned window and re-arm the probe: a new spawn or a different model. */
  private resetContextProbe(): void {
    this.ctxProbeEpoch++
    this.ctxProbed = false
    this.cliContextWindow = null
  }

  /**
   * Learn the window cli.js actually meters against, once per spawn and model, after a result
   * (the engine enrols on its first request). Not awaited. `detail: 'summary'` answers in a few
   * ms from local estimates; cli.js's default 'full' would make token-count API calls (~0.3-1 s,
   * 1.8 s offline). A failure keeps the mirror and is not retried.
   */
  private probeContextWindow(apiReached: boolean): void {
    if (!apiReached) {
      // A result that queried no model: a local command (`/autocompact`, `/config`, `/model`)
      // may have moved the window. Re-arm, keeping what was learned, so the next turn that
      // reaches the API reads it again. Bounded by what the person runs.
      this.ctxProbed = false
      return
    }
    const q = this.activeQuery
    if (!q || this.ctxProbed) return
    this.ctxProbed = true
    const epoch = this.ctxProbeEpoch
    // Through a promise so a synchronous throw cannot break the result path either.
    // 'summary': the window fields are the same, without cli.js's per-category token-count calls.
    Promise.resolve()
      .then(() => q.getContextUsage({ detail: 'summary' }))
      .then(
        (raw) => {
          if (epoch !== this.ctxProbeEpoch) return
          const learned = parseCliContextWindow(raw)
          if (!learned) return
          const prev = this.cliContextWindow
          this.cliContextWindow = learned
          if (prev?.size === learned.size && prev.compactAt === learned.compactAt) return
          this.send('session:status-line', this.buildStatusLineFromAccumulators())
          this.sendMetering()
        },
        (err) => {
          logger.debug('claude-session', `get_context_usage failed: ${err?.message ?? err}`)
        }
      )
  }

  /** Build StatusLineData from in-memory accumulators (zero I/O) */
  private buildStatusLineFromAccumulators(): import('../../shared/types').StatusLineData {
    const ctxWindow = this.contextWindowSize
    const usedPct =
      this.lastContextLength > 0 ? Math.round((this.lastContextLength / ctxWindow) * 100) : null
    return {
      totalCostUsd: this.totalCostUsd,
      totalDurationMs: this.accTotalDurationMs,
      totalApiDurationMs: this.accTotalApiDurationMs,
      totalInputTokens: this.accInputTokens,
      totalOutputTokens: this.accOutputTokens,
      cachedTokens: this.accCachedTokens,
      totalTokens: this.accInputTokens + this.accOutputTokens + this.accCachedTokens,
      contextWindow: {
        used: this.lastContextLength,
        size: ctxWindow,
        ...(this.cliContextWindow && this.cliContextWindow.compactAt !== undefined
          ? { compactAt: this.cliContextWindow.compactAt }
          : undefined)
      },
      usedPercentage: usedPct,
      remainingPercentage: usedPct !== null ? 100 - usedPct : null,
      turnStartedAtMs: this.turnStartedAtMs,
      modelCosts: [...this.modelCosts, ...this.dispatchedCostEntries()]
    }
  }

  /**
   * Build the engine-neutral MeteringSnapshot (Phase 7 Pass 2). Emitted
   * ALONGSIDE StatusLineData — additive, never replaces it. equivalentCostUsd
   * comes from the internal pricing table over the accumulator tokens (the cache
   * split isn't available live, so cacheRead carries the combined cache figure
   * and cacheWrite is 0 — best-effort live metric; the dashboard is the
   * authoritative cost source). window + projection are subscription-gated.
   */
  private buildMeteringSnapshot(): import('../../shared/types').MeteringSnapshot {
    const effectiveModel = this.effectiveModel
    const account = buildClaudeAccountRef(this.resolveActiveAccountId())
    const billingType = account?.billingType ?? 'unknown'

    const tokens = {
      input: this.accInputTokens,
      output: this.accOutputTokens,
      cacheWrite: 0,
      cacheRead: this.accCachedTokens,
      total: this.accInputTokens + this.accOutputTokens + this.accCachedTokens
    }
    const equiv = equivalentCostUsd('anthropic', effectiveModel, {
      inputTokens: tokens.input,
      outputTokens: tokens.output,
      cacheWriteTokens: 0,
      cacheWrite1hTokens: 0,
      cacheReadTokens: tokens.cacheRead
    })

    const snapshot: import('../../shared/types').MeteringSnapshot = {
      engineId: 'claude',
      vendorId: 'anthropic',
      billingType,
      tokens,
      equivalentCostUsd: equiv,
      engineReportedCostUsd: this.totalCostUsd,
      contextWindow: { used: this.lastContextLength, size: this.contextWindowSize }
    }

    // Window is a subscription concept (foundation §7), gated behind a per-account
    // usage provider. Claude/anthropic + subscription → the provider yields the
    // window; apiKey/free/unknown → null (cumulative meter, no window).
    // (The WLS projection stays surfaced via the dashboard's BlockUsageData; it
    // is intentionally omitted here to avoid a block-usage↔claude-session import
    // cycle — the projection field is reserved for a later wiring.)
    const provider = resolveUsageProvider('claude', 'anthropic', billingType)
    const window = provider?.getWindow()
    if (window) {
      snapshot.window = { usedPercent: window.usedPercent, resetsAt: window.resetsAt }
    }

    return snapshot
  }

  /** Emit the metering snapshot. Swallows errors — advisory, never breaks flow. */
  private sendMetering(): void {
    try {
      this.send('session:metering', this.buildMeteringSnapshot())
    } catch {
      /* advisory */
    }
  }

  /** Throttled status line update from in-memory accumulators (zero I/O) */
  private scheduleStatusLineUpdate(): void {
    if (this.statusLineTimer) return // already scheduled
    this.statusLineTimer = setTimeout(() => {
      this.statusLineTimer = null
      this.send('session:status-line', this.buildStatusLineFromAccumulators())
      this.sendMetering()
    }, 50)
  }

  /** Transcript JSONL path for a given session id under this session's cwd.
   *  Project key derivation is the shared `cwdToProjectKey` (replaces EVERY
   *  non-alphanumeric char with '-', matching cli.js's on-disk naming) — the
   *  old inline `/`+`.`-only replace produced a nonexistent path for every
   *  Windows cwd (and any cwd with `_`/space), silently no-opping
   *  reconciliation and resume seeding.
   *
   *  LOCATED first, derived only as the fallback: cli.js's `EnterWorktree`
   *  moves the live transcript into the worktree's project dir, which
   *  `this.cwd` does not derive — and it can do that MID-session, so this is
   *  resolved on every call rather than once. The derived path is kept for a
   *  transcript that does not exist yet; every caller tolerates a missing file. */
  private transcriptPathFor(sessionId: string): string {
    return (
      locateClaudeTranscript(sessionId, this.cwd) ??
      path.join(
        os.homedir(),
        '.claude',
        'projects',
        cwdToProjectKey(this.cwd),
        `${sessionId}.jsonl`
      )
    )
  }

  getSessionLogPath(): string | null {
    if (!this.sessionId) return null
    return this.transcriptPathFor(this.sessionId)
  }

  getPlanContent(): string | null {
    const plansDir = path.join(os.homedir(), '.claude', 'plans')

    // Try slug-based lookup first
    if (this.slug) {
      const planPath = path.join(plansDir, `${this.slug}.md`)
      try {
        return fs.readFileSync(planPath, 'utf-8')
      } catch (err) {
        logger.warn('ClaudeSession', `Failed to read plan file: ${planPath}`, err)
      }
    }

    // Fallback: find the most recently modified .md file in plans dir
    try {
      const files = fs
        .readdirSync(plansDir)
        .filter((f) => f.endsWith('.md'))
        .map((f) => {
          const full = path.join(plansDir, f)
          return { path: full, mtime: fs.statSync(full).mtimeMs }
        })
        .sort((a, b) => b.mtime - a.mtime)

      if (files.length > 0) {
        return fs.readFileSync(files[0].path, 'utf-8')
      }
    } catch (err) {
      logger.warn('ClaudeSession', 'Plans directory unreadable', err)
    }

    return null
  }

  resolveApproval(
    requestId: string,
    decision: ApprovalDecision,
    answers?: Record<string, string>,
    updatedPermissions?: PermissionSuggestion[]
  ): void {
    const entry = this.pendingApprovals.get(requestId)
    if (entry) {
      // cli.js's canUseTool only understands 'allow' | 'deny'. Coerce
      // 'allowForSession' to 'allow' so the ApprovalDecision union is handled
      // safely (opencode may produce it in Phase 5).
      const coerced: 'allow' | 'deny' = decision === 'allowForSession' ? 'allow' : decision
      entry.resolve({ decision: coerced, answers, updatedPermissions })
    }
  }

  cancel(): void {
    // Retire the object until the next run() — see the `cancelled` field doc.
    // Guards the dying run's finally from re-emitting `idle` over the
    // `disconnected` broadcast below and from re-arming the idle timer.
    this.cancelled = true

    // Deny all pending approvals
    for (const [requestId, entry] of this.pendingApprovals) {
      entry.resolve({ decision: 'deny' })
      this.send('session:approval-dismiss', { requestId })
    }
    this.pendingApprovals.clear()

    this.wasInterrupted = true
    if (!this.disposed) this.itemStreams.sealAll()
    this.clearInactivityTimer()
    this.stopAllBackgroundPollers()
    unwatchAllSubagents()

    // Tear down any cross-engine dispatch targets owned by this session (ADR-033).
    crossEngineDispatcher.disposeFor(this.routingId)

    // End the message channel before aborting so the SDK's streamInput
    // loop can unblock and the CLI subprocess exits cleanly
    this.messageChannel?.end()
    this.abortController?.abort()
    this.abortController = null
    // Frames from other sessions still waiting in cli.js's queue die with it; a
    // replaced object does this silently (it must not emit on the shared id).
    if (this.disposed) this.reholdAllNonUser('the session was replaced', true)
    this.isProcessing = false
    this.turnStartedAtMs = null
    // M-CL3: a dispose()-driven cancel (object replaced under its routingId)
    // must NOT broadcast disconnected on the shared routingId — the LIVE
    // replacement session now owns it and emits its own status. A normal
    // cancel() (user Stop / idle timeout, object stays usable) still surfaces
    // the disconnect.
    if (!this.disposed) {
      this.send('session:status', { ...this.status, state: 'disconnected' })
      // cli.js's queue died with the process — nothing is left to consume these
      // (ADR-053 §engine death). Same disposed fence as the status broadcast:
      // a replaced object must not emit on the routingId it no longer owns.
      this.recallQueuedOnEngineLoss()
    }
  }

  /** Interrupt the current turn without killing the session.
   *  Mirrors pressing Escape in the real CLI — the CLI aborts the active
   *  API call / tool execution, yields tombstone messages, and returns to idle. */
  async interrupt(): Promise<void> {
    if (this.activeQuery) {
      this.wasInterrupted = true

      // Deny pending approvals so the SDK's canUseTool callbacks unblock.
      //
      // Without `perTaskStopAffordance` the interrupt kills every agent, background
      // ones included, so every card goes. With it (ADR-089's rule for pi,
      // `rejectOwnPendingGates`), only the main thread's own cards (no `agentId`)
      // are this Stop's to deny. A subagent's card is left to cli.js: an agent
      // that dies with the turn (a foreground one) has its `canUseTool` signal
      // aborted, and the abort listener there denies and dismisses the card; a
      // background agent survives the Stop, and its card stays answerable.
      for (const [requestId, entry] of this.pendingApprovals) {
        if (this.stopSparesBackgroundAgents && entry.agentId) continue
        entry.resolve({ decision: 'deny' })
        this.send('session:approval-dismiss', { requestId })
        this.pendingApprovals.delete(requestId)
      }

      await this.activeQuery.interrupt()
    }
  }

  async stopTask(toolUseId: string): Promise<{ success: boolean; error?: string }> {
    // Reverse lookup: toolUseId → task_id. Checks origins too — after a resume
    // taskIdMap holds the latest RUN's id, but the Stop button passes the card's
    // id, which is the agent's origin. Without that arm a resumed agent's Stop
    // fell through to interrupt() and aborted the whole turn (ADR-073).
    const taskId: string | null = this.taskIdForOwner(toolUseId)

    if (!taskId) {
      // Foreground tasks don't have a taskIdMap entry yet (detectTaskMapping runs
      // on tool results, which haven't arrived for running foreground tasks).
      // Use interrupt() to cancel the current turn — this mirrors pressing Escape
      // in the real CLI: the CLI aborts the active API call/tool execution, yields
      // tombstone messages (tool_result with is_error + "[Request interrupted by
      // user for tool use]"), and returns to idle. The session stays alive.
      if (!this.activeQuery) {
        return { success: false, error: 'No active session' }
      }
      try {
        this.wasInterrupted = true
        await this.activeQuery.interrupt()
        this.itemStreams.sealOwner(toolUseId, true)
        return { success: true }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        return { success: false, error: msg }
      }
    }

    if (!this.activeQuery) {
      return { success: false, error: 'No active session' }
    }

    try {
      await this.activeQuery.stopTask(taskId)
      this.itemStreams.sealOwner(toolUseId, true)

      // The SDK's TaskStop calls the notification sender (HDY → VB), but VB
      // enqueues to the CLI's output queue which is only consumed during model
      // turns.  Since TaskStop runs inside a control-message handler (no active
      // turn), the notification never reaches us.  Synthesize it directly.
      this.markBackgroundDone(toolUseId)
      this.endTask(taskId)

      this.send('session:task-notification', {
        taskId,
        toolUseId,
        status: 'stopped',
        outputFile: '',
        summary: '',
        usage: undefined
      })

      return { success: true }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return { success: false, error: msg }
    }
  }

  /**
   * "Send to background" for the task a card shows. cli.js's `background_tasks`
   * finds the task by the tool_use id that started its CURRENT run: the card's
   * own id, except for a resumed agent, whose run was started by the
   * SendMessage call (ADR-073). A foreground Bash has no mapping until
   * `task_started` registers it, and then the card's id is the one to send.
   *
   * The card's flip to the background state rides the wire (`task_updated`,
   * see reportBackgrounded), so success sends nothing here. A failure is also
   * posted as a session warning: whoever clicked may be on another client, and
   * would otherwise only see the button come back.
   */
  async backgroundTask(toolUseId: string): Promise<{ success: boolean; error?: string }> {
    const result = await this.requestBackground(toolUseId)
    if (!result.success) {
      logger.warn('ClaudeSession', `backgroundTask(${toolUseId}) failed: ${result.error}`)
      this.send('session:warning', `Could not send the task to the background: ${result.error}`)
    }
    return result
  }

  private async requestBackground(
    toolUseId: string
  ): Promise<{ success: boolean; error?: string }> {
    if (!this.activeQuery) {
      return { success: false, error: 'No active session' }
    }
    const taskId = this.taskIdForOwner(toolUseId)
    const runToolUseId = (taskId && this.taskIdMap.get(taskId)) || toolUseId
    try {
      const { backgrounded } = await this.activeQuery.backgroundTask(runToolUseId)
      // `false` is cli.js finding no foreground task with that id: not
      // registered yet (a Bash command registers seconds after it starts),
      // already in the background, or finished.
      return backgrounded
        ? { success: true }
        : { success: false, error: 'Task is not registered yet — try again in a moment' }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return { success: false, error: msg }
    }
  }

  /**
   * Build a `system` ChatMessage carrying an `api_error` block from an
   * `isApiErrorMessage` assistant frame. Mirrors session-history.ts so live and
   * reloaded transcripts render identically. `errorType` of `'authentication'`
   * drives the renderer's Login action. See ADR-014.
   */
  private transformApiErrorMessage(msg: AssistantMessage): ChatMessage | null {
    const betaMessage = msg.message as Record<string, unknown> | undefined
    const content = betaMessage?.content
    let text = ''
    if (typeof content === 'string') {
      text = content
    } else if (Array.isArray(content)) {
      text = content
        .map((b: Record<string, unknown>) => (b?.type === 'text' ? (b.text as string) || '' : ''))
        .join('')
        .trim()
    }
    if (!text) text = (msg.error as string) || 'API error'

    const errorType = classifyApiError(text, msg.error)
    return {
      id: (betaMessage?.id as string) || (msg.uuid as string) || `error-${uuid()}`,
      role: 'system',
      content: [
        {
          type: 'api_error',
          errorType,
          errorMessage: text,
          // ADR-070 §4: the refused credential's provider rides on the BLOCK,
          // so the row still names Claude once the failure has settled — which
          // is the state every reloaded transcript restores to. Only for the
          // auth class; a rate limit is nobody's credential.
          ...(errorType === 'authentication' ? { providerId: ANTHROPIC_AUTH_PROVIDER_ID } : {})
        }
      ],
      timestamp: Date.now()
    }
  }

  /**
   * Handle SDK user messages. Two cases:
   *
   * 1. Array content with tool_result blocks → extract tool results (normal flow)
   * 2. A task notification (cli.js's own delivery, recognised by its `origin`
   *    marker, else by its XML — isTaskNotificationDelivery) → a background
   *    agent finished. cli.js injects it as a user message so the model can
   *    respond. We parse it, resolve the background task, and insert it into
   *    the conversation as an agent note so the assistant's response has
   *    context — never as the user's bubble.
   */
  private async handleUserMessage(msg: Record<string, unknown>): Promise<void> {
    const messageParam = msg.message as Record<string, unknown> | undefined
    if (!messageParam) return

    const routingId = this.resolveTaskOwner(msg.parent_tool_use_id as string | undefined)
    const content = messageParam.content

    // A goal's not-met verdict (the judge's reason fed back to the model): a check and a
    // compact timeline row, numbered by the goal's checks after the increment. On stdout the
    // frame is `isSynthetic` with one text block (the transcript stores a string).
    const feedback = stopHookFeedbackText(content)
    const reason =
      feedback !== null && this.goal?.status === 'active'
        ? goalFeedbackReason(feedback, this.goal.objective)
        : null
    if (reason !== null) {
      this.applyGoal(applyStopHookFeedback(this.goal, reason))
      const goal = this.goal as GoalState | null
      const note = goalCheckNote({
        id:
          typeof msg.uuid === 'string' && msg.uuid
            ? msg.uuid
            : `goal-check-${goal?.setAt}-${goal?.checks}`,
        check: goal?.checks ?? 1,
        reason,
        timestamp: Date.now()
      })
      this.upsertMessage(note)
      this.send('session:message', note)
      return
    }

    // Case 1: Array content — extract tool_result blocks
    if (Array.isArray(content)) {
      this.extractToolResultsFromContent(content, routingId)
      return
    }

    // Case 2: String content — check for task notification
    if (typeof content === 'string' && isTaskNotificationDelivery(msg.origin, content)) {
      await this.handleTaskNotificationUserMessage(msg, content)
      return
    }

    // Case 3: a peer message another Claude Code process sent (never ClaudeUI's
    // own: those are pending, already noted). cli.js puts this frame on stdout
    // only with --replay-user-messages, which ClaudeUI does not pass; the live
    // path is noteNativePeerTurn. Kept so a host that replays gets the same note.
    const uuidOfFrame = typeof msg.uuid === 'string' ? msg.uuid : ''
    if (uuidOfFrame && !this.pendingNonUser.has(uuidOfFrame)) {
      const peer = peerRowParts({ origin: msg.origin }, content)
      if (peer && msg.isReplay === true) this.emitNativePeerNote(uuidOfFrame, peer, false, false)
    }
  }

  private extractToolResultsFromContent(
    content: Array<Record<string, unknown>>,
    parentToolUseId?: string
  ): void {
    // Images the tool RETURNED ride along in the same array content — see
    // tool-result-content.ts. The text collapse is unchanged.
    for (const r of claudeToolResults(content)) {
      const { toolUseId, text: resultText, isError, images } = r

      // Record agentId→toolUseId mapping for task notifications. Main agent
      // only: a nested result's text must not seed agent identity, and
      // task_started already maps every nested task (ADR-073 §7).
      if (!parentToolUseId) {
        this.detectTaskMapping(toolUseId, resultText)
      }
      // A backgrounded Bash's output file, at any depth: a subagent's
      // run_in_background command is listed in the roster and opens like the
      // main agent's, so its entry must be able to tail the file (ADR-073 §7).
      this.recordBackgroundOutput(toolUseId, resultText)

      if (parentToolUseId) {
        this.send('session:subagent-tool-result', {
          toolUseId: parentToolUseId,
          toolResultToolUseId: toolUseId,
          result: resultText,
          isError,
          ...(images ? { images } : {})
        })
      } else {
        this.send('session:tool-result', {
          toolUseId,
          result: resultText,
          isError,
          ...(images ? { images } : {})
        })
      }

      // Parse sandbox violations from tool results
      if (resultText.includes('<sandbox_violations>')) {
        const match = resultText.match(/<sandbox_violations>([\s\S]*?)<\/sandbox_violations>/)
        if (match) {
          const lines = match[1].trim().split('\n').filter(Boolean)
          for (const line of lines) {
            this.send('session:sandbox-violation', line.trim())
          }
        }
      }
    }
  }

  /**
   * When a background agent completes, the SDK injects a user message with
   * <task-notification> XML (see session log line 12 of 45d85f49-...).
   * We parse it to resolve the background task and insert the message
   * into the conversation.
   */
  private async handleTaskNotificationUserMessage(
    msg: Record<string, unknown>,
    content: string
  ): Promise<void> {
    const parsed = parseTaskNotificationXml(content)
    const taskId = parsed?.taskId
    const status = parsed?.status ?? 'completed'
    const summary = parsed?.summary ?? ''
    const outputFile = ''
    const usage = parsed?.usage
    let runIndex = 1

    if (taskId) {
      // Same resolution order as handleTaskNotification: the agent's origin
      // call owns every renderer key, and after a resume taskIdMap holds the
      // latest RUN's id, which no card is keyed by (ADR-073).
      const matchedToolUseId = this.originByTaskId.get(taskId) || this.taskIdMap.get(taskId) || null
      if (matchedToolUseId) {
        this.markBackgroundDone(matchedToolUseId)
        this.endTask(taskId)
      }

      if (matchedToolUseId) runIndex = this.runCountByOrigin.get(matchedToolUseId) ?? 1
      const notification = {
        taskId,
        toolUseId: matchedToolUseId,
        status,
        outputFile,
        summary,
        usage,
        ...(matchedToolUseId ? { runIndex } : undefined)
      }
      this.send('session:task-notification', notification)
    }

    // Insert the notification into the conversation so the assistant's
    // response (which follows) has visible context — as an agent note
    // (`role: 'system'`), never the user's bubble, and never a `User:` line for
    // ClaudeUI's judge of a dispatched target (ADR-088 D1, ADR-089). This path
    // is the FALLBACK: cli.js only puts this frame on stdout with
    // `--replay-user-messages` (and then only for a mid-turn absorption); the
    // live note normally comes from `system/task_notification`, and a run
    // gets one note either way. The text stays verbatim here.
    this.emitAgentNote(
      taskId,
      runIndex,
      (msg.uuid as string) || uuid(),
      taskNotificationNoteTitle(parsed),
      content
    )
  }

  private detectTaskMapping(toolUseId: string, resultText: string): void {
    const agentMatch = resultText.match(AGENT_ID_RE)
    const taskIdMatch = resultText.match(TASK_ID_RE)
    // Every backgrounded Bash, however it got there: run_in_background, "Send
    // to background", a timeout, a message that arrived while it ran.
    const agentId = agentMatch?.[1] || taskIdMatch?.[1] || backgroundBashTaskId(resultText) || ''

    if (agentId) {
      this.taskIdMap.set(agentId, toolUseId)
      // Seed the identity too, for the path where task_started never arrived.
      // Never overwrites: the first call to spawn an agent is its origin.
      if (!this.originByTaskId.has(agentId)) {
        this.originByTaskId.set(agentId, toolUseId)
        this.runCountByOrigin.set(toolUseId, this.runCountByOrigin.get(toolUseId) ?? 1)
      }
    }
  }

  /**
   * Record the output file a backgrounded Bash's tool_result names (permanent —
   * survives completion), create its dormant poller, and drain a watch that
   * raced ahead of the result. Runs for every tool_result, a subagent's
   * included; only the identity half above is main-agent only.
   */
  private recordBackgroundOutput(toolUseId: string, resultText: string): void {
    // Only a backgrounded Bash's tool_result names its file this way.
    const filePath = backgroundBashOutputFile(resultText)
    if (filePath) {
      this.backgroundFilePaths.set(toolUseId, filePath)
      // Create dormant poller entry (no interval until the renderer calls
      // watchBackground). Agent task output files are JSONL transcripts
      // handled by the subagent-streaming patch, not polled here.
      if (!this.backgroundPollers.has(toolUseId)) {
        this.backgroundPollers.set(toolUseId, { filePath, lastSize: 0, done: false })
        // Drain any watch request that raced ahead of the tool_result.
        if (this.pendingBackgroundWatches.delete(toolUseId)) {
          this.watchBackground(toolUseId)
        }
      }
    }
  }

  /** Read the last TAIL_SIZE bytes from a file, returning { tail, totalSize } */
  private readTail(filePath: string): { tail: string; totalSize: number } {
    try {
      const stat = fs.statSync(filePath)
      const totalSize = stat.size
      if (totalSize <= TAIL_SIZE) {
        return { tail: fs.readFileSync(filePath, 'utf-8'), totalSize }
      }
      // Read only the last TAIL_SIZE bytes
      const fd = fs.openSync(filePath, 'r')
      try {
        const buf = Buffer.alloc(TAIL_SIZE)
        fs.readSync(fd, buf, 0, TAIL_SIZE, totalSize - TAIL_SIZE)
        return { tail: buf.toString('utf-8'), totalSize }
      } finally {
        fs.closeSync(fd)
      }
    } catch (err) {
      logger.warn('ClaudeSession', `readTail failed for ${filePath}`, err)
      return { tail: '', totalSize: 0 }
    }
  }

  watchBackground(toolUseId: string): void {
    const poller = this.backgroundPollers.get(toolUseId)
    if (!poller) {
      // The tool_result carrying the output file path hasn't arrived yet
      // (recordBackgroundOutput runs on tool_result). Remember the request so
      // polling auto-starts the moment the poller is registered. Without
      // this, a watchBackground call from the renderer that races ahead of
      // tool_result is silently dropped.
      this.pendingBackgroundWatches.add(toolUseId)
      return
    }

    if (poller.done) {
      // Task already finished — single tail read, send with done: true
      const { tail, totalSize } = this.readTail(poller.filePath)
      this.send('session:background-output', { toolUseId, tail, totalSize, done: true })
      return
    }

    // Always send current tail immediately (even if already polling from another watcher)
    const { tail, totalSize } = this.readTail(poller.filePath)
    if (totalSize > 0) {
      poller.lastSize = totalSize
      this.send('session:background-output', { toolUseId, tail, totalSize, done: false })
    }

    // Start polling if not already active
    if (poller.interval) return
    poller.interval = setInterval(() => {
      this.pollBackgroundFile(toolUseId)
    }, 500)
  }

  unwatchBackground(_toolUseId: string): void {
    // No-op on the main process side. Polling starts on the first
    // watchBackground call and stops via markBackgroundDone. The renderer's
    // ref-counted watch/unwatch only controls store cleanup; the main process
    // keeps polling so data is ready when the UI reconnects.
  }

  readBackgroundRange(toolUseId: string, offset: number, length: number): string {
    const filePath = this.backgroundFilePaths.get(toolUseId)
    if (!filePath) return ''
    try {
      const fd = fs.openSync(filePath, 'r')
      try {
        const buf = Buffer.alloc(length)
        const bytesRead = fs.readSync(fd, buf, 0, length, offset)
        return buf.toString('utf-8', 0, bytesRead)
      } finally {
        fs.closeSync(fd)
      }
    } catch (err) {
      logger.warn('ClaudeSession', `readBackgroundRange failed for toolUseId=${toolUseId}`, err)
      return ''
    }
  }

  private pollBackgroundFile(toolUseId: string): void {
    const poller = this.backgroundPollers.get(toolUseId)
    if (!poller) return

    try {
      const stat = fs.statSync(poller.filePath)
      if (stat.size <= poller.lastSize) return
      poller.lastSize = stat.size

      const { tail, totalSize } = this.readTail(poller.filePath)
      this.send('session:background-output', { toolUseId, tail, totalSize, done: false })
    } catch (err) {
      logger.warn('ClaudeSession', `pollBackgroundFile failed for toolUseId=${toolUseId}`, err)
    }
  }

  private markBackgroundDone(toolUseId: string): void {
    const poller = this.backgroundPollers.get(toolUseId)
    if (!poller) return

    poller.done = true
    if (poller.interval) {
      // User is watching — do final read and stop
      clearInterval(poller.interval)
      poller.interval = undefined
      const { tail, totalSize } = this.readTail(poller.filePath)
      this.send('session:background-output', { toolUseId, tail, totalSize, done: true })
    }
    // If dormant (user not watching), just mark done — next watchBackground will do single read
  }

  private stopAllBackgroundPollers(): void {
    this.backgroundPollers.forEach((poller) => {
      if (poller.interval) clearInterval(poller.interval)
    })
    this.backgroundPollers.clear()
    this.backgroundFilePaths.clear()
    // Agent identity is deliberately NOT cleared here: this runs on cancel(),
    // and the next run() --resumes the same conversation, whose agents cli.js
    // will reap or resume by task id (ADR-073 §5).
  }

  /** A task reached a terminal state: it no longer maps to a run, and is no longer live. */
  private endTask(taskId: string): void {
    this.taskIdMap.delete(taskId)
    this.liveTasks.delete(taskId)
  }

  /**
   * Report every task the ended process was running as stopped (ADR-073 §5).
   *
   * Agents and background shells run inside cli.js, so a killed or crashed
   * process takes them down — but the only terminal event cli.js ever sends
   * for them is the reap on a later `--resume`. Until then an agent spawned
   * with `run_in_background: true` would read "running" (it settles only on a
   * terminal event), indefinitely if the session is never resumed. When it is,
   * the reap lands on the same tool_use id and run index, and the reducer folds
   * the two into one entry.
   */
  private settleOrphanedTasks(): void {
    for (const [taskId, { owner }] of this.liveTasks) {
      this.taskIdMap.delete(taskId)
      this.send('session:task-notification', {
        taskId,
        toolUseId: owner,
        status: 'stopped',
        outputFile: '',
        summary: 'Stopped: the session ended while this task was running.',
        usage: undefined,
        runIndex: this.runCountByOrigin.get(owner) ?? 1
      })
    }
    this.liveTasks.clear()
    // The process is gone with whatever sat in its queue. (nestedTaskIds is pruned as each task
    // reports; a task still open here is stopped above and a resumed run starts it again.)
    this.pendingHandbackWake = false
  }

  /**
   * Fold the resume target's agent identity into the live maps. Anything the
   * live wire already taught this object wins — the seed only fills gaps.
   */
  private async mergeIdentitySeed(): Promise<void> {
    const seed = this.identitySeed
    this.identitySeed = null
    if (!seed) return
    const identity = await seed
    for (const [taskId, origin] of identity.origins) {
      if (!this.originByTaskId.has(taskId)) this.originByTaskId.set(taskId, origin)
    }
    for (const [runToolUseId, origin] of identity.runAliases) {
      if (!this.runAliasByToolUseId.has(runToolUseId)) {
        this.runAliasByToolUseId.set(runToolUseId, origin)
      }
    }
    for (const [origin, runs] of identity.runCounts) {
      if (!this.runCountByOrigin.has(origin)) this.runCountByOrigin.set(origin, runs)
    }
  }

  /** Drop retracted tool calls from a history message; a message left empty goes too. */
  private retractToolUsesFromHistory(messageId: string, toolUseIds: string[]): void {
    const idx = this.messageHistory.findIndex((m) => m.id === messageId)
    if (idx < 0) return
    const content = withoutToolUses(this.messageHistory[idx].content, toolUseIds)
    if (content.length === 0) this.messageHistory.splice(idx, 1)
    else this.messageHistory[idx] = { ...this.messageHistory[idx], content }
  }

  /** Upsert a message into the in-memory history (same dedup as the renderer). */
  private upsertMessage(msg: ChatMessage): void {
    const idx = this.messageHistory.findIndex((m) => m.id === msg.id)
    if (idx >= 0) {
      this.messageHistory[idx] = msg
    } else {
      this.messageHistory.push(msg)
    }
  }

  private sendStatus(): void {
    this.send('session:status', this.status)
  }

  /** Dispose: permanently retire the session and release all resources. Unlike
   *  cancel() (which leaves the object usable for a later run() — idle timeout /
   *  user Stop), this marks the object retired so its late run()-finally can't
   *  emit status / re-arm the idle timer on a routingId a replacement now owns
   *  (M-CL3). Sets the flag BEFORE cancel() so cancel()'s own status emit is
   *  suppressed too. */
  dispose(): void {
    this.itemStreams.sealAll()
    this.disposed = true
    this.cancel()
  }
}
