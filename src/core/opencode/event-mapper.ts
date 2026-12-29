/**
 * opencode 2.x event feed → ClaudeUI's engine-neutral session stream (ADR-097
 * S4).
 *
 * One mapper per ClaudeUI chat. It follows the chat's own opencode session and
 * every subagent child linked under it, and ignores the rest of the feed (one
 * 2.x server serves every chat and directory, so foreign sessions are normal).
 * `map(event)` returns the outputs that event produces, in order; the session
 * dispatches them. The mapper does the bookkeeping — tool results,
 * child-task outcomes, idempotency — so the consumer is a switch.
 *
 * Content model (mirrors opencode's own projection, `core/src/session/
 * message-updater.ts`, so live and cold agree by construction):
 * - one assistant ChatMessage per STEP (`assistantMessageID`), timestamped
 *   with the step's `started`;
 * - its blocks in `*.started` order: text, thinking, tool_use. A text or
 *   thinking block is placed when it first has content, so an empty one
 *   (OpenAI's encrypted-only reasoning, an empty text start) never renders —
 *   the cold converter drops the same empty items;
 * - `text`/`reasoning` ordinals count per kind within a step (each kind has its
 *   own counter in `runner/publish-llm-event.ts`);
 * - tool results travel as `tool-result` outputs and the reducer appends them,
 *   as for every engine.
 *
 * Turn ends (ADR-090): `succeeded` → `result`; `failed` → `error` (or
 * `auth-required` for `provider.auth`); `interrupted` → `stopped` with its
 * reason. `user` (formerly `shutdown`) after a rejected call aborts is a denial-ended
 * turn (`stopped/denied`: a reject without a message is a hard stop, ADR-097
 * §3), never a server shutdown nor a user stop.
 *
 * Reconnects: the feed has no replay (`opencode-event-stream.ts`). On
 * `connected {reconnected:true}` the consumer reads a {@link
 * OpencodeReconnectSnapshot} (`reconnect.ts`) and passes it to
 * `reconcile`, which emits what the gap hid and marks it handled, so the live
 * events that follow (which the read may already reflect) are applied
 * idempotently — by message id, tool call id, request/form id, inbox id and
 * the terminal event's idle-row id.
 */
import type {
  ChatMessage,
  ContentBlock,
  PendingApproval,
  PermissionDenialBlock,
  PermissionSuggestion,
  TaskNotification,
  TaskProgress,
  TaskStartedData
} from '../../shared/types'
import type { ItemStreamOpen, ItemStreamSeal, ItemStreamTarget } from '../shared/sync/item-stream'
import type {
  Credential_ID,
  Form_Info,
  Model_Ref,
  Permission_Request,
  SessionActive,
  Session_Inbox_Delivery,
  Session_Inbox_Info,
  Session_Message_Assistant,
  Session_Message_Info,
  Session_StructuredError,
  TokenUsage_Info,
  Tool_Content
} from './protocol-v2/openapi'
import type { EventOf, OpencodeEvent, SessionInboxItem } from './protocol-v2/events'
import { eventSessionID } from './protocol-v2/events'
import { reviewRationale } from '../shared/tool-review'
import {
  compactionChatMessage,
  formQuestions,
  formToolCall,
  messageIdFromEvent,
  modelLabel,
  type OpencodeFormField,
  type OpencodeToolResult,
  SHELL_TOOL_NAMES,
  subagentBackgrounded,
  subagentChildSession,
  subagentReport,
  SUBAGENT_TOOL_NAMES,
  toolFailureResult,
  toolInputRecord,
  toolSuccessResult,
  userChatMessage
} from './content'
import { goalSyntheticID, goalSyntheticNote, type GoalSyntheticPayload } from './opencode-goal'
import { callsByChild, type OpencodeChildRows } from './history'
import { lastWorkIdle, SUPERSEDED_SUMMARY, taskSummary, tokenTotal } from './subagent-run'
import { BackgroundShellTracker, type BackgroundShell, type ShellEnd } from './background-shells'

// --- Outputs ----------------------------------------------------------------

/** Per-step metering: one per assistant message (step), own or child. */
export interface OpencodeStepUsage {
  readonly messageId: string
  /** The opencode session that ran the step (a child's own id for a subagent step). */
  readonly sessionId: string
  /** Set on a child step: the parent call it runs under. */
  readonly ownerToolUseId?: string
  readonly model?: Model_Ref
  /** The stored row this step used. Absent for a provider identity or environment key. */
  readonly credentialID?: Credential_ID
  readonly cost: number
  /** Per step, disjoint (opencode subtracts cache from input; reasoning sits beside output). */
  readonly tokens: TokenUsage_Info
  readonly finish?: string
}

/** Why a turn stopped without succeeding or failing (ADR-090). */
export type OpencodeStopReason =
  /** The user's Stop (`POST /interrupt`). */
  | 'user'
  /** A reject without a message ended it (its call failed `aborted`, then an interrupt). */
  | 'denied'
  /** A form (question) cancelled without a message ended it, the same way. */
  | 'form-cancelled'
  /** The engine is shutting down; it resumes the turn on its next start. */
  | 'shutdown'
  | 'superseded'
  | 'inactivity'
  /** Read back after a reconnect: the stored `idle{interrupted}` row records no reason. */
  | 'unknown'

/** What a reply to an `approval` needs beyond `PendingApproval`. */
export interface OpencodeApprovalRoute {
  /** The session the request belongs to — a child's own id for a subagent ask. Replies go there. */
  readonly sessionID: string
  /** Present for a form (`form.created`): reply with `{answer: {<key>: value}}`. */
  readonly form?: {
    readonly formID: string
    readonly fields: readonly OpencodeFormField[]
    readonly questionCall?: { callId: string; messageId: string }
  }
}

export type OpencodeInboxChange =
  | {
      readonly change: 'enqueued'
      readonly inboxID: string
      readonly delivery: Session_Inbox_Delivery
      readonly item: SessionInboxItem
    }
  | { readonly change: 'delivered'; readonly inboxID: string }
  | { readonly change: 'cancelled'; readonly inboxID: string }
  | {
      readonly change: 'delivery-changed'
      readonly inboxID: string
      readonly delivery: Session_Inbox_Delivery
    }

export type OpencodeMapperOutput =
  /** The own session started executing (a prompt, a steer, a queued item, a compaction). */
  | { readonly kind: 'turn-start' }
  /** `session:item-open`; `open.target.ownerToolUseId` set for a child item. */
  | { readonly kind: 'item-open'; readonly open: ItemStreamOpen }
  /** `session:item-delta`. */
  | { readonly kind: 'item-delta'; readonly target: ItemStreamTarget; readonly chunk: string }
  /** `session:item-seal`. */
  | { readonly kind: 'item-seal'; readonly seal: ItemStreamSeal }
  /** `session:message` (own) / `session:subagent-message` (child, `ownerToolUseId`). */
  | { readonly kind: 'message'; readonly message: ChatMessage; readonly ownerToolUseId?: string }
  /** A user prompt reached the own session; its id is the inbox id (ClaudeUI's when it chose one). */
  | { readonly kind: 'user-message'; readonly inboxID: string; readonly message: ChatMessage }
  /** A tool's arguments streaming in (optional live rendering). */
  | {
      readonly kind: 'tool-input-delta'
      readonly toolUseId: string
      readonly delta: string
      readonly ownerToolUseId?: string
    }
  /** `session:tool-result` (own) / `session:subagent-tool-result` (child). */
  | {
      readonly kind: 'tool-result'
      readonly result: OpencodeToolResult
      readonly ownerToolUseId?: string
    }
  /** A deny RULE inside opencode refused the call with no ask (ADR-022). Host rejects send their own. */
  | {
      readonly kind: 'permission-denial'
      readonly toolUseId: string
      readonly denial: PermissionDenialBlock
      readonly ownerToolUseId?: string
    }
  /**
   * A shell call is running: poll `GET /api/shell/{shellID}/output` for live output (2.x pushes none).
   * `directory`: the location it runs in (shell routes are location-scoped), when the event named it.
   */
  | {
      readonly kind: 'shell-started'
      readonly toolUseId: string
      readonly shellID: string
      readonly directory?: string
      readonly ownerToolUseId?: string
    }
  /**
   * A child the user stopped started executing again (a cancelled background
   * grandchild's completion woke it): interrupt it once more.
   */
  | { readonly kind: 'reinterrupt'; readonly sessionID: string }
  /** A subagent call started (or resumed) its child session; its events now route under `toolUseId`. */
  | {
      readonly kind: 'subagent-started'
      readonly toolUseId: string
      readonly childSessionId: string
      readonly ownerToolUseId?: string
    }
  /**
   * A subagent run began (`session:task-started`): at every link of a child to a
   * call, and again for the same run when its child, after the run's end, starts
   * another round under that call (`reopenRun`).
   */
  | { readonly kind: 'task-started'; readonly data: TaskStartedData }
  /** A step of a run ended (`session:task-progress`): its usage so far. */
  | { readonly kind: 'task-progress'; readonly progress: TaskProgress }
  /**
   * The terminal notification of a subagent run: the child's end (every run is a
   * background one since opencode 2.3.0), or the call's own failure. A run its
   * child re-opens is notified again at its next end, under the same run index.
   */
  | { readonly kind: 'task-notification'; readonly notification: TaskNotification }
  | {
      readonly kind: 'approval'
      readonly approval: PendingApproval
      readonly route: OpencodeApprovalRoute
    }
  /** A request or form was settled (ours, a cascade, another client): retract its card. */
  | { readonly kind: 'approval-resolved'; readonly requestId: string }
  | { readonly kind: 'step-usage'; readonly usage: OpencodeStepUsage }
  /** Session-cumulative usage (includes the title, compaction and `generate` requests opencode ran). */
  | { readonly kind: 'session-usage'; readonly cost: number; readonly tokens: TokenUsage_Info }
  | {
      readonly kind: 'retry'
      readonly attempt: number
      /** Epoch ms of the next attempt. */
      readonly at: number
      readonly error: Session_StructuredError
    }
  | {
      readonly kind: 'compaction'
      readonly phase: 'started' | 'ended' | 'failed'
      readonly reason: 'auto' | 'manual'
      readonly error?: Session_StructuredError
      /** The compaction request's own usage (opencode bills it to the session; not context). */
      readonly usage?: {
        readonly cost: number
        readonly tokens: TokenUsage_Info
        readonly model?: Model_Ref
      }
      /** Set for a child's compaction (only its usage is reported). */
      readonly ownerToolUseId?: string
    }
  /**
   * Own-session usage no step or compaction carries (title generation; since
   * 2.3.0 also `POST …/generate`, ClaudeUI's `/btw`; since 2.3.2 a background
   * compaction summary billed before a compaction used it, which that
   * compaction then does not count again), from the session's cumulative.
   * Counted in the headline like the rest.
   */
  | {
      readonly kind: 'overhead-usage'
      readonly cost: number
      readonly tokens: TokenUsage_Info
    }
  | ({ readonly kind: 'inbox' } & OpencodeInboxChange)
  | { readonly kind: 'session-renamed'; readonly title: string }
  /** The own session moved to another directory (`session.moved`); `directory` is where it works now. */
  | { readonly kind: 'session-moved'; readonly directory: string }
  | { readonly kind: 'model-selected'; readonly model: Model_Ref }
  | { readonly kind: 'agent-selected'; readonly agent: string }
  | { readonly kind: 'session-deleted' }
  | { readonly kind: 'result'; readonly sessionId: string; readonly durationMs: number }
  | {
      readonly kind: 'stopped'
      readonly sessionId: string
      readonly reason: OpencodeStopReason
      readonly durationMs: number
    }
  | {
      readonly kind: 'error'
      readonly sessionId: string
      readonly message: string
      readonly errorType: string
      readonly durationMs: number
    }
  | {
      readonly kind: 'auth-required'
      readonly sessionId: string
      /** opencode's provider id (`openai`, `openrouter`, …) of the model that failed. */
      readonly vendorId: string
      readonly message: string
      readonly durationMs: number
    }

/** What a reconnect re-reads (`reconnect.ts` builds it). */
export interface OpencodeReconnectSnapshot {
  /** Per followed session: the own one and every linked child. */
  readonly sessions: Readonly<
    Record<
      string,
      {
        readonly messages: readonly Session_Message_Info[]
        readonly permissions: readonly Permission_Request[]
        readonly forms: readonly Form_Info[]
        /** Own session only. */
        readonly inbox?: readonly Session_Inbox_Info[]
      }
    >
  >
  /** `GET /api/session/active`: absent means idle. */
  readonly active: Readonly<Record<string, SessionActive>>
}

export interface OpencodeEventMapperOptions {
  /** The ClaudeUI chat's opencode session. */
  readonly sessionID: string
  /** The session's model when known up front (names the vendor of a `provider.auth` failure). */
  readonly model?: Model_Ref
  /** The "always allow" suggestion for an own-session ask (S5 wires `suggestOpencodeAllowRule`). */
  readonly suggest?: (
    action: string,
    resources: readonly string[]
  ) => PermissionSuggestion | null | undefined
}

// --- State ------------------------------------------------------------------

interface ItemState {
  readonly kind: 'text' | 'reasoning' | 'tool'
  readonly ordinal?: number
  readonly toolId?: string
  text: string
  ended: boolean
  /** Block index in the message, once it has content (tools: at once). */
  index: number | null
  /** An item stream is open for it. */
  open: boolean
  /** Deltas were missed (reconnect): show nothing more until its `ended`. */
  gapped: boolean
  startedAt?: number
  durationMs?: number
}

interface MessageState {
  readonly id: string
  /**
   * The subagent call this (child) step ran under, fixed when the step is
   * first seen: a child resumed by a later call keeps its earlier steps under
   * the earlier call.
   */
  readonly owner?: string
  timestamp: number
  model?: Model_Ref
  credentialID?: Credential_ID
  readonly items: ItemState[]
  readonly blocks: ContentBlock[]
  metered: boolean
}

interface ToolState {
  readonly id: string
  name: string
  readonly message: MessageState
  input: Record<string, unknown>
  settled: boolean
  /** A permission ask was raised for this call (so a rejection is the host's, not a rule's). */
  asked: boolean
  shellID?: string
  childSession?: string
  /** When the call started (`tool.called`, = the stored part's `time.ran`). */
  startedAt?: number
}

/** One run of a subagent child: the steps and tools it ran under ONE call (`subagent-run.ts`). */
interface RunState {
  readonly toolId: string
  readonly childID: string
  /** The call of the session that made this call (null at top level). */
  readonly parentToolUseId: string | null
  readonly startedAt: number
  /** 1-based position among the calls that ran this child. */
  readonly runIndex: number
  /**
   * The call launched its child in the background — every launch since opencode
   * 2.3.0 (it has no foreground subagents). False once the call ITSELF failed: then
   * nothing runs on and the error is the run's result (cold history reads the same).
   */
  background: boolean
  /** The call's `description`, for a re-sent `task-started`. */
  readonly description?: string
  /** ClaudeUI stopped this run (user Stop): a non-ok end reads `stopped`, not `failed`. */
  stopped: boolean
  /**
   * Re-armed by a `running` report only: the child sits idle while its own
   * background work runs (`applyReport`). Live for its card and the idle timer,
   * but no answer is coming until that work wakes the child (`childWorkPending`).
   */
  idleUntilWoken: boolean
  /** The terminal notification went out (a superseded run's too). */
  notified: boolean
  /** What it said, kept to re-send with fuller usage when a re-read adds steps behind it. */
  final?: TaskNotification
  refresh: boolean
  /** Σ(input + output + reasoning) over the child's own steps of this run. */
  tokens: number
  readonly toolUses: Set<string>
  lastToolName?: string
}

interface SessionState {
  readonly id: string
  /** The parent call a child runs under; undefined for the own session. */
  owner?: string
  /** The session that made that call (a child's parent); undefined for the own session. */
  parentID?: string
  model?: Model_Ref
  running: boolean
  turnStartedAt?: number
  /**
   * Calls of the running execution the host declined WITHOUT a message: a
   * messageless reject (`DeclinedError`) or a messageless form cancel
   * (`QuestionTool.CancelledError`). Either dies as a self-interrupt that ends
   * the turn `interrupted{user}` (formerly `shutdown`), and its tool fails
   * `aborted`; a reject or cancel WITH a message fails the tool with that
   * message and the turn goes on.
   */
  readonly declined: Map<string, 'denied' | 'form-cancelled'>
  /** Only a declined call failing `aborted` distinguishes this from an explicit Stop. */
  armedStop?: 'denied' | 'form-cancelled'
  /** A reconnect ended the turn without an idle row (shutdown): drop the late terminal event. */
  endedWithoutIdle: boolean
  /** The terminal notification for the current call went out. */
  notified: boolean
  /**
   * A child's execution started and has done no work yet (no step, text, reasoning, tool call
   * or ask): a move-only wake looks exactly like this (opencode 2.4.2+ moves a root's children
   * with it and wakes each one, `session.moved` only). The run is not reopened, nor a latched
   * child interrupted, until the first work event; an end with no work reports nothing new.
   */
  quietWake: boolean
  readonly messages: Map<string, MessageState>
  readonly tools: Map<string, ToolState>
  readonly idleSeen: Set<string>
  readonly usersSeen: Set<string>
  readonly compactionsSeen: Set<string>
  readonly inbox: Map<string, Session_Inbox_Delivery>
  readonly inboxItems: Map<string, SessionInboxItem>
  compactionId?: string
  compactionStartedAt?: number
  /**
   * The last compaction a re-read found settled: its live end may still
   * arrive without the start that names it (`compaction.ended` carries no id).
   */
  compactionFromRead?: string
  /** Compactions whose request usage went out (by compaction id). */
  readonly compactionsMetered: Set<string>
}

const PENDING_CHILD_BUFFER = 1_000

function newSession(id: string, owner?: string): SessionState {
  return {
    id,
    owner,
    running: false,
    declined: new Map(),
    endedWithoutIdle: false,
    notified: false,
    quietWake: false,
    messages: new Map(),
    tools: new Map(),
    idleSeen: new Set(),
    usersSeen: new Set(),
    compactionsSeen: new Set(),
    compactionsMetered: new Set(),
    inbox: new Map(),
    inboxItems: new Map()
  }
}

type Out = OpencodeMapperOutput[]

interface Usage {
  readonly cost: number
  readonly tokens: TokenUsage_Info
}

/** A compaction request's usage, with the model it ran on when the event names one. */
type CompactionUsage = Usage & { readonly model?: Model_Ref }
const ZERO_USAGE: Usage = {
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
}

function addUsage(a: Usage, b: Usage): Usage {
  return {
    cost: a.cost + b.cost,
    tokens: {
      input: a.tokens.input + b.tokens.input,
      output: a.tokens.output + b.tokens.output,
      reasoning: a.tokens.reasoning + b.tokens.reasoning,
      cache: {
        read: a.tokens.cache.read + b.tokens.cache.read,
        write: a.tokens.cache.write + b.tokens.cache.write
      }
    }
  }
}

function subtractUsage(a: Usage, b: Usage): Usage {
  const neg = (u: Usage): Usage => ({
    cost: -u.cost,
    tokens: {
      input: -u.tokens.input,
      output: -u.tokens.output,
      reasoning: -u.tokens.reasoning,
      cache: { read: -u.tokens.cache.read, write: -u.tokens.cache.write }
    }
  })
  return addUsage(a, neg(b))
}

/** Field-wise min. */
function minUsage(a: Usage, b: Usage): Usage {
  return {
    cost: Math.min(a.cost, b.cost),
    tokens: {
      input: Math.min(a.tokens.input, b.tokens.input),
      output: Math.min(a.tokens.output, b.tokens.output),
      reasoning: Math.min(a.tokens.reasoning, b.tokens.reasoning),
      cache: {
        read: Math.min(a.tokens.cache.read, b.tokens.cache.read),
        write: Math.min(a.tokens.cache.write, b.tokens.cache.write)
      }
    }
  }
}

/** Field-wise max(0, x); undefined when nothing is left (cost below a nano-dollar, no token). */
function positivePart(u: Usage): Usage | undefined {
  const p = (x: number) => (x > 0 ? x : 0)
  const out: Usage = {
    cost: u.cost > 1e-9 ? u.cost : 0,
    tokens: {
      input: p(u.tokens.input),
      output: p(u.tokens.output),
      reasoning: p(u.tokens.reasoning),
      cache: { read: p(u.tokens.cache.read), write: p(u.tokens.cache.write) }
    }
  }
  const t = out.tokens
  return out.cost > 0 || t.input || t.output || t.reasoning || t.cache.read || t.cache.write
    ? out
    : undefined
}

/** A run's status from the idle row its child's execution ended on. */
function idleStatus(outcome: 'succeeded' | 'failed' | 'interrupted'): TaskNotification['status'] {
  return outcome === 'succeeded' ? 'completed' : outcome === 'failed' ? 'failed' : 'stopped'
}

/** Where a turn ending at `idle` began: its first row after the previous idle. */
function turnStart(
  rows: readonly Session_Message_Info[],
  idle: Extract<Session_Message_Info, { type: 'idle' }>
): number {
  const end = rows.indexOf(idle)
  let start = idle.time.created
  for (let i = end - 1; i >= 0 && rows[i].type !== 'idle'; i--) start = rows[i].time.created
  return start
}

/** An assistant row created at or after `since`: the execution that began then did work. */
function workSince(rows: readonly Session_Message_Info[], since: number | undefined): boolean {
  return rows.some((row) => row.type === 'assistant' && row.time.created >= (since ?? 0))
}

/** Events that show an execution doing work (not merely woken): see `SessionState.quietWake`. */
function isWorkEvent(type: string): boolean {
  return (
    /^session\.(step|text|reasoning|tool)\./.test(type) ||
    type === 'permission.asked' ||
    type === 'form.created'
  )
}

function compactionUsage(
  cost: number | undefined,
  tokens: TokenUsage_Info | undefined,
  model?: Model_Ref
): { usage?: { cost: number; tokens: TokenUsage_Info; model?: Model_Ref } } {
  if (cost === undefined || tokens === undefined) return {}
  return { usage: { cost, tokens, ...(model ? { model } : {}) } }
}

// --- Mapper -----------------------------------------------------------------

export class OpencodeEventMapper {
  readonly sessionID: string
  private readonly own: SessionState
  /** Linked children (and grandchildren), by their own session id. */
  private readonly children = new Map<string, SessionState>()
  /** Announced (`session.created` with a followed parent) but not yet linked to a call. */
  private readonly pending = new Map<string, { parentID: string; buffer: OpencodeEvent[] }>()
  /** Every call that ran a child, in start order (a resumed child has several). */
  private readonly childCalls = new Map<string, { toolId: string; start?: number }[]>()
  /** The runs this mapper saw start, by their call: the figures of progress and notification. */
  private readonly runs = new Map<string, RunState>()
  /**
   * Children the user stopped (`stopRun`): a cancelled background grandchild's
   * completion WAKES its parent, so a stopped child that starts executing again
   * is interrupted again, until a new call links it (`linkChild`).
   */
  private readonly latched = new Set<string>()
  /**
   * `<subagent …>` reports already applied, by inbox item id (= the row it
   * becomes): a re-read replays every delivered one, and only new ones count.
   */
  private readonly reportsSeen = new Set<string>()
  /** Goal synthetic messages already turned into rows (inbox id), and the rounds seen per goal. */
  private readonly goalNotesSeen = new Set<string>()
  private readonly goalRounds = new Map<string, number>()
  /** Epoch ms of the event (or stored row) being applied: the clock of `usage.durationMs`. */
  private at = 0
  /** The location of the live event being applied (none for a stored row). */
  private eventDirectory: string | undefined
  /** Shell calls that run on in the background: `local_bash` roster tasks (ADR-073 §7). */
  private readonly shells = new BackgroundShellTracker()
  /** Open approval cards: request/form id → the asking session and the call it is about. */
  private readonly approvals = new Map<string, { sessionID: string; callID?: string }>()
  private readonly suggest: OpencodeEventMapperOptions['suggest']
  /** `seed()` replays settled history: it must not follow every old child. */
  private seeding = false
  /** Rows from a re-read are being applied (provenance the feed would have told is unknown). */
  private reading = false
  /**
   * Earlier calls a RE-READ call took a child over from. Live, a takeover of a run
   * that has not ended is a steer (`SUPERSEDED_SUMMARY`); read back, whether that
   * run was steered or had already ended on its own is in the CHILD's rows, applied
   * after the own session's (in this pass, or in the next round when the read just
   * linked the child). Decided once they were, else at the next live event.
   */
  private takeovers: { childID: string; toolId: string }[] = []
  /** Own-session usage already reported (see `emitOverhead`). */
  private accounted: Usage = ZERO_USAGE
  /** The own session's last cumulative usage (`session.usage.updated`). */
  private cumulative?: Usage
  /** Overhead reported that no compaction has claimed yet (see `uncounted`). */
  private overheadUnclaimed: Usage = ZERO_USAGE

  constructor(options: OpencodeEventMapperOptions) {
    this.sessionID = options.sessionID
    this.own = newSession(options.sessionID)
    this.own.model = options.model
    this.suggest = options.suggest
  }

  /**
   * The sessions a reconnect must re-read: the own one, then every linked
   * child whose call has not settled (a settled child has nothing left to
   * say; it is still routed if a later call resumes it).
   */
  followedSessions(): string[] {
    const live = [...this.children.values()].filter((child) => child.running || !child.notified)
    return [this.sessionID, ...live.map((child) => child.id)]
  }

  /**
   * Forget every open approval/form without retracting anything (no
   * outputs): the host dropped its cards (a lost connection), so the next
   * re-read must announce the requests that are still pending again instead of
   * taking them as already shown.
   */
  forgetRequests(): void {
    this.approvals.clear()
  }

  /** True between the own session's `execution.started` and its end. */
  get running(): boolean {
    return this.own.running
  }

  // ── Live events ────────────────────────────────────────────────────────────

  map(event: OpencodeEvent): OpencodeMapperOutput[] {
    if (event.type === 'server.connected') return []
    // Session-less: matched by shell id (any shell of the server, most of them not ours).
    if (event.type === 'shell.exited') return this.shellExited(event.data)
    const sessionID = eventSessionID(event)
    if (!sessionID) return []
    this.at = event.created
    this.eventDirectory = event.location?.directory
    const out: Out = []
    // A re-read's takeovers whose child could not be read back: the feed is live again.
    if (this.takeovers.length > 0) this.settleTakeovers(out)
    if (event.type === 'session.created') return [...out, ...this.announce(event)]
    const session = this.sessionOf(sessionID)
    if (!session) {
      const pending = this.pending.get(sessionID)
      if (pending && pending.buffer.length < PENDING_CHILD_BUFFER) pending.buffer.push(event)
      return out
    }
    this.apply(session, event, out)
    return out
  }

  private sessionOf(sessionID: string): SessionState | undefined {
    return sessionID === this.sessionID ? this.own : this.children.get(sessionID)
  }

  /** A child of a followed session was created: hold its events until a call links it. */
  private announce(event: EventOf<'session.created'>): Out {
    const { sessionID, parentID } = event.data
    if (sessionID === this.sessionID) {
      if (event.data.model) this.own.model = event.data.model
      return []
    }
    if (!parentID || !this.sessionOf(parentID) || this.children.has(sessionID)) return []
    if (!this.pending.has(sessionID)) this.pending.set(sessionID, { parentID, buffer: [] })
    return []
  }

  private apply(s: SessionState, event: OpencodeEvent, out: Out): void {
    const own = s === this.own
    if (s.quietWake && isWorkEvent(event.type)) this.workBegan(s, out)
    switch (event.type) {
      case 'session.step.started': {
        const { assistantMessageID, model, started } = event.data
        const message = this.messageOf(s, assistantMessageID, started)
        message.timestamp = started
        message.model = model
        message.credentialID = event.data.credentialID
        s.model = model
        return
      }
      case 'session.text.started':
      case 'session.reasoning.started': {
        const kind = event.type === 'session.text.started' ? 'text' : 'reasoning'
        const message = this.messageOf(s, event.data.assistantMessageID, event.created)
        if (!this.itemByOrdinal(message, kind, event.data.ordinal))
          message.items.push({
            kind,
            ordinal: event.data.ordinal,
            text: '',
            ended: false,
            index: null,
            open: false,
            gapped: false,
            ...(kind === 'reasoning' ? { startedAt: event.created } : {})
          })
        return
      }
      case 'session.text.delta':
      case 'session.reasoning.delta': {
        const kind = event.type === 'session.text.delta' ? 'text' : 'reasoning'
        const message = s.messages.get(event.data.assistantMessageID)
        const item = message && this.itemByOrdinal(message, kind, event.data.ordinal)
        // A delta of an item whose start we never saw (reconnect gap): wait for its end.
        if (!message || !item) {
          if (message)
            message.items.push({
              kind,
              ordinal: event.data.ordinal,
              text: '',
              ended: false,
              index: null,
              open: false,
              gapped: true
            })
          return
        }
        this.appendDelta(message, item, event.data.delta, out)
        return
      }
      case 'session.text.ended':
      case 'session.reasoning.ended': {
        const kind = event.type === 'session.text.ended' ? 'text' : 'reasoning'
        const message = this.messageOf(s, event.data.assistantMessageID, event.created)
        let item = this.itemByOrdinal(message, kind, event.data.ordinal)
        if (!item) {
          item = {
            kind,
            ordinal: event.data.ordinal,
            text: '',
            ended: false,
            index: null,
            open: false,
            gapped: false
          }
          message.items.push(item)
        }
        if (item.ended) return
        if (kind === 'reasoning' && item.startedAt !== undefined)
          item.durationMs = Math.max(0, event.created - item.startedAt)
        this.endItem(message, item, event.data.text, out)
        return
      }
      case 'session.tool.input.started': {
        const message = this.messageOf(s, event.data.assistantMessageID, event.created)
        this.toolOf(s, message, event.data.id, event.data.name, out)
        return
      }
      case 'session.tool.input.delta': {
        const tool = s.tools.get(event.data.id)
        if (!tool) return
        out.push({
          kind: 'tool-input-delta',
          toolUseId: event.data.id,
          delta: event.data.delta,
          ...this.ownerOf(tool.message)
        })
        return
      }
      case 'session.tool.input.ended':
        return
      case 'session.tool.called': {
        const message = this.messageOf(s, event.data.assistantMessageID, event.created)
        const tool = this.toolOf(s, message, event.data.id, undefined, out)
        tool.startedAt ??= event.created
        tool.input = toolInputRecord(event.data.input)
        this.noteRunTool(message, tool)
        this.setToolBlock(message, tool)
        out.push(this.messageOutput(message))
        return
      }
      case 'session.tool.progress': {
        const tool = s.tools.get(event.data.id)
        if (!tool) return
        this.toolProgress(tool, event.data.metadata, out)
        return
      }
      case 'session.tool.success': {
        const message = this.messageOf(s, event.data.assistantMessageID, event.created)
        const tool = this.toolOf(s, message, event.data.id, undefined, out)
        this.settleTool(
          s,
          tool,
          { ok: true, content: event.data.content, metadata: event.data.metadata },
          out
        )
        return
      }
      case 'session.tool.failed': {
        const message = this.messageOf(s, event.data.assistantMessageID, event.created)
        const tool = this.toolOf(s, message, event.data.id, undefined, out)
        this.settleTool(
          s,
          tool,
          {
            ok: false,
            error: event.data.error,
            content: event.data.content,
            metadata: event.data.metadata
          },
          out
        )
        return
      }
      case 'session.step.ended':
      case 'session.step.failed': {
        const message = s.messages.get(event.data.assistantMessageID)
        if (message) this.sealMessage(message, out)
        const { cost, tokens } = event.data
        if (message && cost !== undefined && tokens !== undefined)
          this.meter(
            s,
            message,
            { cost, tokens },
            event.type === 'session.step.ended' ? event.data.finish : 'error',
            out
          )
        return
      }
      case 'session.step.streamed':
        return
      case 'session.usage.updated':
        if (!own) return
        this.cumulative = { cost: event.data.cost, tokens: event.data.tokens }
        out.push({ kind: 'session-usage', cost: event.data.cost, tokens: event.data.tokens })
        // Mid-turn the steps are still landing; settle the remainder when quiet.
        if (!s.running) this.emitOverhead(out)
        return
      case 'session.execution.started':
        s.running = true
        s.turnStartedAt = event.created
        s.declined.clear()
        s.armedStop = undefined
        s.endedWithoutIdle = false
        if (own) out.push({ kind: 'turn-start' })
        else s.quietWake = true
        return
      case 'session.execution.succeeded':
        this.endExecution(s, { outcome: 'succeeded' }, event.created, event.id, out)
        return
      case 'session.execution.failed':
        this.endExecution(
          s,
          { outcome: 'failed', error: event.data.error },
          event.created,
          event.id,
          out
        )
        return
      case 'session.execution.interrupted':
        this.endExecution(
          s,
          { outcome: 'interrupted', reason: event.data.reason },
          event.created,
          event.id,
          out
        )
        return
      case 'session.retry.scheduled':
        if (own)
          out.push({
            kind: 'retry',
            attempt: event.data.attempt,
            at: event.data.at,
            error: event.data.error
          })
        return
      case 'session.compaction.started': {
        s.compactionId = event.data.inputID ?? messageIdFromEvent(event.id)
        s.compactionStartedAt = event.created
        if (own) out.push({ kind: 'compaction', phase: 'started', reason: event.data.reason })
        return
      }
      case 'session.compaction.delta':
        return
      case 'session.compaction.ended':
        this.endCompaction(
          s,
          {
            phase: 'ended',
            reason: event.data.reason,
            summary: event.data.text,
            usage: compactionUsage(event.data.cost, event.data.tokens, event.data.model).usage
          },
          event.id,
          event.created,
          out
        )
        return
      case 'session.compaction.failed':
        this.endCompaction(
          s,
          {
            phase: 'failed',
            reason: event.data.reason,
            error: event.data.error,
            usage: compactionUsage(event.data.cost, event.data.tokens).usage
          },
          event.id,
          event.created,
          out
        )
        return
      case 'permission.asked':
        this.ask(s, event.data, out)
        return
      case 'permission.replied':
        if (event.data.reply === 'reject') this.declineCall(s, event.data.requestID, 'denied')
        this.resolve(event.data.requestID, out)
        return
      case 'form.created':
        this.askForm(s, event.data.form, out)
        return
      case 'form.cancelled':
        this.declineCall(s, event.data.id, 'form-cancelled')
        this.resolve(event.data.id, out)
        return
      case 'form.replied':
        this.resolve(event.data.id, out)
        return
      case 'session.inbox.enqueued': {
        // A child's report reaches its parent's inbox: the own session's or a child's.
        if (event.data.item.type === 'synthetic')
          this.applyReport(event.data.inboxID, event.data.item.payload.text, out)
        if (!own) return
        const { inboxID, item } = event.data
        if (item.type === 'synthetic') this.goalNote(inboxID, item.payload, event.created, out)
        s.inboxItems.set(inboxID, item)
        if (s.inbox.has(inboxID)) return
        s.inbox.set(inboxID, item.delivery)
        out.push({ kind: 'inbox', change: 'enqueued', inboxID, delivery: item.delivery, item })
        return
      }
      case 'session.inbox.delivered': {
        if (!own) return
        const { inboxID } = event.data
        const known = s.inbox.delete(inboxID)
        const item = s.inboxItems.get(inboxID)
        s.inboxItems.delete(inboxID)
        if (known) out.push({ kind: 'inbox', change: 'delivered', inboxID })
        if (item?.type === 'user' && !s.usersSeen.has(inboxID)) {
          s.usersSeen.add(inboxID)
          const message = userChatMessage(inboxID, item.payload, event.created)
          if (message) out.push({ kind: 'user-message', inboxID, message })
        }
        return
      }
      case 'session.inbox.cancelled': {
        if (!own) return
        s.inboxItems.delete(event.data.inboxID)
        if (s.inbox.delete(event.data.inboxID))
          out.push({ kind: 'inbox', change: 'cancelled', inboxID: event.data.inboxID })
        return
      }
      case 'session.inbox.delivery.changed': {
        if (!own) return
        const { inboxID, delivery } = event.data
        if (s.inbox.get(inboxID) === delivery) return
        s.inbox.set(inboxID, delivery)
        out.push({ kind: 'inbox', change: 'delivery-changed', inboxID, delivery })
        return
      }
      case 'session.renamed':
        if (own) out.push({ kind: 'session-renamed', title: event.data.title })
        return
      case 'session.moved':
        if (own) out.push({ kind: 'session-moved', directory: event.data.location.directory })
        return
      case 'session.model.selected':
        s.model = event.data.model
        if (own) out.push({ kind: 'model-selected', model: event.data.model })
        return
      case 'session.agent.selected':
        if (own) out.push({ kind: 'agent-selected', agent: event.data.agent })
        return
      case 'session.deleted':
        if (own) out.push({ kind: 'session-deleted' })
        return
      default:
        return
    }
  }

  // ── Messages and items ─────────────────────────────────────────────────────

  private messageOf(
    s: SessionState,
    id: string,
    timestamp: number,
    owner: string | undefined = s.owner
  ): MessageState {
    let message = s.messages.get(id)
    if (!message) {
      message = {
        id,
        timestamp,
        items: [],
        blocks: [],
        metered: false,
        ...(owner ? { owner } : {})
      }
      s.messages.set(id, message)
    }
    return message
  }

  private itemByOrdinal(
    message: MessageState,
    kind: 'text' | 'reasoning',
    ordinal: number
  ): ItemState | undefined {
    return message.items.find((item) => item.kind === kind && item.ordinal === ordinal)
  }

  private snapshot(message: MessageState): ChatMessage {
    return {
      id: message.id,
      role: 'assistant',
      content: message.blocks.map((block) => ({ ...block })),
      timestamp: message.timestamp,
      ...(message.model ? { model: modelLabel(message.model) } : {})
    }
  }

  private ownerField(s: SessionState): { ownerToolUseId?: string } {
    return s.owner ? { ownerToolUseId: s.owner } : {}
  }

  private messageOutput(message: MessageState): OpencodeMapperOutput {
    return { kind: 'message', message: this.snapshot(message), ...this.ownerOf(message) }
  }

  private ownerOf(message: MessageState): { ownerToolUseId?: string } {
    return message.owner ? { ownerToolUseId: message.owner } : {}
  }

  /**
   * The call a child's step at `time` ran under: the last call of that child
   * that started at or before it (the cold converter splits a resumed child
   * the same way). Falls back to the current link.
   */
  private ownerAt(s: SessionState, time: number): string | undefined {
    const calls = this.childCalls.get(s.id) ?? []
    if (calls.length === 0 || calls.some((call) => call.start === undefined)) return s.owner
    let owner = calls[0].toolId
    for (const call of calls) if ((call.start as number) <= time) owner = call.toolId
    return owner
  }

  private target(message: MessageState, item: ItemState): ItemStreamTarget {
    return {
      messageId: message.id,
      blockIndex: item.index ?? 0,
      kind: item.kind === 'reasoning' ? 'thinking' : 'text',
      ...this.ownerOf(message)
    }
  }

  private textBlock(item: ItemState): ContentBlock {
    return item.kind === 'reasoning'
      ? {
          type: 'thinking',
          text: item.text,
          ...(item.ended && item.durationMs !== undefined ? { durationMs: item.durationMs } : {})
        }
      : { type: 'text', text: item.text }
  }

  private place(message: MessageState, item: ItemState): void {
    item.index = message.blocks.length
    message.blocks.push(this.textBlock(item))
  }

  private appendDelta(message: MessageState, item: ItemState, delta: string, out: Out): void {
    if (item.ended || item.gapped || !delta) return
    if (item.index === null) {
      // First content: place the block empty and open its stream on it.
      this.place(message, item)
      item.open = true
      out.push({
        kind: 'item-open',
        open: {
          target: this.target(message, item),
          message: this.snapshot(message),
          ...(item.kind === 'reasoning' && item.startedAt !== undefined
            ? { startedAt: item.startedAt }
            : {})
        }
      })
    } else if (!item.open) return
    item.text += delta
    message.blocks[item.index!] = this.textBlock(item)
    out.push({ kind: 'item-delta', target: this.target(message, item), chunk: delta })
  }

  /** `text` is authoritative (the `*.ended` payload, or the stored row). */
  private endItem(message: MessageState, item: ItemState, text: string, out: Out): void {
    item.text = text
    item.ended = true
    item.gapped = false
    if (item.index === null) {
      if (!text) return
      this.place(message, item)
      out.push(this.messageOutput(message))
      return
    }
    message.blocks[item.index] = this.textBlock(item)
    if (item.open) {
      item.open = false
      out.push({
        kind: 'item-seal',
        seal: {
          target: this.target(message, item),
          message: this.snapshot(message),
          ...this.ownerOf(message)
        }
      })
    } else out.push(this.messageOutput(message))
  }

  /** Close every stream still open in a message, on what it has (a safety net: `*.ended` normally does it). */
  private sealMessage(message: MessageState, out: Out): void {
    for (const item of message.items) {
      if (!item.open || item.index === null) continue
      item.open = false
      item.ended = true
      out.push({
        kind: 'item-seal',
        seal: {
          target: this.target(message, item),
          message: this.snapshot(message),
          ...this.ownerOf(message)
        }
      })
    }
  }

  private sealSession(s: SessionState, out: Out): void {
    for (const message of s.messages.values()) this.sealMessage(message, out)
  }

  // ── Tools ──────────────────────────────────────────────────────────────────

  private toolOf(
    s: SessionState,
    message: MessageState,
    id: string,
    name: string | undefined,
    out: Out
  ): ToolState {
    let tool = s.tools.get(id)
    if (tool) {
      if (name) tool.name = name
      return tool
    }
    tool = { id, name: name ?? 'unknown', message, input: {}, settled: false, asked: false }
    s.tools.set(id, tool)
    this.noteRunTool(message, tool)
    const item: ItemState = {
      kind: 'tool',
      toolId: id,
      text: '',
      ended: false,
      index: null,
      open: false,
      gapped: false
    }
    message.items.push(item)
    item.index = message.blocks.length
    message.blocks.push(this.toolBlock(tool))
    out.push(this.messageOutput(message))
    return tool
  }

  private toolBlock(tool: ToolState): ContentBlock {
    return {
      type: 'tool_use',
      toolUseId: tool.id,
      toolName: tool.name,
      toolInput: { ...tool.input }
    }
  }

  private setToolBlock(message: MessageState, tool: ToolState): void {
    const item = message.items.find((candidate) => candidate.toolId === tool.id)
    if (item?.index != null) message.blocks[item.index] = this.toolBlock(tool)
  }

  private toolProgress(
    tool: ToolState,
    metadata: { readonly [key: string]: unknown },
    out: Out
  ): void {
    if (SHELL_TOOL_NAMES.has(tool.name) && typeof metadata.shellID === 'string' && !tool.shellID) {
      tool.shellID = metadata.shellID
      out.push({
        kind: 'shell-started',
        toolUseId: tool.id,
        shellID: metadata.shellID,
        ...(this.eventDirectory ? { directory: this.eventDirectory } : {}),
        ...this.ownerOf(tool.message)
      })
    }
    const child = subagentChildSession(tool.name, metadata)
    if (child) this.linkChild(tool, child, out)
  }

  /** Route a child's events under the call that runs it (a resumed child re-links under the newer call). */
  private linkChild(tool: ToolState, childID: string, out: Out): void {
    if (tool.childSession === childID || this.seeding) return
    tool.childSession = childID
    const calls = this.childCalls.get(childID) ?? []
    if (!calls.some((call) => call.toolId === tool.id))
      calls.push({
        toolId: tool.id,
        ...(tool.startedAt !== undefined ? { start: tool.startedAt } : {})
      })
    if (calls.every((call) => call.start !== undefined))
      calls.sort((a, b) => (a.start as number) - (b.start as number))
    this.childCalls.set(childID, calls)
    let child = this.children.get(childID)
    const previous = child?.owner
    if (child) {
      child.owner = tool.id
      child.notified = false
    } else {
      child = newSession(childID, tool.id)
      this.children.set(childID, child)
    }
    child.parentID = this.sessionOfCall(tool)
    // A new call takes the child over: the user's earlier Stop is spent, and what runs now
    // is that call's own round, not a move-only wake.
    this.latched.delete(childID)
    child.quietWake = false
    // opencode lets a `sessionID` call STEER a child that is still running (it
    // joins the child's job): the earlier call is then never told its child
    // ended — settle its card now, or its task record would hold the parent
    // as waiting for good.
    if (previous && previous !== tool.id) {
      if (this.reading) this.takeovers.push({ childID, toolId: previous })
      else this.notifyTask(childID, previous, 'completed', out, SUPERSEDED_SUMMARY)
    }
    const run: RunState = {
      toolId: tool.id,
      childID,
      parentToolUseId: tool.message.owner ?? null,
      startedAt: tool.startedAt ?? this.at,
      runIndex: calls.findIndex((call) => call.toolId === tool.id) + 1,
      // opencode 2.3.0 runs every subagent in the background: the call answers at once and
      // the child's own end is the run's notification.
      background: true,
      ...(typeof tool.input.description === 'string' && tool.input.description
        ? { description: tool.input.description }
        : {}),
      stopped: false,
      idleUntilWoken: false,
      notified: false,
      refresh: false,
      tokens: 0,
      toolUses: new Set()
    }
    this.runs.set(tool.id, run)
    out.push({
      kind: 'subagent-started',
      toolUseId: tool.id,
      childSessionId: childID,
      ...this.ownerOf(tool.message)
    })
    out.push(this.taskStarted(run))
    const pending = this.pending.get(childID)
    this.pending.delete(childID)
    const at = this.at
    const directory = this.eventDirectory
    for (const event of pending?.buffer ?? []) {
      this.at = event.created ?? this.at
      this.eventDirectory = event.location?.directory
      this.apply(child, event, out)
    }
    this.at = at
    this.eventDirectory = directory
  }

  /**
   * The run's `session:task-started` (ADR-073). `toolUseId` is the PER-RUN call
   * (each call has its own card and roster row; a resume is a new call), and
   * every run wakes the parent when it ends (pi parity).
   */
  private taskStarted(run: RunState): OpencodeMapperOutput {
    return {
      kind: 'task-started',
      data: {
        toolUseId: run.toolId,
        taskId: run.childID,
        taskType: 'local_agent',
        runIndex: run.runIndex,
        startedAt: run.startedAt,
        wakesParent: true,
        // Every run is a background one (opencode 2.3.0 removed foreground subagents), and
        // the flag is never `false`: the cards offer "Send to background" only for an
        // explicit `isBackgrounded: false`, and `backgroundTask` is not implemented (ADR-111 §4).
        ...(run.background ? { isBackgrounded: true } : {}),
        ...(run.description ? { description: run.description } : {})
      }
    }
  }

  /**
   * The first work of a child's execution (`quietWake`): only now is it a real round. A
   * latched (user-stopped) child is interrupted again, a finished run is reopened. `ended`:
   * the execution is already over (a re-read), so there is nothing left to interrupt.
   */
  private workBegan(s: SessionState, out: Out, ended = false): void {
    s.quietWake = false
    if (this.latched.has(s.id)) {
      if (!ended) out.push({ kind: 'reinterrupt', sessionID: s.id })
    } else this.reopenRun(s, out)
  }

  /**
   * A child whose run already ended started executing again under the SAME call
   * (nothing re-linked it): opencode woke it for its own background work's notice
   * (a shell, a grandchild), or someone prompted it directly. Since 2.3.0 the
   * child reports every such round to its parent, so the run is live again —
   * its card runs, it holds the idle timer — until its next end notifies it once
   * more, under the same run index (the reducer folds the two). Cold history
   * reads the same run: its segment's last idle row that closes work, last text
   * and every step.
   *
   * Only a wake that DOES work reopens it (`workBegan`, at the first step, text,
   * tool call or ask): opencode 2.4.2+ also wakes every finished child when its
   * root moves, for the `session.moved` alone (no prompt, no assistant row, a
   * clean end), and upstream reports nothing for that. A no-work end that
   * fails is reported, so it reopens at its end.
   */
  private reopenRun(s: SessionState, out: Out, idleUntilWoken = false): void {
    if (s === this.own || !s.owner || !s.notified) return
    const run = this.runs.get(s.owner)
    if (!run?.notified) return
    run.notified = false
    run.idleUntilWoken = idleUntilWoken
    run.background = true
    run.final = undefined
    run.refresh = false
    s.notified = false
    out.push(this.taskStarted(run))
  }

  /**
   * A child's `<subagent … state="…">` report to a followed session (`id` is its
   * inbox item, = the row it becomes). It follows the child's end, which already
   * notified the run. `running` says that round ended while the child's own
   * background work (a shell, a grandchild) still runs and will wake it: the run
   * is live again from now — card running, idle timer held (ADR-111 §3) — not
   * only once the child wakes. Any other state needs nothing: the end said it.
   * A child the user stopped is not re-armed (`latched`).
   */
  /** A goal plugin synthetic message (D9): one compact row, once per id, live or from a read. */
  private goalNote(id: string, payload: GoalSyntheticPayload, at: number, out: Out): void {
    const goalID = goalSyntheticID(payload)
    if (goalID === null || this.goalNotesSeen.has(id)) return
    this.goalNotesSeen.add(id)
    const kickoff = Boolean(payload.description?.trim())
    const round = (this.goalRounds.get(goalID) ?? 0) + (kickoff ? 0 : 1)
    this.goalRounds.set(goalID, round)
    out.push({ kind: 'message', message: goalSyntheticNote(id, payload, round, at) })
  }

  private applyReport(id: string, text: string, out: Out): void {
    if (this.reportsSeen.has(id)) return
    const report = subagentReport(text)
    if (!report) return
    this.reportsSeen.add(id)
    if (report.state !== 'running' || this.seeding || this.latched.has(report.childID)) return
    const child = this.children.get(report.childID)
    if (child && (!child.running || child.quietWake)) this.reopenRun(child, out, true)
  }

  /**
   * After a user Stop's interrupts went out (`stopRun`): settle `stopped` the
   * runs of the stopped sessions that are not executing. An interrupt of an idle
   * session is a no-op upstream, so a run its child's `running` report re-armed
   * (the child waits on its own background work) would otherwise stay live until
   * that work wakes the child, which may be never (a dev server). A later wake is
   * interrupted again (the latch). Running ones end on their own events.
   */
  settleIdleStops(sessions: readonly string[]): OpencodeMapperOutput[] {
    const out: Out = []
    for (const id of sessions) {
      const s = this.children.get(id)
      if (!s?.owner || s.notified) continue
      const run = this.runs.get(s.owner)
      // Executing is left to its own end — unless it is only a move-only wake of a run that
      // sits idle (re-armed): nothing will end that run but this.
      if (s.running && !(s.quietWake && run?.idleUntilWoken)) continue
      if (run?.stopped) this.notifyTask(s.id, s.owner, 'stopped', out)
    }
    return out
  }

  /**
   * After a dispatcher's give-up (Stop, timeout, abort, a hand-back report)
   * interrupted `sessions`: what a user Stop of each child's card does
   * (`stopRun` + `settleIdleStops`) — every live run of those children is marked
   * user-stopped and its child latched (a later wake is interrupted again), and
   * the runs of the ones NOT executing are settled `stopped` now, since their
   * interrupt ended nothing upstream (an idle child waiting on its own background
   * work, one not started yet). An executing one ends on its own events.
   */
  settleGiveUp(sessions: readonly string[]): OpencodeMapperOutput[] {
    for (const id of sessions) {
      const s = this.children.get(id)
      const run = s?.owner ? this.runs.get(s.owner) : undefined
      if (!s || !run || run.notified) continue
      run.stopped = true
      this.latched.add(s.id)
    }
    return this.settleIdleStops(sessions)
  }

  /** A tool the child ran, for its run's `toolUses` and `lastToolName`. */
  private noteRunTool(message: MessageState, tool: ToolState): void {
    const run = message.owner ? this.runs.get(message.owner) : undefined
    if (!run) return
    if (run.notified && this.reading && !run.toolUses.has(tool.id)) run.refresh = true
    run.toolUses.add(tool.id)
    if (tool.name !== 'unknown') run.lastToolName = tool.name
  }

  private runUsage(run: RunState): NonNullable<TaskNotification['usage']> {
    return {
      totalTokens: run.tokens,
      toolUses: run.toolUses.size,
      durationMs: Math.max(0, this.at - run.startedAt)
    }
  }

  /** True while a background child's run has not ended: the session must outlast it. */
  hasLiveBackgroundChild(): boolean {
    for (const run of this.runs.values()) if (run.background && !run.notified) return true
    return false
  }

  /**
   * True while the own session still has a child's answer to take in: a child's
   * run that has not ended its first round (launched, not started or executing),
   * a child executing right now (a later round), or a child's `<subagent>` report
   * waiting in the own inbox (a fast child ended before its parent's turn did;
   * the report wakes the parent for an execution that reads it). NOT a run only
   * a `running` report keeps live: its child sits idle while its own background
   * work runs (a dev server may never end), so no answer is coming — the card
   * still shows it running and it holds the idle timer (`hasLiveBackgroundChild`).
   * Since 2.3.0 the turn that launches a subagent ends on the launch, so a caller
   * waiting for the agent's ANSWER (a dispatch target, owner ruling 3) waits
   * until this is false at the end of an execution.
   */
  childWorkPending(): boolean {
    for (const run of this.runs.values())
      if (run.background && !run.notified && !run.idleUntilWoken) return true
    for (const child of this.children.values()) if (child.running) return true
    for (const item of this.own.inboxItems.values())
      if (item.type === 'synthetic' && subagentReport(item.payload.text)) return true
    return false
  }

  /** The session a call was made in (its tool state lives there). */
  private sessionOfCall(tool: ToolState): string {
    for (const s of [this.own, ...this.children.values()])
      if (s.tools.get(tool.id) === tool) return s.id
    return this.sessionID
  }

  /**
   * The user's Stop on one subagent card: what to interrupt, and the marks that
   * make it read as the user's. Null when the call has no live run (never ran,
   * ended, or a later call took its child over). The plan lists the child and
   * every live descendant, deepest first (a grandchild survives its parent's
   * interrupt — every child is a background one — so each is stopped itself);
   * nothing else is touched.
   * The runs are marked user-stopped and the children latched BEFORE the
   * interrupts go out: a non-ok end then reads `stopped`, a completion that won
   * the race stays `completed`, and a stopped child a cancelled grandchild wakes
   * is interrupted again (`reinterrupt`). `undo(sessions)` takes the marks and
   * latches of just those sessions back (default: all) when the interrupt could
   * not be sent: a descendant that WAS interrupted keeps `stopped`.
   */
  stopRun(toolUseId: string): {
    sessions: string[]
    undo: (sessions?: readonly string[]) => void
  } | null {
    const run = this.runs.get(toolUseId)
    if (!run || run.notified) return null
    const child = this.children.get(run.childID)
    if (!child || child.owner !== toolUseId) return null
    // Levels below `child` (0 = not below it); bounded against a malformed cycle.
    const levelBelow = (s: SessionState): number => {
      let at: SessionState | undefined = s
      for (let n = 0; at && n < 64; n++) {
        if (at.parentID === child.id) return n + 1
        at = at.parentID ? this.children.get(at.parentID) : undefined
      }
      return 0
    }
    const descendants = [...this.children.values()]
      .filter((s) => s !== child && levelBelow(s) > 0 && (s.running || !s.notified))
      .sort((a, b) => levelBelow(b) - levelBelow(a))
    const stopping = [...descendants, child]
    const marked: { sessionID: string; run: RunState }[] = []
    const latchedNow: string[] = []
    for (const s of stopping) {
      const r = s.owner ? this.runs.get(s.owner) : undefined
      if (r && !r.stopped) {
        r.stopped = true
        marked.push({ sessionID: s.id, run: r })
      }
      if (!this.latched.has(s.id)) {
        this.latched.add(s.id)
        latchedNow.push(s.id)
      }
    }
    return {
      sessions: stopping.map((s) => s.id),
      undo: (sessions) => {
        const only = sessions ? new Set(sessions) : null
        for (const { sessionID, run: r } of marked)
          if (!only || only.has(sessionID)) r.stopped = false
        for (const id of latchedNow) if (!only || only.has(id)) this.latched.delete(id)
      }
    }
  }

  private settleTool(
    s: SessionState,
    tool: ToolState,
    outcome:
      | {
          ok: true
          content: readonly Tool_Content[]
          metadata?: { readonly [key: string]: unknown }
        }
      | {
          ok: false
          error: Session_StructuredError
          content?: readonly Tool_Content[]
          metadata?: { readonly [key: string]: unknown }
        },
    out: Out
  ): void {
    if (tool.settled) return
    tool.settled = true
    // A messageless decline: the call dies `aborted` and interrupts the turn.
    const declined = s.declined.get(tool.id)
    if (declined && !outcome.ok && outcome.error.type === 'aborted') s.armedStop = declined
    const result = outcome.ok
      ? toolSuccessResult(tool.id, tool.name, outcome.content, outcome.metadata)
      : toolFailureResult(tool.id, outcome.error, outcome.content, outcome.metadata)
    out.push({ kind: 'tool-result', result, ...this.ownerOf(tool.message) })
    // Rejected with no ask seen: a deny rule inside opencode. Not decidable from
    // a re-read (the ask may have been in the gap, answered by the host).
    const reason = outcome.ok ? undefined : reviewRationale(outcome.error.message)
    if (!outcome.ok && outcome.error.type === 'permission.rejected' && !tool.asked && !this.reading)
      out.push({
        kind: 'permission-denial',
        toolUseId: tool.id,
        denial: {
          type: 'permission_denial',
          toolUseId: tool.id,
          denialId: `opencode-rule:${tool.id}`,
          source: 'rule',
          ...(reason ? { reason } : {})
        },
        ...this.ownerOf(tool.message)
      })
    if (outcome.ok && SHELL_TOOL_NAMES.has(tool.name))
      this.shellBackgrounded(tool, outcome.metadata, out)
    if (!SUBAGENT_TOOL_NAMES.has(tool.name)) return
    const childID =
      tool.childSession ??
      subagentChildSession(
        tool.name,
        outcome.metadata,
        outcome.ok ? result.result : outcome.error.message
      )
    if (!childID) return
    if (tool.childSession !== childID) this.linkChild(tool, childID, out)
    // The launch acknowledgement (every successful call since 2.3.0): the child's own end
    // is the run's notification, whether it is still to come or already went out.
    if (outcome.ok && subagentBackgrounded(outcome.metadata)) return
    // The call itself failed (a launch refused or cut short): nothing runs on, and its
    // error is the run's result. A `completed` answer is the foreground shape of data
    // older than 2.3.0, never sent live by a supported server.
    const run = this.runs.get(tool.id)
    if (run && !outcome.ok && !run.notified) run.background = false
    this.notifyTask(
      childID,
      tool.id,
      outcome.ok ? 'completed' : outcome.error.type === 'aborted' ? 'stopped' : 'failed',
      out,
      result.result
    )
  }

  /**
   * A shell call that settled while its command runs on (`background: true`, or moved there at
   * its timeout): `metadata.status === 'running'`. Not from `seed()`: a resumed chat lists no
   * shells (Claude's rule), and nothing would end one whose end was never seen. A feed-gap re-read
   * registers it (no location then: the session's own is used).
   */
  private shellBackgrounded(
    tool: ToolState,
    metadata: { readonly [key: string]: unknown } | undefined,
    out: Out
  ): void {
    if (this.seeding || metadata?.status !== 'running' || typeof metadata.shellID !== 'string')
      return
    const registered = this.shells.register({
      shellID: metadata.shellID,
      toolUseId: tool.id,
      command: typeof tool.input.command === 'string' ? tool.input.command : '',
      startedAt: tool.startedAt ?? this.at,
      ...(this.eventDirectory ? { directory: this.eventDirectory } : {})
    })
    if (!registered) return
    out.push({ kind: 'task-started', data: registered.started })
    if (registered.ended) out.push({ kind: 'task-notification', notification: registered.ended })
  }

  /** A shell ended (`shell.exited`, or a status read after a gap): its roster task's notification. */
  shellExited(end: ShellEnd): OpencodeMapperOutput[] {
    const notification = this.shells.end(end)
    return notification ? [{ kind: 'task-notification', notification }] : []
  }

  /** A shell still running after a gap: its task start again (a disconnect cleared the record). */
  shellStillRunning(shellID: string): OpencodeMapperOutput[] {
    const data = this.shells.restart(shellID)
    return data ? [{ kind: 'task-started', data }] : []
  }

  /** The background shells not seen ending. */
  liveShells(): readonly BackgroundShell[] {
    return this.shells.live()
  }

  /** The background shell a call ran, running or ended. */
  backgroundShell(toolUseId: string): BackgroundShell | undefined {
    return this.shells.ofCall(toolUseId)
  }

  hasLiveBackgroundShell(): boolean {
    return this.shells.hasLive()
  }

  /** The last text a child said in the run of `toolId`: a background run's result. */
  private childText(child: SessionState, toolId: string): string {
    let text = ''
    for (const message of child.messages.values()) {
      if (message.owner !== toolId) continue
      for (const block of message.blocks) if (block.type === 'text' && block.text) text = block.text
    }
    return text
  }

  /**
   * The terminal notification of a call's run, once per end (a run `reopenRun`
   * re-armed is told again at its next end). A superseded run (the child now
   * belongs to a later call) is told without touching the child.
   */
  private notifyTask(
    childID: string,
    toolUseId: string,
    status: TaskNotification['status'],
    out: Out,
    text?: string
  ): void {
    const run = this.runs.get(toolUseId)
    if (run?.notified) return
    const child = this.children.get(childID)
    const current = child?.owner === toolUseId
    if (!run && current && child.notified) return
    if (run) run.notified = true
    if (child && current) {
      child.notified = true
      this.sealSession(child, out)
    }
    const notification: TaskNotification = {
      taskId: childID,
      toolUseId,
      // The user stopped it: a failure that is the Stop's own reads `stopped`.
      status: run?.stopped && status !== 'completed' ? 'stopped' : status,
      outputFile: '',
      summary: taskSummary(text),
      ...(run
        ? {
            usage: this.runUsage(run),
            runIndex: run.runIndex,
            ...(run.background ? { isBackgrounded: true } : {})
          }
        : {})
    }
    if (run) run.final = notification
    out.push({ kind: 'task-notification', notification })
  }

  /**
   * A re-read of a child's rows can land steps behind the terminal notification
   * (the call settled first, in the own session's rows): send it again with the
   * run's final usage. The reducer folds a second notification of the same run
   * into the first, keeping the fuller usage.
   */
  private refreshNotifications(out: Out): void {
    for (const run of this.runs.values()) {
      if (!run.refresh || !run.final) continue
      run.refresh = false
      out.push({
        kind: 'task-notification',
        notification: {
          ...run.final,
          usage: { ...this.runUsage(run), durationMs: run.final.usage?.durationMs ?? 0 }
        }
      })
    }
  }

  // ── Turn ends ──────────────────────────────────────────────────────────────

  private endExecution(
    s: SessionState,
    end:
      | { outcome: 'succeeded' }
      | { outcome: 'failed'; error: Session_StructuredError }
      | { outcome: 'interrupted'; reason: 'user' | 'shutdown' | 'superseded' | 'inactivity' },
    created: number,
    eventID: string,
    out: Out
  ): void {
    // A shutdown writes no idle row; every other end does, under this id. A
    // re-read already reported this end — unless a later live start re-armed
    // the turn (the read reflected a turn that started after the reconnect),
    // when the consumer, having seen that start, needs the end again.
    const idleId = messageIdFromEvent(eventID)
    if (s.idleSeen.has(idleId) && !s.running) return
    if (
      end.outcome === 'interrupted' &&
      end.reason === 'shutdown' &&
      s.endedWithoutIdle &&
      !s.running
    ) {
      s.endedWithoutIdle = false
      return
    }
    s.idleSeen.add(idleId)
    const durationMs = Math.max(0, created - (s.turnStartedAt ?? created))
    const reason: OpencodeStopReason | undefined =
      end.outcome !== 'interrupted'
        ? undefined
        : (end.reason === 'user' || end.reason === 'shutdown') && s.armedStop
          ? s.armedStop
          : end.reason
    this.finishTurn(
      s,
      end.outcome,
      reason,
      end.outcome === 'failed' ? end.error : undefined,
      durationMs,
      out
    )
  }

  private finishTurn(
    s: SessionState,
    outcome: 'succeeded' | 'failed' | 'interrupted',
    reason: OpencodeStopReason | undefined,
    error: Session_StructuredError | undefined,
    durationMs: number,
    out: Out
  ): void {
    const quiet = s.quietWake
    s.quietWake = false
    s.running = false
    s.declined.clear()
    s.armedStop = undefined
    s.turnStartedAt = undefined
    this.sealSession(s, out)
    // Nothing answers a card once its execution is over: an interrupt drops
    // pending permission asks with no `permission.replied` (core/src/permission.ts
    // assert: only `pending.delete`). A running child outlives its parent's end —
    // since 2.3.0 every child is a background one, and a parent interrupt leaves
    // it running (ADR-111 §4) — so it keeps its cards.
    this.resolveAll(s.id, out)
    if (s === this.own)
      for (const child of this.children.values()) if (!child.running) this.resolveAll(child.id, out)
    // A child announced under this session but never linked to a call will not be.
    for (const [childID, pending] of [...this.pending])
      if (pending.parentID === s.id) this.pending.delete(childID)
    if (s !== this.own) {
      const status: TaskNotification['status'] =
        outcome === 'succeeded' ? 'completed' : outcome === 'failed' ? 'failed' : 'stopped'
      // An execution that did no work and ended clean, on a run that already had its round
      // (it ended, or a `running` report re-armed it), is a move-only wake (`quietWake`):
      // upstream reports nothing for it, and neither do we (a re-armed run keeps its idle
      // hold). A failed or interrupted one it does report, and so is a run's first round.
      const run = s.owner ? this.runs.get(s.owner) : undefined
      if (
        quiet &&
        (run?.notified || run?.idleUntilWoken) &&
        (outcome === 'succeeded' || (outcome === 'interrupted' && reason === 'shutdown'))
      )
        return
      if (quiet && !this.latched.has(s.id)) this.reopenRun(s, out)
      // The child's end is its run's terminal notification (every run is a background one).
      if (s.owner) this.notifyTask(s.id, s.owner, status, out, this.childText(s, s.owner))
      return
    }
    this.emitOverhead(out)
    if (outcome === 'succeeded') out.push({ kind: 'result', sessionId: s.id, durationMs })
    else if (outcome === 'interrupted')
      out.push({ kind: 'stopped', sessionId: s.id, reason: reason ?? 'unknown', durationMs })
    else if (error?.type === 'provider.auth' && s.model?.providerID)
      out.push({
        kind: 'auth-required',
        sessionId: s.id,
        vendorId: s.model.providerID,
        message: error.message || 'Authentication required',
        durationMs
      })
    else
      out.push({
        kind: 'error',
        sessionId: s.id,
        message: error?.message || 'The opencode turn failed',
        errorType: error?.type ?? 'unknown',
        durationMs
      })
  }

  // ── Approvals ──────────────────────────────────────────────────────────────

  private ask(s: SessionState, request: Permission_Request, out: Out): void {
    if (this.approvals.has(request.id)) return
    const callID = request.source?.id
    this.approvals.set(request.id, { sessionID: s.id, ...(callID ? { callID } : {}) })
    const tool = callID ? s.tools.get(callID) : undefined
    if (tool) tool.asked = true
    // Policy comes from the request, never the model's tool arguments. Reconcile
    // uses this same path, including when the original call is no longer known.
    const { required, ...metadata } = request.metadata ?? {}
    const save = required === true ? undefined : request.save
    const input =
      tool && Object.keys(tool.input).length > 0
        ? { ...tool.input }
        : Object.keys(metadata).length > 0
          ? { ...metadata }
          : {}
    if (SHELL_TOOL_NAMES.has(request.action) && input.cwd !== undefined) {
      // Match plugin/tool-input-repair.ts. The read-only checker rejects
      // unmodelled directory overrides, so pass only the effective spelling.
      if (input.workdir === undefined) input.workdir = input.cwd
      delete input.cwd
    }
    const suggestion =
      s === this.own && save?.length
        ? this.suggest?.(request.action, request.action === 'skill' ? save : request.resources)
        : undefined
    const approval: PendingApproval = {
      requestId: request.id,
      ...(callID ? { toolUseId: callID } : {}),
      toolName: request.action,
      input,
      ...(request.resources.length > 0 ? { patterns: [...request.resources] } : {}),
      ...(required === true ? { required: true } : {}),
      ...(save?.length ? { always: [...save] } : {}),
      ...(s.owner ? { subagent: { sessionId: s.id, parentToolUseId: s.owner } } : {}),
      ...(suggestion ? { suggestions: [suggestion] } : {})
    }
    out.push({ kind: 'approval', approval, route: { sessionID: s.id } })
  }

  private askForm(s: SessionState, form: Form_Info, out: Out): void {
    if (this.approvals.has(form.id)) return
    const callID = formToolCall(form)
    const tool = form.metadata?.tool
    const messageId =
      tool && typeof tool === 'object' && 'messageID' in tool ? tool.messageID : undefined
    this.approvals.set(form.id, { sessionID: s.id, ...(callID ? { callID } : {}) })
    const { questions, fields } = formQuestions(form)
    out.push({
      kind: 'approval',
      approval: {
        requestId: form.id,
        ...(callID ? { toolUseId: callID } : {}),
        toolName: 'AskUserQuestion',
        input: { questions }
      },
      route: {
        sessionID: s.id,
        form: {
          formID: form.id,
          fields,
          ...(callID &&
          typeof messageId === 'string' &&
          messageId &&
          form.metadata?.kind === 'question' &&
          form.fields.every(
            (f) =>
              (f.type === 'multiselect' || (f.type === 'string' && !f.format && f.options)) &&
              !f.hidden
          )
            ? { questionCall: { callId: callID, messageId } }
            : {})
        }
      }
    })
  }

  private resolve(requestId: string, out: Out): void {
    if (!this.approvals.delete(requestId)) return
    out.push({ kind: 'approval-resolved', requestId })
  }

  /**
   * A compaction ended or failed. The own session gets its separator row (a
   * completed one) and the phase; any session's compaction request is billed
   * once (`usage`, keyed by the compaction's id).
   */
  private endCompaction(
    s: SessionState,
    end: {
      phase: 'ended' | 'failed'
      reason: 'auto' | 'manual'
      summary?: string
      error?: Session_StructuredError
      usage?: CompactionUsage
    },
    eventID: string | null,
    created: number,
    out: Out,
    rowId?: string
  ): void {
    const id =
      rowId ??
      s.compactionId ??
      s.compactionFromRead ??
      (eventID ? messageIdFromEvent(eventID) : `compaction-${created}`)
    const at = rowId ? created : (s.compactionStartedAt ?? created)
    if (!rowId) {
      s.compactionId = undefined
      s.compactionStartedAt = undefined
      s.compactionFromRead = undefined
    }
    const own = s === this.own
    if (own && end.phase === 'ended' && end.summary !== undefined && !s.compactionsSeen.has(id)) {
      s.compactionsSeen.add(id)
      out.push({ kind: 'message', message: compactionChatMessage(id, end.summary, at) })
    }
    const billed = end.usage && !s.compactionsMetered.has(id) ? end.usage : undefined
    if (billed) s.compactionsMetered.add(id)
    const usage = billed && own ? this.uncounted(billed) : billed
    if (usage && own) this.account(usage)
    if (!own && !usage) return
    out.push({
      kind: 'compaction',
      phase: end.phase,
      reason: end.reason,
      ...(end.error ? { error: end.error } : {}),
      ...(usage ? { usage } : {}),
      ...this.ownerField(s)
    })
  }

  /** Own-session usage reported so far (steps, compactions, overhead): the base of the next overhead. */
  private account(usage: { cost: number; tokens: TokenUsage_Info }): void {
    this.accounted = addUsage(this.accounted, usage)
  }

  /**
   * Usage opencode billed to the own session that no step or compaction
   * carries — its title generation and, since 2.3.0, every `generate` on it
   * (`session.usage.recorded {source:'title'|'generate'}` is folded into the
   * session's cumulative, `session.usage.updated`, and nowhere else; a
   * compaction's record is carried by its own `compaction.ended` too and is
   * accounted there, see `uncounted`). Emitted at quiet points (turn end, an
   * update while idle) as the positive part of cumulative − accounted, so a
   * `/btw` asked while a turn runs is counted once, at that turn's end.
   */
  private emitOverhead(out: Out): void {
    if (!this.cumulative) return
    const extra = positivePart(subtractUsage(this.cumulative, this.accounted))
    if (!extra) return
    this.account(extra)
    this.overheadUnclaimed = addUsage(this.overheadUnclaimed, extra)
    out.push({ kind: 'overhead-usage', cost: extra.cost, tokens: extra.tokens })
  }

  /**
   * The part of an own compaction's usage nothing has counted yet. Since 2.3.2
   * opencode writes the summary in the BACKGROUND by default
   * (`compaction.background`; `core/src/session/compaction.ts` `precompute`,
   * started as a turn ends or before a step): its request is billed when it
   * finishes, typically while the session is idle, so the cumulative already
   * holds it and `emitOverhead` has reported it. The compaction that later swaps
   * the summary in (`usePrecomputed` → `addSpent`) carries the same figures on
   * `compaction.ended`/`failed`. A resume's seed counted it the same way (the
   * cold line's remainder).
   *
   * So a compaction counts only what the cumulative cannot already explain —
   * accounted + usage − cumulative, field by field — and never more of it than
   * overhead reported and not yet claimed by an earlier compaction. A
   * foreground summary (billed inside the execution, its update before its end)
   * keeps all of its usage. Without a cumulative yet, nothing was reported.
   */
  private uncounted(usage: CompactionUsage): CompactionUsage | undefined {
    if (!this.cumulative) return usage
    const excess = positivePart(subtractUsage(addUsage(this.accounted, usage), this.cumulative))
    const claimed =
      excess && positivePart(minUsage(minUsage(excess, usage), this.overheadUnclaimed))
    if (!claimed) return usage
    this.overheadUnclaimed = subtractUsage(this.overheadUnclaimed, claimed)
    const rest = positivePart(subtractUsage(usage, claimed))
    return rest && { ...rest, ...(usage.model ? { model: usage.model } : {}) }
  }

  /** Retract every card a session still shows (its execution ended: nothing will answer them). */
  private resolveAll(sessionID: string, out: Out): void {
    for (const [id, entry] of [...this.approvals])
      if (entry.sessionID === sessionID) this.resolve(id, out)
  }

  /** A reject / cancel of a request: remember its call until the call settles. */
  private declineCall(s: SessionState, requestId: string, as: 'denied' | 'form-cancelled'): void {
    const callID = this.approvals.get(requestId)?.callID
    if (callID) s.declined.set(callID, as)
  }

  /** A step's usage, once per step. */
  private meter(
    s: SessionState,
    message: MessageState,
    usage: Usage,
    finish: string | undefined,
    out: Out
  ): void {
    if (message.metered) return
    message.metered = true
    if (s === this.own) this.account(usage)
    out.push({
      kind: 'step-usage',
      usage: this.stepUsage(s, message, usage.cost, usage.tokens, finish)
    })
    const run = s !== this.own && message.owner ? this.runs.get(message.owner) : undefined
    if (!run) return
    run.tokens += tokenTotal(usage.tokens)
    // Steps of an ended run (a re-read of rows behind its notification) change nothing on its
    // card but its usage.
    if (run.notified) {
      if (this.reading) run.refresh = true
      return
    }
    out.push({
      kind: 'task-progress',
      progress: {
        toolUseId: run.toolId,
        toolName: 'subagent',
        parentToolUseId: run.parentToolUseId,
        elapsedTimeSeconds: Math.max(0, Math.floor((this.at - run.startedAt) / 1000)),
        usage: this.runUsage(run),
        ...(run.lastToolName ? { lastToolName: run.lastToolName } : {})
      }
    })
  }

  private stepUsage(
    s: SessionState,
    message: MessageState,
    cost: number,
    tokens: TokenUsage_Info,
    finish: string | undefined
  ): OpencodeStepUsage {
    return {
      messageId: message.id,
      sessionId: s.id,
      ...this.ownerOf(message),
      ...((message.model ?? s.model) ? { model: message.model ?? s.model } : {}),
      ...(message.credentialID !== undefined ? { credentialID: message.credentialID } : {}),
      cost,
      tokens,
      ...(finish ? { finish } : {})
    }
  }

  // ── Seeding and reconnect ──────────────────────────────────────────────────

  /**
   * Mark a session's stored history as already shown (a resumed chat replays
   * it from the cold converter), so nothing in it is emitted again when a
   * reconnect re-reads the same rows. No outputs.
   */
  seed(
    messages: readonly Session_Message_Info[],
    options: {
      sessionTotals?: { cost: number; tokens: TokenUsage_Info }
      /** The stored rows of the children the history loaded (nested ones included). */
      children?: OpencodeChildRows
    } = {}
  ): void {
    this.seeding = true
    try {
      this.ingestRows(this.own, messages, [])
    } finally {
      this.seeding = false
    }
    // Children are not followed, but the calls that ran them are remembered, so a
    // resume's run index continues from the stored runs.
    for (const [childID, calls] of callsByChild([messages, ...(options.children?.values() ?? [])]))
      this.childCalls.set(
        childID,
        calls.map((call) => ({
          toolId: call.toolId,
          ...(call.start !== undefined ? { start: call.start } : {})
        }))
      )
    // The cold status line counted the session's whole cumulative (title
    // generation included, `opencodeHistorySeed`): that is all accounted for.
    // Its remainder beyond the rows is overhead a held background summary's
    // compaction may still claim (`uncounted`).
    if (options.sessionTotals) {
      this.overheadUnclaimed =
        positivePart(subtractUsage(options.sessionTotals, this.accounted)) ?? ZERO_USAGE
      this.accounted = options.sessionTotals
      this.cumulative = options.sessionTotals
    }
    for (const row of messages) if (row.type === 'idle') this.own.idleSeen.add(row.id)
  }

  /**
   * Emit what a feed gap hid, from a fresh read of state, and mark it
   * handled. Call on `connected {reconnected:true}`, before applying any
   * further event.
   */
  reconcile(snapshot: OpencodeReconnectSnapshot): OpencodeMapperOutput[] {
    const out: Out = []
    const applied = this.reconcileSessions(snapshot, out)
    this.settleTakeovers(out, (childID) => applied.has(childID))
    this.refreshNotifications(out)
    return out
  }

  /** A taken-over call whose own end its child's rows did not show was steered: superseded. */
  private settleTakeovers(out: Out, ready: (childID: string) => boolean = () => true): void {
    const waiting = this.takeovers.filter((t) => !ready(t.childID))
    for (const { childID, toolId } of this.takeovers)
      if (ready(childID)) this.notifyTask(childID, toolId, 'completed', out, SUPERSEDED_SUMMARY)
    this.takeovers = waiting
  }

  /** Applies the snapshot's sessions, children the read links included; returns those applied. */
  private reconcileSessions(snapshot: OpencodeReconnectSnapshot, out: Out): Set<string> {
    const applied = new Set<string>()
    for (;;) {
      const s = [this.own, ...this.children.values()].find(
        (candidate) => !applied.has(candidate.id) && snapshot.sessions[candidate.id]
      )
      if (!s) return applied
      applied.add(s.id)
      const read = snapshot.sessions[s.id]
      // Deltas from the gap are gone: an open stream shows nothing more until its end.
      for (const message of s.messages.values())
        for (const item of message.items) if (item.open) item.gapped = true
      const before = new Set(s.idleSeen)
      this.ingestRows(s, read.messages, out)
      this.reconcileRequests(s, read.permissions, read.forms, out)
      if (s === this.own) this.reconcileInbox(s, read.inbox ?? [], read.messages, out)
      this.reconcileRunning(s, read.messages, before, snapshot.active[s.id] !== undefined, out)
    }
  }

  private ingestRows(s: SessionState, rows: readonly Session_Message_Info[], out: Out): void {
    this.reading = true
    // A stored row names no location: never the last live event's.
    const directory = this.eventDirectory
    this.eventDirectory = undefined
    try {
      this.ingestRowsInner(s, rows, out)
    } finally {
      this.reading = false
      this.eventDirectory = directory
    }
  }

  private ingestRowsInner(s: SessionState, rows: readonly Session_Message_Info[], out: Out): void {
    for (const row of rows) {
      switch (row.type) {
        case 'user':
          if (s !== this.own || s.usersSeen.has(row.id)) break
          s.usersSeen.add(row.id)
          {
            const message = userChatMessage(row.id, row, row.time.created)
            if (message) out.push({ kind: 'user-message', inboxID: row.id, message })
          }
          break
        case 'assistant':
          this.ingestAssistant(s, row, out)
          break
        case 'synthetic':
          this.applyReport(row.id, row.text, out)
          if (s === this.own) this.goalNote(row.id, row, row.time.created, out)
          break
        case 'compaction':
          if (row.status === 'running') {
            // Its live end will need this id.
            s.compactionId = row.id
            s.compactionStartedAt = row.time.created
            break
          }
          if (s.compactionId === row.id) {
            s.compactionId = undefined
            s.compactionStartedAt = undefined
          }
          // Its live end (no id on the event) may still come: it is this one.
          s.compactionFromRead = row.id
          this.endCompaction(
            s,
            row.status === 'completed'
              ? {
                  phase: 'ended',
                  reason: row.reason,
                  summary: row.summary,
                  usage: compactionUsage(row.cost, row.tokens, row.model).usage
                }
              : {
                  phase: 'failed',
                  reason: row.reason,
                  error: row.error,
                  usage: compactionUsage(row.cost, row.tokens).usage
                },
            null,
            row.time.created,
            out,
            row.id
          )
          break
        default:
          break
      }
    }
  }

  private ingestAssistant(s: SessionState, row: Session_Message_Assistant, out: Out): void {
    const message = this.messageOf(
      s,
      row.id,
      row.time.created,
      s === this.own ? undefined : this.ownerAt(s, row.time.created)
    )
    message.timestamp = row.time.created
    message.model = row.model
    message.credentialID = row.credentialID
    this.at = row.time.completed ?? row.time.created
    let changed = false
    const seen = { text: 0, reasoning: 0 }
    // Since 2.5, runner/live-text.ts overlays the last text part of an in-flight
    // step with a prefix. Only its live end or a completed read can seal it.
    const liveText =
      row.time.completed === undefined
        ? row.content.findLast((part) => part.type === 'text')
        : undefined
    for (const part of row.content) {
      if (part.type === 'tool') {
        if (!s.tools.has(part.id)) changed = true
        // Its message goes out below, once (not one per new tool).
        const tool = this.toolOf(s, message, part.id, part.name, [])
        tool.startedAt ??= part.time?.ran ?? part.time?.created
        const input = toolInputRecord(part.state.input)
        if (Object.keys(input).length > 0 && JSON.stringify(input) !== JSON.stringify(tool.input)) {
          tool.input = input
          this.setToolBlock(message, tool)
          changed = true
        }
        if (part.state.status === 'streaming') continue
        // The tool_use must be on the wire before anything keyed to it.
        if (changed) {
          out.push(this.messageOutput(message))
          changed = false
        }
        if (part.state.status === 'running')
          // What progress said while we were away (the shell id, the child link).
          this.toolProgress(tool, part.state.metadata, out)
        else {
          this.at = part.time?.completed ?? this.at
          this.settleTool(
            s,
            tool,
            part.state.status === 'completed'
              ? { ok: true, content: part.state.content, metadata: part.state.metadata }
              : {
                  ok: false,
                  error: part.state.error,
                  content: part.state.content,
                  metadata: part.state.metadata
                },
            out
          )
        }
        continue
      }
      const ordinal = seen[part.type]++
      let item = this.itemByOrdinal(message, part.type, ordinal)
      if (!item) {
        item = {
          kind: part.type,
          ordinal,
          text: '',
          ended: false,
          index: null,
          open: false,
          gapped: false,
          ...(part.type === 'reasoning' && part.time ? { startedAt: part.time.created } : {})
        }
        message.items.push(item)
      }
      if (part === liveText && !item.ended) {
        item.gapped = true
        // Keep the best prefix for the step-end seal if text.ended was in
        // the gap. Reserve its position before any tools first seen here.
        if (part.text && item.text !== part.text) {
          item.text = part.text
          if (item.index === null) this.place(message, item)
          else message.blocks[item.index] = this.textBlock(item)
          if (!item.open) changed = true
        }
        continue
      }
      const final =
        part.text !== '' || (part.type === 'reasoning' && part.time?.completed !== undefined)
      if (!final || item.ended) continue
      if (part.type === 'reasoning' && part.time?.completed !== undefined)
        item.durationMs = Math.max(0, part.time.completed - part.time.created)
      if (item.open) {
        this.endItem(message, item, part.text, out)
        continue
      }
      item.text = part.text
      item.ended = true
      item.gapped = false
      if (!part.text) continue
      if (item.index === null) this.place(message, item)
      else message.blocks[item.index] = this.textBlock(item)
      changed = true
    }
    if (changed) out.push(this.messageOutput(message))
    if (
      !message.metered &&
      row.time.completed !== undefined &&
      row.cost !== undefined &&
      row.tokens
    ) {
      this.meter(s, message, { cost: row.cost, tokens: row.tokens }, row.finish, out)
    }
  }

  private reconcileRequests(
    s: SessionState,
    permissions: readonly Permission_Request[],
    forms: readonly Form_Info[],
    out: Out
  ): void {
    const pending = new Set([...permissions.map((p) => p.id), ...forms.map((f) => f.id)])
    for (const [id, entry] of [...this.approvals])
      if (entry.sessionID === s.id && !pending.has(id)) this.resolve(id, out)
    for (const request of permissions) this.ask(s, request, out)
    for (const form of forms) this.askForm(s, form, out)
  }

  private reconcileInbox(
    s: SessionState,
    inbox: readonly Session_Inbox_Info[],
    rows: readonly Session_Message_Info[],
    out: Out
  ): void {
    const listed = new Map(inbox.map((item) => [item.id, item]))
    const delivered = new Set(rows.map((row) => row.id))
    for (const [inboxID] of [...s.inbox]) {
      if (listed.has(inboxID)) continue
      s.inbox.delete(inboxID)
      s.inboxItems.delete(inboxID)
      out.push({
        kind: 'inbox',
        change: delivered.has(inboxID) ? 'delivered' : 'cancelled',
        inboxID
      })
    }
    for (const item of inbox) {
      if (item.type === 'synthetic') this.applyReport(item.id, item.payload.text, out)
      const known = s.inbox.get(item.id)
      if (known === undefined) {
        const entry = {
          type: item.type,
          payload: item.payload,
          delivery: item.delivery
        } as SessionInboxItem
        s.inbox.set(item.id, item.delivery)
        s.inboxItems.set(item.id, entry)
        out.push({
          kind: 'inbox',
          change: 'enqueued',
          inboxID: item.id,
          delivery: item.delivery,
          item: entry
        })
      } else if (known !== item.delivery) {
        s.inbox.set(item.id, item.delivery)
        out.push({
          kind: 'inbox',
          change: 'delivery-changed',
          inboxID: item.id,
          delivery: item.delivery
        })
      }
    }
  }

  /**
   * Turn state after a gap. `active` is read FIRST (`reconnect.ts`):
   * opencode writes the idle row inside the terminal publish, before the
   * execution leaves the active set, so "not active" means its idle row (if
   * the end writes one) is already in `rows`.
   */
  private reconcileRunning(
    s: SessionState,
    rows: readonly Session_Message_Info[],
    idleBefore: ReadonlySet<string>,
    active: boolean,
    out: Out
  ): void {
    const unseen = rows.filter(
      (row): row is Extract<Session_Message_Info, { type: 'idle' }> =>
        row.type === 'idle' && !idleBefore.has(row.id)
    )
    for (const row of unseen) s.idleSeen.add(row.id)
    const lastIdle = unseen.at(-1)
    let last = lastIdle
    if (s !== this.own) {
      // A child's idle rows can end the runs of EARLIER calls (a call that took the child
      // over after it had ended, read back in one go): each such run ends there, as it did
      // live, and never the current call's.
      for (const row of unseen) {
        const owner = this.ownerAt(s, row.time.created)
        if (!owner || owner === s.owner || this.runs.get(owner)?.notified !== false) continue
        this.at = row.time.created
        this.notifyTask(s.id, owner, idleStatus(row.outcome), out, this.childText(s, owner))
      }
      if (last && this.ownerAt(s, last.time.created) !== s.owner) {
        // The current call's run has not ended: the execution that did was an earlier one.
        s.running = false
        s.turnStartedAt = undefined
        last = undefined
      }
    }
    if (last) {
      if (!s.running) {
        // A whole turn ran inside the gap (for a child whose run ended: a later round of it).
        s.running = true
        // From the first idle of the current call's rounds: a real round and a later move-only
        // wake can both sit inside one gap.
        const first =
          s === this.own
            ? last
            : (unseen.find((row) => this.ownerAt(s, row.time.created) === s.owner) ?? last)
        s.turnStartedAt = turnStart(rows, first)
        if (s === this.own) out.push({ kind: 'turn-start' })
        else s.quietWake = true
      }
      // The rows say whether the rounds did work (a move-only wake stores no assistant row)
      // and which idle closes it, as cold history reads them (`lastWorkIdle`).
      if (s !== this.own && s.quietWake && workSince(rows, s.turnStartedAt))
        this.workBegan(s, out, true)
      if (s !== this.own && s.turnStartedAt !== undefined) {
        const since = s.turnStartedAt
        last =
          lastWorkIdle(
            rows.filter((row) => row.time.created >= since),
            false
          ) ?? last
      }
      this.at = last.time.created
      // The stored row keeps the outcome, not the error: take the step's, if one failed.
      const failedStep = rows
        .slice(0, rows.indexOf(last))
        .findLast(
          (row): row is Session_Message_Assistant =>
            row.type === 'assistant' && row.error !== undefined
        )
      // A decline we saw before the gap can only explain the first idle.
      const interruptedReason = unseen.length === 1 ? s.armedStop : undefined
      this.finishTurn(
        s,
        last.outcome,
        last.outcome === 'interrupted' ? (interruptedReason ?? 'unknown') : undefined,
        last.outcome === 'failed' ? failedStep?.error : undefined,
        Math.max(0, last.time.created - (s.turnStartedAt ?? last.time.created)),
        out
      )
    }
    // Active, but the read ends on the idle just handled: the turn ended between the reads.
    const endedSinceActiveRead = lastIdle !== undefined && rows.at(-1) === lastIdle
    if (active && !endedSinceActiveRead) {
      if (!s.running) {
        s.running = true
        s.declined.clear()
        s.armedStop = undefined
        s.turnStartedAt = Date.now()
        if (s === this.own) out.push({ kind: 'turn-start' })
        else {
          // Executing now: the rows after the last idle say whether it has worked yet.
          s.quietWake = true
        }
      }
      // Executing now: the rows after the last idle say whether it has worked yet (a live
      // `started` may have been seen with every work event inside the gap).
      if (
        s !== this.own &&
        s.quietWake &&
        workSince(rows, rows.findLast((row) => row.type === 'idle')?.time.created ?? 0)
      )
        this.workBegan(s, out)
      return
    }
    if (active || !s.running) return
    // Not running, and no idle row: an engine shutdown, or a messageless reject.
    s.endedWithoutIdle = true
    this.finishTurn(
      s,
      'interrupted',
      s.armedStop ?? 'shutdown',
      undefined,
      Math.max(0, Date.now() - (s.turnStartedAt ?? Date.now())),
      out
    )
  }
}
