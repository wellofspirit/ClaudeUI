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
  PermissionMode,
  PermissionSuggestion,
  SessionStatus,
  StatusLineData
} from '../../shared/types'
import type { HarnessLaunch } from '../../shared/harness-types'
import { engineMeta } from '../../shared/engine-meta'
import {
  resolveAntigravityCapabilities,
  type ResolvedCapabilities
} from '../../shared/model-capabilities'
import { BaseSession } from '../providers/BaseSession'
import type { EngineSpawnOptions } from '../providers/ISession'
import { AcpClient } from '../acp/AcpClient'
import {
  AcpConnection,
  AcpConnectionClosedError,
  AcpRpcError,
  type AcpCloseInfo,
  type AcpIncomingRequestContext,
  type AcpSpawnOptions
} from '../acp/AcpConnection'
import {
  ACP_ERROR_CODES,
  type AcpAgentCapabilities,
  type AcpAuthMethod,
  type AcpContentBlock,
  type AcpPermissionOption,
  type AcpPromptResponse,
  type AcpRequestPermissionOutcome,
  type AcpRequestPermissionRequest,
  type AcpSessionConfigOption,
  type AcpSessionStateResponse,
  type AcpStopReason,
  type AcpToolCallUpdate,
  type AcpUsage
} from '../acp/acp-protocol'
import {
  acpSelectValue,
  createAcpMapperState,
  finishAcpTurn,
  mapAcpUpdate,
  toolFileDiffs,
  type AcpMapperOutput
} from '../acp/acp-event-mapper'
import { harnessUnavailableMessage } from '../harness/resolve'
import { persistAllowSuggestions } from '../opencode/permission-compiler'
import { mergedClaudeRulesFor, type MergedClaudeRules } from '../pi/permission-engine'
import { authErrorTranscriptMessage } from '../services/api-error'
import { logger } from '../services/logger'
import { recordSessionEffort } from '../services/session-effort'
import { locateAgy, type AgyLocation } from './agy-locate'
import { noteAgyAuthMethods, noteAgySignedIn, noteAgySignedOut } from './agy-probe'
import { agyEffortLevels, noteAgyCatalogFromSession } from './model-discovery'
import { agyModeHonoursEditAsks } from './agy-ladder-adapter'
import {
  AGY_ACP_ARGS,
  AGY_AUTH_PROVIDER_ID,
  AGY_EFFORT_OPTION,
  AGY_MODEL_OPTION,
  agyModeFor,
  agyModelId,
  agyModelValue,
  permissionModeForAgyMode,
  stricterPermissionMode
} from './agy-session-config'
import { AgyGate, type AgyGateOptions, type AgySessionGate } from './agy-gate'
import type { AgyFactsSnapshot } from './agy-gate-verdict'
import { AGY_GEMINI_DIR_ENV, agyDataDirs, agySpawnEnv } from './agy-data-dirs'
import {
  claimAgyConversation,
  evictAgyAux,
  isAgyDeleteLocked,
  noteAgyConversationChanged,
  reserveAgyConversation,
  settlesWithin,
  type AgyProcessHandle,
  type AgyReservation
} from './agy-activity'
import { agyStatusLine } from './agy-status-line'

const LOG = 'AntigravitySession'

/** `initialize`, `session/new` and `session/resume` (agy: ~1.5 s with its backend boot). */
const HANDSHAKE_TIMEOUT_MS = 60_000
/** `session/set_mode` and `session/set_config_option` answer at once. */
const CONFIG_TIMEOUT_MS = 30_000
/**
 * Tearing down a running turn: how long agy gets to answer its prompt after `session/cancel`
 * before its tree is killed (S6.0 re-check N-4: agy records the turn as cancelled when it can, and
 * the kill stays fast).
 */
export const AGY_TEARDOWN_CANCEL_WAIT_MS = 500

/** Said when the user asked for Auto and agy does not offer its auto mode here (ADR-125). */
export const AGY_AUTO_UNAVAILABLE =
  "Antigravity's auto mode is not available for this account or platform: the session runs in Ask."

/** Said when the session's agy conversation is gone and a new one carries the session on. */
export const AGY_CONVERSATION_GONE =
  'The Antigravity conversation no longer exists; a new one was started.'

/** A turn that ended for a reason the user should hear about (`end_turn` and `cancelled` say nothing). */
const STOP_NOTICES: Partial<Record<AcpStopReason, string>> = {
  max_tokens: 'Antigravity stopped: the model reached its output limit.',
  max_turn_requests: 'Antigravity stopped: the turn reached its limit of model requests.',
  refusal: 'Antigravity stopped: the model refused to continue.'
}

export { AGY_GEMINI_DIR_ENV } from './agy-data-dirs'

/** Said when a start or resume meets a delete of the same agy conversation (M1). */
export const AGY_CONVERSATION_DELETING =
  'This Antigravity conversation is being deleted, so it cannot be opened.'

/** Said when ClaudeUI's history reader would not let go of the conversation (M4). */
export const AGY_CONVERSATION_BUSY =
  "ClaudeUI's Antigravity history reader still holds this conversation; try again."

/** Test seams; production passes none. */
export interface AntigravitySessionDeps {
  /** Where agy is (`locateAgy`). */
  locate?: () => AgyLocation | null
  /** Start agy and connect to its stdio (`AcpConnection.spawn`). */
  connect?: (launch: HarnessLaunch, opts: AcpSpawnOptions) => Promise<AcpConnection>
  /**
   * agy's data folder (absolute), passed as `--gemini-dir`; default `CLAUDEUI_AGY_GEMINI_DIR`, else
   * agy's own `~/.gemini` (no flag). Its `config/hooks.json` carries the gate's entry.
   */
  geminiDir?: string
  /** The approval gate of one agy process (`AgyGate`). */
  createGate?: (opts: AgyGateOptions) => AgySessionGate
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

/** A start that a cancel (or a newer start) made moot: nothing to report. */
class StartSuperseded extends Error {
  constructor() {
    super('Antigravity start superseded')
    this.name = 'StartSuperseded'
  }
}

/** One open approval card: the ACP request it answers. */
interface PendingAgyApproval {
  toolCallId: string
  options: AcpPermissionOption[]
  answer: (outcome: AcpRequestPermissionOutcome) => void
  /** The path facts the card was raised on (R15). */
  facts: AgyFactsSnapshot
  /** What "allow for this session" adds. */
  sessionAllowKey?: string
}

/** Answer an ACP permission request with agy's reject option (cancelled when it offers none). */
function rejectOutcome(options: readonly AcpPermissionOption[]): AcpRequestPermissionOutcome {
  const reject = options.find((option) => option.kind === 'reject_once')
  return reject ? { outcome: 'selected', optionId: reject.optionId } : { outcome: 'cancelled' }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function tokens(value: number | null | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

export class AntigravitySession extends BaseSession {
  readonly engineId = 'antigravity' as const

  private readonly locate: () => AgyLocation | null
  private readonly connect: (launch: HarnessLaunch, opts: AcpSpawnOptions) => Promise<AcpConnection>
  private readonly createGate: (opts: AgyGateOptions) => AgySessionGate
  /** agy's data folder as chosen (undefined: agy's default); resolved at each start. */
  private readonly geminiDirChoice: string | undefined
  /** The gate of the running agy process (one per spawn). */
  private gate: AgySessionGate | null = null
  /** Set when the gate tripped: the session refuses prompts until it is opened again. */
  private unsafe: string | null = null
  /**
   * The mode the user asked for: what the gate decides by (m5), never a mode adopted from agy's
   * reports or a refused `session/set_mode` (those move only what the session reports).
   */
  private requestedMode: string
  /** "Allow for this session" keys: the session's, so they outlive a respawn (handed to each gate). */
  private readonly sessionAllows = new Set<string>()
  /** The user's merged permission rules, read again after a settings change or a saved rule. */
  private cachedRules: MergedClaudeRules | null = null

  private conn: AcpConnection | null = null
  private client: AcpClient | null = null
  /** The handshake on `conn` finished: from here the close path owns teardown. */
  private ready = false
  /** Memoized spawn + handshake; cleared by cancel and by a lost connection, so a run respawns. */
  private startedPromise: Promise<void> | null = null
  /** Bumped by cancel(): a start begun before it is moot. */
  private generation = 0
  /** agy's session id: the resumed one, or the one `session/new` returned. */
  private agySessionId: string | null
  /**
   * That agy session holds a conversation (it was reopened, or took a prompt): losing it on a
   * resume is news to the user. A session that never took a prompt is not kept by agy.
   */
  private agySessionHasContent: boolean
  private agentCapabilities: AcpAgentCapabilities | null = null
  private authMethods: AcpAuthMethod[] = []
  /** The running process's claim on {@link agySessionId} (`agy-activity`). */
  private liveClaim: { conversationId: string; release: () => void } | null = null
  /** The prompts sent on the running process and not answered yet (N-4). */
  private readonly promptsInFlight = new Set<Promise<unknown>>()

  private isProcessing = false
  private disconnected = false
  /** Set by cancel(), cleared by the next run(). */
  private cancelled = false
  /** Fences a replaced session: nothing it is asked afterwards reaches the shared routing id. */
  private disposed = false
  /**
   * The user pressed Stop and the turn has not ended yet (cleared by `endTurn`): no held item
   * joins the stopping turn, and a prompt not sent yet is not sent.
   */
  private stopPending = false
  /** The start failure last reported (see `startFailed`). */
  private reportedStartError: unknown = null

  /**
   * The turn's prompts not answered yet. A prompt is counted from the moment `run()` takes it,
   * before any await: agy answers an earlier prompt as soon as a newer one arrives, and the
   * turn ends only when every prompt it took has been answered (or dropped unsent).
   */
  private outstanding = new Set<number>()
  private promptSeq = 0
  /** How the turn ended: the stop reason of its newest answered prompt (null: an error). */
  private turnStop: AcpStopReason | null = null
  private turnStopSeq = 0
  private turnStartMs = 0
  private accTotalDurationMs = 0

  /** The picker value the session runs: requested, then what agy reports. */
  private model: string
  /** The model agy last reported (null before it has). */
  private reportedModel: string | null = null
  /** What the client asked for (null: agy's own default, never sent). */
  private requestedModel: string | null
  private requestedEffort: string | null
  /** agy's reported `thought_level`, and the last one clients were told. */
  private effort: string | null = null
  private announcedEffort: string | null
  /** agy has named its model or level since the start: `effort` is its word, not our default. */
  private effortReported = false
  /** The level last recorded for a reopen; undefined before the first. */
  private recordedEffort: string | null | undefined = undefined
  private readonly recordEffortFn: (routingId: string, effort: string | null) => void
  /** ClaudeUI's permission mode: requested, then what agy reports once applied. */
  private permissionMode: string
  /** The modes agy offers this session (`modes.availableModes`), and the one it reports. */
  private availableModes: string[] = []
  private agyModeId: string | null = null
  /** The agy mode a `session/set_mode` in flight asks for (R4); null when none is. */
  private pendingAgyMode: string | null = null
  /** Our own mode/config selection has been applied: reports from here are agy's word. */
  private modeSettled = false
  private configSettled = false

  private mapper = createAcpMapperState()
  private pendingApprovals = new Map<string, PendingAgyApproval>()
  /** The last slash-command list sent (agy repeats it at every turn start). */
  private commandsKey = ''

  private sumInputTokens = 0
  private sumOutputTokens = 0
  private sumCacheReadTokens = 0
  private sumCacheWriteTokens = 0
  private sumThoughtTokens = 0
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
    this.locate = deps.locate ?? locateAgy
    this.connect = deps.connect ?? ((launch, spawnOpts) => AcpConnection.spawn(launch, spawnOpts))
    this.createGate = deps.createGate ?? ((gateOpts) => new AgyGate(gateOpts))
    this.recordEffortFn =
      deps.recordEffort ??
      ((routingId, effort) => recordSessionEffort(routingId, 'antigravity', effort))
    this.geminiDirChoice = deps.geminiDir ?? process.env[AGY_GEMINI_DIR_ENV]
    this.requestedModel = opts.model || null
    this.model = opts.model || engineMeta('antigravity').defaultModelValue()
    this.requestedEffort = opts.effort || null
    this.announcedEffort = opts.effort || null
    this.permissionMode = opts.permissionMode || 'default'
    this.requestedMode = this.permissionMode
    this.agySessionId = opts.resumeSessionId || null
    this.agySessionHasContent = !!opts.resumeSessionId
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
    const levels = agyEffortLevels(agyModelId(this.reportedModel ?? this.model))
    const caps = resolveAntigravityCapabilities(levels ?? undefined)
    return this.availableModes.includes('auto') && this.gate?.active === true
      ? { ...caps, autonomyModes: [...caps.autonomyModes, 'full'] }
      : caps
  }

  get willQueue(): boolean {
    return this.isProcessing
  }

  get status(): SessionStatus {
    return {
      state: this.disconnected ? 'disconnected' : this.isProcessing ? 'running' : 'idle',
      sessionId: this.agySessionId,
      model: engineMeta('antigravity').decodeModelValue(this.model),
      cwd: this.cwd,
      // agy reports no prices; a subscription's usage is not billed per token.
      totalCostUsd: null,
      account: null,
      ...this.baseStatusFields()
    }
  }

  getSessionId(): string | null {
    return this.agySessionId
  }

  getAutonomyMode(): string {
    return this.permissionMode
  }

  isEngineLive(): boolean {
    return !!this.client && this.ready && !this.cancelled
  }

  /** What agy said about itself at `initialize` (the sign-in slice reads them). */
  get agentInfo(): { capabilities: AcpAgentCapabilities | null; authMethods: AcpAuthMethod[] } {
    return { capabilities: this.agentCapabilities, authMethods: this.authMethods }
  }

  // ---------------------------------------------------------------------------
  // Spawn and handshake
  // ---------------------------------------------------------------------------

  private ensureStarted(): Promise<void> {
    if (!this.startedPromise) {
      const started: Promise<void> = this.doStart().catch((err: unknown) => {
        if (this.startedPromise === started) this.startedPromise = null
        throw err
      })
      this.startedPromise = started
    }
    return this.startedPromise
  }

  /**
   * A start of the session's agy. A session with an agy conversation reserves it first: refused
   * while a delete holds it (M1: never resumed, never replaced by a new one), and a delete that
   * locks while this start is under way waits for its process to land and then ends it
   * (`agy-activity.ts`, Part C review minor 5).
   */
  private async doStart(): Promise<void> {
    let reservation: AgyReservation | null = null
    if (this.agySessionId) {
      const reserved = reserveAgyConversation(this.agySessionId)
      if ('refused' in reserved) throw new Error(AGY_CONVERSATION_DELETING)
      reservation = reserved
    }
    try {
      await this.startProcess(reservation)
    } finally {
      // Every way out before the process held the conversation drops the reservation.
      reservation?.cancel()
    }
  }

  private async startProcess(reservation: AgyReservation | null): Promise<void> {
    const generation = this.generation
    const location = this.locate()
    if (!location) throw new Error(harnessUnavailableMessage('antigravity'))

    // The permission gate first (ADR-126): without it agy does not run.
    const gate = await this.startGate(generation)
    let conn: AcpConnection
    try {
      conn = await this.connect(location.launch, {
        args: [...AGY_ACP_ARGS, ...gate.launch.args],
        cwd: this.cwd,
        // agy's own ANTIGRAVITY_* variables could move its data folder off the gate's (m4).
        env: agySpawnEnv(gate.launch.env),
        // Its own process group: a trip kills everything agy started (`AcpConnection.killTree`).
        detached: true
      })
    } catch (err) {
      this.dropGate(gate.gate)
      throw new Error(`Antigravity could not start: ${errorMessage(err)}`, { cause: err })
    }
    if (generation !== this.generation || this.disposed || this.gate !== gate.gate) {
      this.dropGate(gate.gate)
      void conn.dispose()
      throw new StartSuperseded()
    }
    const client = new AcpClient(conn)
    this.conn = conn
    this.client = client
    this.ready = false
    this.wire(conn, client)
    const handle: AgyProcessHandle = {
      kind: 'live',
      // A real exit, never `conn.closed` (M1).
      exited: conn.exited,
      killTree: () => void conn.killTree(),
      // A delete's quiesce: EOF first, the tree SIGKILLed after the grace (m-1).
      end: () => void conn.dispose()
    }

    // Still this session's start, on a live connection? (A close during the handshake is
    // reported here, by the start, not by the close path.)
    const current = async (): Promise<void> => {
      if (generation !== this.generation || this.conn !== conn) throw new StartSuperseded()
      if (conn.isClosed) throw new AcpConnectionClosedError(await conn.closed)
    }
    try {
      // M1: this process holds the conversation before `session/resume` touches it. M4: an
      // auxiliary process reading it is ended meanwhile (no wait for it to go idle).
      const evicting =
        reservation && this.agySessionId
          ? this.landClaim(reservation, handle, this.agySessionId)
          : null
      const init = await client.initialize({ timeoutMs: HANDSHAKE_TIMEOUT_MS })
      await current()
      this.agentCapabilities = init.agentCapabilities ?? null
      this.authMethods = Array.isArray(init.authMethods) ? init.authMethods : []
      noteAgyAuthMethods(this.authMethods)

      // A session with an agy id resumes it (a reopened session, or this one after its process
      // went away); the transcript a reopen shows comes from the cold load, not a replay.
      let state: AcpSessionStateResponse | undefined
      if (this.agySessionId) {
        if (evicting && !(await evicting)) throw new Error(AGY_CONVERSATION_BUSY)
        await current()
        state = await this.resumeOrReplace(client, this.agySessionId)
      }
      await current()
      if (!state) {
        const created = await client.newSession(
          { cwd: this.cwd, mcpServers: [] },
          { timeoutMs: HANDSHAKE_TIMEOUT_MS }
        )
        if (typeof created?.sessionId !== 'string' || created.sessionId === '') {
          throw new Error('Antigravity created a session without an id')
        }
        this.agySessionId = created.sessionId
        this.agySessionHasContent = false
        // A new conversation: nothing else can hold it, so nothing to evict.
        void this.claimConversation(handle, created.sessionId)
        state = created
      }
      // agy answered new/resume: it is signed in (ADR-070 §2), and the answer carries the
      // account's model catalog and plan (S6 Part E; signed in first, so a resolution's
      // re-check is satisfied by this very answer).
      noteAgySignedIn()
      noteAgyCatalogFromSession(state, location.version)
      await current()
      const modes = state?.modes
      this.availableModes = Array.isArray(modes?.availableModes)
        ? modes.availableModes.map((mode) => mode?.id).filter((id) => typeof id === 'string')
        : []
      if (typeof modes?.currentModeId === 'string') this.agyModeId = modes.currentModeId
      this.modeSettled = false
      this.configSettled = false
      this.adoptConfig(state?.configOptions)

      await this.applyMode(client)
      await current()
      await this.applyModelAndEffort(client)
      await current()
    } catch (err) {
      if (this.conn === conn) {
        this.conn = null
        this.client = null
      }
      this.dropGate(gate.gate)
      void conn.dispose()
      throw err
    }
    this.ready = true
    this.disconnected = false
    // Live traffic from here (H2): a resume replays nothing.
    gate.gate.arm()
    this.sendStatus()
    this.sendStatusLine()
  }

  /**
   * Start the gate of the process about to be spawned: the hook script, its runtime, the entry in
   * agy's `hooks.json`, the loopback listener (`AgyGate.start`). Any failure stops the start with
   * the reason (a `hooks.json` ClaudeUI cannot parse is named).
   */
  private async startGate(
    generation: number
  ): Promise<{ gate: AgySessionGate; launch: { args: string[]; env: Record<string, string> } }> {
    let gate: AgySessionGate | null = null
    try {
      const folder = agyDataDirs(this.geminiDirChoice)
      const created: AgySessionGate = this.createGate({
        cwd: this.cwd,
        geminiDir: folder.geminiDir,
        passGeminiDir: folder.passGeminiDir,
        live: () => ({
          // The stricter of the mode asked for and the mode shown (R1): the picker never claims more
          // than the gate enforces. Auto is agy's to judge only when both are auto AND agy runs it.
          mode: stricterPermissionMode(this.requestedMode, this.permissionMode),
          agyAuto: this.agyModeId === 'auto',
          agyMode: this.agyModeForGate(),
          rootConversationId: this.agySessionId,
          // agy gets no MCP servers from ClaudeUI yet: no name resolves, so MCP allow rules ask.
          mcpServers: []
        }),
        onTrip: (reason) => this.trip(created, reason),
        cardsOpen: () => this.pendingApprovals.size > 0,
        rules: () => this.currentRules(),
        sessionAllows: this.sessionAllows
      })
      gate = created
      this.dropGate(this.gate)
      this.gate = created
      const launch = await created.start()
      if (generation !== this.generation || this.disposed || this.gate !== created) {
        throw new StartSuperseded()
      }
      return { gate: created, launch }
    } catch (err) {
      if (gate) this.dropGate(gate)
      if (err instanceof StartSuperseded) throw err
      throw new Error(
        `Antigravity could not start because ClaudeUI's permission gate is unavailable: ${errorMessage(err)}`,
        { cause: err }
      )
    }
  }

  /**
   * Register this session's process as holding `conversationId` (refused only by a delete lock:
   * the start fails, M1), then end any auxiliary process holding it (M4). Resolves false when one
   * did not exit within its bound.
   */
  private claimConversation(handle: AgyProcessHandle, conversationId: string): Promise<boolean> {
    const claim = claimAgyConversation(conversationId, handle)
    if ('refused' in claim) throw new Error(AGY_CONVERSATION_DELETING)
    this.liveClaim = { conversationId, release: claim.release }
    return evictAgyAux(conversationId)
  }

  /**
   * The reserved conversation's process is up: it holds the conversation from here (M1). A delete
   * that locked during the start waited for this and now ends the process, so the start stops
   * before touching the conversation. Then any auxiliary holder is ended (M4).
   */
  private landClaim(
    reservation: AgyReservation,
    handle: AgyProcessHandle,
    conversationId: string
  ): Promise<boolean> {
    const release = reservation.land(handle)
    this.liveClaim = { conversationId, release }
    if (isAgyDeleteLocked(conversationId)) throw new Error(AGY_CONVERSATION_DELETING)
    return evictAgyAux(conversationId)
  }

  /** A turn on this session's conversation is over: what agy lists may have changed. */
  private noteConversationChanged(): void {
    if (this.agySessionId) noteAgyConversationChanged(this.agySessionId)
  }

  private currentRules(): MergedClaudeRules {
    if (!this.cachedRules) this.cachedRules = mergedClaudeRulesFor(this.cwd)
    return this.cachedRules
  }

  /** Stop a gate; the session's own when it is the one. */
  private dropGate(gate: AgySessionGate | null): void {
    if (!gate) return
    if (this.gate === gate) this.gate = null
    gate.dispose()
  }

  /**
   * The gate saw a bypass, or cannot hold any more (H1–H5): kill agy's process tree at once, end
   * the turn, and refuse prompts until the session is opened again.
   */
  private trip(gate: AgySessionGate, reason: string): void {
    if (this.gate !== gate || this.disposed) return
    logger.error(LOG, `permission gate tripped: ${reason}`)
    this.unsafe = reason
    this.generation++
    const conn = this.conn
    this.conn = null
    this.client = null
    this.ready = false
    this.startedPromise = null
    this.dispatchOutputs(finishAcpTurn(this.mapper))
    this.withdrawAllApprovals()
    this.dropGate(gate)
    // No grace: agy, its process group and every descendant go now (not only a session/cancel).
    if (conn) void conn.killTree()
    if (this.isProcessing) this.noteConversationChanged()
    this.isProcessing = false
    this.outstanding.clear()
    this.stopPending = false
    this.turnStartMs = 0
    this.endUserStop()
    this.send('session:error', agyTripMessage(reason))
    this.markDisconnected()
  }

  /**
   * Resume agy's session, or say it is gone and return nothing (the caller starts a new one):
   * agy no longer has it (`-32002`), or it never took a prompt (agy keeps no empty session).
   * No retry: the stale id is dropped.
   */
  private async resumeOrReplace(
    client: AcpClient,
    sessionId: string
  ): Promise<AcpSessionStateResponse | undefined> {
    try {
      return await client.resumeSession(
        { sessionId, cwd: this.cwd, mcpServers: [] },
        { timeoutMs: HANDSHAKE_TIMEOUT_MS }
      )
    } catch (err) {
      const gone = err instanceof AcpRpcError && err.code === ACP_ERROR_CODES.resourceNotFound
      const wasEmpty =
        !this.agySessionHasContent &&
        err instanceof AcpRpcError &&
        err.code !== ACP_ERROR_CODES.authRequired
      if (!gone && !wasEmpty) throw err
      logger.info(LOG, `session/resume ${sessionId} failed (${errorMessage(err)}): starting anew`)
      if (this.agySessionHasContent) this.send('session:warning', AGY_CONVERSATION_GONE)
      // agy does not have it: this process holds nothing of it.
      if (this.liveClaim?.conversationId === sessionId) {
        this.liveClaim.release()
        this.liveClaim = null
      }
      this.agySessionId = null
      this.agySessionHasContent = false
      return undefined
    }
  }

  /** Route one connection's traffic; a superseded connection's is dropped. */
  private wire(conn: AcpConnection, client: AcpClient): void {
    client.onSessionUpdate((sessionId, update) => {
      if (this.conn !== conn || this.disposed) return
      if (sessionId !== this.agySessionId) {
        logger.debug(LOG, `session/update for another session dropped (${update.sessionUpdate})`)
        return
      }
      if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
        const { toolCallId, status, rawOutput } = update as Record<string, unknown>
        this.gate?.toolEvent({ toolCallId, status, rawOutput })
        // The tripwire stopped agy on this very update.
        if (this.conn !== conn) return
      }
      this.dispatchOutputs(mapAcpUpdate(update, this.mapper))
    })
    client.onPermissionRequest((request, ctx) => this.askPermission(conn, request, ctx))
    conn.onClose((info) => this.connectionClosed(conn, info))
  }

  /**
   * A start failed: say why (a sign-in before the status leaves `running`), then disconnected.
   * Once per failure: a steer awaiting the same start gets the same error.
   */
  private startFailed(err: unknown): void {
    if (err instanceof StartSuperseded || this.disposed || err === this.reportedStartError) return
    this.reportedStartError = err
    this.dropGate(this.gate)
    const message = errorMessage(err)
    if (err instanceof AcpRpcError && err.code === ACP_ERROR_CODES.authRequired) {
      this.reportAuthRequired(message)
    } else if (err instanceof AcpConnectionClosedError) {
      this.send('session:error', `Antigravity stopped while starting: ${message}`)
    } else {
      this.send('session:error', message)
    }
    this.isProcessing = false
    this.outstanding.clear()
    this.stopPending = false
    this.turnStartMs = 0
    this.endUserStop()
    this.markDisconnected()
  }

  /** The process went away. During the handshake the start's own error path reports it. */
  private connectionClosed(conn: AcpConnection, info: AcpCloseInfo): void {
    if (this.conn !== conn || !this.ready) return
    this.conn = null
    this.client = null
    this.ready = false
    this.startedPromise = null
    this.dispatchOutputs(finishAcpTurn(this.mapper))
    this.withdrawAllApprovals()
    this.dropGate(this.gate)
    if (this.isProcessing) this.noteConversationChanged()
    this.isProcessing = false
    this.outstanding.clear()
    this.stopPending = false
    this.turnStartMs = 0
    this.endUserStop()
    if (!info.disposed) {
      this.send(
        'session:error',
        `Antigravity stopped: ${new AcpConnectionClosedError(info).message}`
      )
    }
    this.markDisconnected()
  }

  /** ADR-045: no engine behind the session; nothing queued can be served (ADR-053). */
  private markDisconnected(): void {
    this.disconnected = true
    this.recallQueuedOnEngineLoss()
    this.sendStatus()
  }

  // ---------------------------------------------------------------------------
  // Mode, model and effort
  // ---------------------------------------------------------------------------

  /**
   * Put agy in the session's mode. Auto runs only when agy offers it, else Ask (ADR-125). A
   * refused switch leaves agy where it was, and the session reports that mode.
   */
  private async applyMode(client: AcpClient): Promise<void> {
    const sessionId = this.agySessionId
    if (!sessionId) return
    const target = agyModeFor(this.requestedMode, this.availableModes)
    if (target.degraded) {
      logger.info(LOG, 'agy offers no auto mode here: the session runs in default (Ask)')
      this.send('session:warning', AGY_AUTO_UNAVAILABLE)
    }
    this.pendingAgyMode = target.modeId
    try {
      await client.setMode({ sessionId, modeId: target.modeId }, { timeoutMs: CONFIG_TIMEOUT_MS })
      this.agyModeId = target.modeId
      this.permissionMode = target.permissionMode
    } catch (err) {
      if (err instanceof AcpConnectionClosedError) throw err
      logger.warn(LOG, `session/set_mode ${target.modeId} failed: ${errorMessage(err)}`)
      this.send(
        'session:warning',
        `Antigravity did not switch to its ${target.modeId} mode: ${errorMessage(err)}`
      )
      this.permissionMode = (this.agyModeId && this.reportedMode(this.agyModeId)) || 'default'
    } finally {
      if (this.pendingAgyMode === target.modeId) this.pendingAgyMode = null
    }
    this.modeSettled = true
    this.send('session:permission-mode', this.permissionMode)
  }

  /**
   * Send the selected model, then the selected effort (the level follows the model, P-M4).
   * Re-sent after every new/resume: agy can echo a model it then does not run, starts every
   * session on the account's default and keeps no selection (protocol findings, "Model switch not
   * honoured"; P-M3). What agy already reports is not sent: the default pick sends nothing, which
   * keeps it off agy's buggy switch path. After a model switch the level goes again. Nothing
   * selected, nothing sent: agy keeps its own default.
   */
  private async applyModelAndEffort(client: AcpClient): Promise<void> {
    const modelId = this.requestedModel ? agyModelId(this.requestedModel) : null
    const reported = this.reportedModel ? agyModelId(this.reportedModel) : null
    const switched =
      modelId !== null && modelId !== reported
        ? await this.setConfigOption(client, AGY_MODEL_OPTION, modelId)
        : false
    if (this.requestedEffort && (switched || this.requestedEffort !== this.effort)) {
      await this.sendEffort(client, this.requestedEffort)
    }
    this.configSettled = true
    this.announceEffort()
    this.recordEffort()
  }

  /**
   * Send a thinking level, unless the catalog says the model agy runs does not take it (agy would
   * answer -32602, cap 126; an orchestrator takes none): false then, as for a refusal. A model the
   * catalog does not know is sent as asked, and agy decides.
   */
  private async sendEffort(client: AcpClient, level: string): Promise<boolean> {
    const modelId = agyModelId(this.reportedModel ?? this.model)
    const levels: readonly string[] | null = agyEffortLevels(modelId)
    if (levels && !levels.includes(level)) {
      logger.info(LOG, `${modelId} takes no thinking level "${level}": not sent`)
      return false
    }
    return this.setConfigOption(client, AGY_EFFORT_OPTION, level)
  }

  /** Set one option; false when agy refused it (said as an error). */
  private async setConfigOption(
    client: AcpClient,
    configId: string,
    value: string
  ): Promise<boolean> {
    const sessionId = this.agySessionId
    if (!sessionId) return false
    try {
      const response = await client.setConfigOption(
        { sessionId, configId, value },
        { timeoutMs: CONFIG_TIMEOUT_MS }
      )
      this.adoptConfig(response?.configOptions)
      return true
    } catch (err) {
      if (err instanceof AcpConnectionClosedError) throw err
      this.send(
        'session:error',
        `Antigravity did not take ${configId} "${value}": ${errorMessage(err)}`
      )
      return false
    }
  }

  /** agy's reported options become the session's state; a disagreement with the selection is logged. */
  private adoptConfig(options: AcpSessionConfigOption[] | null | undefined): void {
    if (!Array.isArray(options)) return
    const modelId = acpSelectValue(options, AGY_MODEL_OPTION)
    let changed = false
    if (modelId) {
      const value = agyModelValue(modelId)
      this.reportedModel = value
      if (value !== this.model) {
        this.model = value
        changed = true
      }
      if (
        this.configSettled &&
        this.requestedModel &&
        agyModelId(this.requestedModel) !== modelId
      ) {
        logger.warn(
          LOG,
          `agy reports model ${modelId}, but ${agyModelId(this.requestedModel)} was selected`
        )
      }
    }
    const effort = acpSelectValue(options, AGY_EFFORT_OPTION)
    if (modelId || effort) this.effortReported = true
    // A report that names the model but no level: that model takes none (P-M4, orchestrators).
    if (modelId && !effort) this.effort = null
    if (effort) {
      this.effort = effort
      if (this.configSettled && this.requestedEffort && this.requestedEffort !== effort) {
        logger.warn(
          LOG,
          `agy reports thought_level ${effort}, but ${this.requestedEffort} was selected`
        )
      }
      if (this.configSettled) this.announceEffort()
    }
    const mode = acpSelectValue(options, 'mode')
    if (mode) this.adoptMode(mode)
    if (changed && this.ready) this.sendStatus()
    this.recordEffort()
  }

  /**
   * Record the level agy runs for a reopen, once our selection is applied (before that agy reports
   * its own default, P-M3) and agy has said: agy cannot tell a later load (P-H3). Best-effort.
   */
  private recordEffort(): void {
    if (!this.configSettled || !this.effortReported || this.effort === this.recordedEffort) return
    this.recordedEffort = this.effort
    try {
      this.recordEffortFn(this.routingId, this.effort)
    } catch (err) {
      logger.warn(LOG, `could not record the thinking level for a reopen: ${errorMessage(err)}`)
    }
  }

  /** Tell clients the effort agy runs, when it is not what they hold. */
  private announceEffort(): void {
    if (!this.effort || this.effort === this.announcedEffort) return
    this.announcedEffort = this.effort
    this.send('session:config-changed', { effort: this.effort })
  }

  /** agy changed its mode (or confirmed ours): the session reports it. */
  private adoptMode(modeId: string): void {
    this.agyModeId = modeId
    if (!this.modeSettled) return
    const mode = this.reportedMode(modeId)
    if (!mode || mode === this.permissionMode) return
    this.permissionMode = mode
    this.send('session:permission-mode', mode)
  }

  /**
   * agy's mode as H4 reads it: while a switch is in flight agy may already run the target mode
   * (its echo travels on stdio, a hook on HTTP: no order between them), so the one of the two that
   * honours fewer asks (R4). An ask the window cannot raise is refused, never left to trip.
   */
  private agyModeForGate(): string | null {
    const pending = this.pendingAgyMode
    return pending !== null && !agyModeHonoursEditAsks(pending) ? pending : this.agyModeId
  }

  /**
   * The mode the session reports for agy's: the requested one when agy runs the mode the session
   * put it in (`acceptEdits` runs as agy's `default`; a degraded auto reports Ask), else agy's own
   * reading. agy's `accept-edits`, which the session never selects, is not adopted (null): it
   * would read as a loosening. The gate decides by the requested mode either way (m5).
   */
  private reportedMode(modeId: string): PermissionMode | null {
    const expected = agyModeFor(this.requestedMode, this.availableModes)
    if (expected.modeId === modeId) return expected.permissionMode
    return permissionModeForAgyMode(modeId)
  }

  protected readonly liveConfig = {
    model: (value: string) => this.setModel(value),
    permissionMode: (value: string) => this.setPermissionMode(value),
    effort: (value: string) => this.setEffort(value),
    thinkingMode: null,
    reasoningVariant: null
  }

  private async setModel(value: string): Promise<void> {
    const previous = { requested: this.requestedModel, model: this.model }
    this.requestedModel = value
    this.model = value
    await this.whenLive(async (client) => {
      if (await this.setConfigOption(client, AGY_MODEL_OPTION, agyModelId(value))) {
        // agy may reset the thinking level with the model: the selected one goes again, if the
        // new model takes it.
        if (this.requestedEffort) await this.sendEffort(client, this.requestedEffort)
      } else if (this.requestedModel === value) {
        // Refused, and still the latest request: the session reports what agy still runs, not
        // the value it did not take. (A newer change in flight decides for itself.)
        this.model = this.reportedModel ?? previous.model
        this.requestedModel = this.reportedModel ?? previous.requested
        this.correctAnnouncement({ model: this.model })
      }
      this.sendStatus()
    })
  }

  private async setEffort(value: string): Promise<void> {
    const previous = this.requestedEffort
    this.requestedEffort = value
    this.announcedEffort = value
    await this.whenLive(async (client) => {
      // Not sent (the model takes no such level) is answered as agy's refusal would be.
      if (await this.sendEffort(client, value)) return
      // A newer change in flight decides for itself.
      if (this.requestedEffort !== value) return
      this.requestedEffort = this.effort ?? previous
      if (this.effort) {
        this.announcedEffort = this.effort
        this.correctAnnouncement({ effort: this.effort })
      }
    })
  }

  /**
   * Put back a value a client announced but agy refused. The live-config handler announces the
   * requested value once `applyConfig` returns (`handlers-core.ts`), so the correction goes out
   * after it, on the next macrotask.
   */
  private correctAnnouncement(patch: { model?: string; effort?: string }): void {
    setTimeout(() => {
      if (!this.disposed) this.send('session:config-changed', patch)
    }, 0)
  }

  private async setPermissionMode(mode: string): Promise<void> {
    this.permissionMode = mode
    this.requestedMode = mode
    // Before agy runs, the mode is recorded and applied (or degraded) when it starts.
    if (!this.ready) this.send('session:permission-mode', mode)
    await this.whenLive(async (client) => {
      await this.applyMode(client)
      this.sendStatus()
    })
  }

  /**
   * Apply a live change to agy now, or once a start in flight has finished (its handshake may
   * already have sent the old value). With no agy at all, the next start applies it.
   */
  private async whenLive(apply: (client: AcpClient) => Promise<void>): Promise<void> {
    if (!this.ready && this.startedPromise) await this.startedPromise.catch(() => {})
    const client = this.client
    if (!this.ready || !client) return
    // A lost connection is the close path's to report.
    await apply(client).catch(() => {})
  }

  // ---------------------------------------------------------------------------
  // Turns
  // ---------------------------------------------------------------------------

  async run(prompt: string | null, attachments?: AttachmentUpload[]): Promise<void> {
    if (this.disposed) return
    if (this.unsafe !== null) {
      this.send('session:error', agyTripMessage(this.unsafe))
      return
    }
    this.clearInactivityTimer()
    this.cancelled = false

    // Warm-up only: spawn and handshake ahead of the first prompt; a failure surfaces then.
    if (prompt === null) {
      this.ensureStarted().catch((err: unknown) => {
        if (!(err instanceof StartSuperseded)) {
          logger.warn(LOG, `eager start failed: ${errorMessage(err)}`)
        }
      })
      this.resetInactivityTimer()
      return
    }

    const generation = this.generation
    const wasBusy = this.isProcessing
    if (!wasBusy) {
      // Running from the first moment: a send during the spawn queues behind this turn, and a
      // session whose agy went away reads running while it starts again.
      this.isProcessing = true
      this.disconnected = false
      this.turnStartMs = Date.now()
      this.turnStop = null
      this.turnStopSeq = 0
      this.stopPending = false
      this.endUserStop()
    }
    // Counted now, before any await: an earlier prompt answered meanwhile (agy answers it as
    // soon as this one arrives) must not end the turn this prompt continues.
    const seq = ++this.promptSeq
    this.outstanding.add(seq)
    this.messageHistory.push({
      id: uuid(),
      role: 'user',
      content: this.userMessageContent(prompt, attachments),
      timestamp: Date.now()
    })

    // The caller emits the user's message once this call returns its promise: say nothing before.
    await Promise.resolve()
    if (generation !== this.generation || this.disposed) return
    if (!wasBusy) this.sendStatus()

    try {
      await this.ensureStarted()
    } catch (err) {
      if (generation === this.generation) this.startFailed(err)
      return
    }
    const conn = this.conn
    const client = this.client
    const sessionId = this.agySessionId
    // Torn down meanwhile: whoever did it ended the turn.
    if (generation !== this.generation || this.disposed || !conn || !client || !sessionId) return
    // Closing under us: the close path ends the turn and recalls the queue; nothing is consumed.
    if (conn.isClosed) return
    if (this.stopPending) {
      // Stopped before it went out: not sent, and a queued item stays queued.
      this.promptDone(seq, 'cancelled')
      return
    }
    // agy runs no hook at all once its hooks.json stops loading: checked before every prompt.
    const gate = this.gate
    if (!gate) {
      this.send(
        'session:error',
        "Antigravity's permission gate is not running: the prompt was not sent."
      )
      this.promptDone(seq, null)
      return
    }
    const problem = gate.verify()
    if (problem !== undefined) {
      this.trip(gate, problem)
      return
    }

    const request = client.prompt({ sessionId, prompt: this.promptBlocks(prompt, attachments) })
    this.promptsInFlight.add(request)
    const answered = (): void => {
      this.promptsInFlight.delete(request)
    }
    request.then(answered, answered)
    this.agySessionHasContent = true
    // Sent: a queued item is consumed now (ADR-053; agy cannot take a prompt back).
    this.onPromptDelivered(prompt)
    request.then(
      (response) => this.promptSettled(conn, seq, response),
      (err: unknown) => this.promptFailed(conn, seq, err)
    )
  }

  /** Text, then the images agy takes; any other attachment is named, not sent. */
  private promptBlocks(prompt: string, attachments?: AttachmentUpload[]): AcpContentBlock[] {
    const blocks: AcpContentBlock[] = []
    if (prompt) blocks.push({ type: 'text', text: prompt })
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

  private promptSettled(conn: AcpConnection, seq: number, response: AcpPromptResponse): void {
    if (this.conn !== conn || this.disposed || !this.outstanding.has(seq)) return
    this.addUsage(response?.usage)
    this.promptDone(seq, response?.stopReason ?? 'end_turn')
  }

  private promptFailed(conn: AcpConnection, seq: number, err: unknown): void {
    if (this.conn !== conn || this.disposed || !this.outstanding.has(seq)) return
    // A lost process is the close path's to report.
    if (err instanceof AcpConnectionClosedError) return
    const message = errorMessage(err)
    if (err instanceof AcpRpcError && err.code === ACP_ERROR_CODES.authRequired) {
      // Before the status leaves `running` (the turn is still running here).
      this.reportAuthRequired(message)
    } else if (seq < Math.max(...this.outstanding)) {
      // A newer prompt carries the turn on: this one's failure is not the turn's.
      logger.warn(LOG, `prompt #${seq} failed while a newer one carries the turn on: ${message}`)
    } else if (!this.suppressedAfterUserStop(LOG, message)) {
      this.send('session:error', message)
    }
    this.promptDone(seq, null)
  }

  /**
   * One of the turn's prompts is answered (or dropped unsent). The turn ends with the last of
   * them; until then an answer only adds its usage. The newest answered prompt says how it ended.
   */
  private promptDone(seq: number, stopReason: AcpStopReason | null): void {
    this.outstanding.delete(seq)
    if (seq >= this.turnStopSeq) {
      this.turnStopSeq = seq
      this.turnStop = stopReason
    }
    if (this.outstanding.size > 0 || !this.isProcessing) {
      logger.debug(LOG, `prompt #${seq} answered (${stopReason}); the turn goes on`)
      this.sendStatusLine()
      return
    }
    this.endTurn(this.turnStop)
  }

  /** The turn is over (all its prompts answered): seal, withdraw cards, report, forward the queue. */
  private endTurn(stopReason: AcpStopReason | null): void {
    this.dispatchOutputs(finishAcpTurn(this.mapper))
    this.withdrawAllApprovals()
    this.isProcessing = false
    this.outstanding.clear()
    this.stopPending = false
    this.gate?.setStopping(false)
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
      sessionId: this.agySessionId
    })
    this.sendStatus()
    this.resetInactivityTimer()
    this.endUserStop()
    this.noteConversationChanged()
    // ADR-053: a turn's end is a boundary; what is still held starts the next turn.
    void this.flushQueuedItems()
  }

  async interrupt(): Promise<void> {
    if (!this.isProcessing) return
    // ADR-090: the window opens before the cancel goes out (agy fails the running call first).
    this.beginUserStop()
    this.stopPending = true
    this.gate?.setStopping(true)
    const client = this.client
    const sessionId = this.agySessionId
    // Still starting: the turn's prompt has not gone out, and now will not (`run`).
    const cancelling = this.ready && client && sessionId ? client.cancel({ sessionId }) : null
    // ACP's order: the cancel first, then every open request answered `cancelled`.
    this.withdrawAllApprovals()
    try {
      await cancelling
    } catch (err) {
      logger.warn(LOG, `session/cancel failed: ${errorMessage(err)}`)
    }
  }

  /** Tear down (Disconnect, idle timeout, delete): stop the turn, withdraw cards, end agy. */
  cancel(): void {
    if (this.disposed) return
    this.clearInactivityTimer()
    this.generation++
    this.dispatchOutputs(finishAcpTurn(this.mapper))
    this.withdrawAllApprovals()
    const wasProcessing = this.isProcessing
    this.cancelled = true
    this.isProcessing = false
    this.turnStartMs = 0
    this.outstanding.clear()
    this.stopPending = false
    this.endUserStop()
    const conn = this.conn
    const client = this.client
    const sessionId = this.agySessionId
    this.conn = null
    this.client = null
    this.ready = false
    this.startedPromise = null
    this.dropGate(this.gate)
    const prompts = [...this.promptsInFlight]
    this.promptsInFlight.clear()
    if (conn) {
      if (wasProcessing) {
        // Teardown, not Stop (that is `interrupt()`, ADR-090). A running turn may have a command
        // running: agy and everything it started are killed, read while agy lives (S6.0 M-1: agy
        // exits on EOF in milliseconds, and a command it ran in a group of its own would then be
        // re-parented out of reach). First `session/cancel`, and its prompt's answer awaited
        // briefly, so agy records the turn as cancelled when it can (N-4).
        if (client && sessionId) client.cancel({ sessionId }).catch(() => {})
        void settlesWithin(Promise.allSettled(prompts), AGY_TEARDOWN_CANCEL_WAIT_MS).then(() =>
          conn.killTree()
        )
      } else {
        // Idle: EOF, and what agy leaves is killed after it exits (`AcpConnection.dispose`).
        void conn.dispose()
      }
    }
    if (wasProcessing) this.noteConversationChanged()
    this.markDisconnected()
  }

  dispose(): void {
    this.cancel()
    this.disposed = true
  }

  // ---------------------------------------------------------------------------
  // Approvals (the card path; who decides is ADR-126's hook)
  // ---------------------------------------------------------------------------

  private askPermission(
    conn: AcpConnection,
    request: AcpRequestPermissionRequest,
    ctx: AcpIncomingRequestContext
  ): Promise<AcpRequestPermissionOutcome> {
    if (this.conn !== conn || this.disposed || this.cancelled) {
      return Promise.resolve({ outcome: 'cancelled' })
    }
    const toolCall: AcpToolCallUpdate = request?.toolCall ?? { toolCallId: '' }
    const toolCallId = typeof toolCall.toolCallId === 'string' ? toolCall.toolCallId : ''
    const options = Array.isArray(request?.options) ? request.options : []
    const gate = this.gate
    // H1: never a card for a call the gate never saw. Answered deny; then agy is stopped.
    if (!gate || !gate.permissionRequested(toolCallId)) {
      if (gate) {
        setTimeout(
          () =>
            this.trip(
              gate,
              `Antigravity asked about ${toolCallId || 'a tool call'}, which ClaudeUI's permission gate never saw`
            ),
          0
        )
      }
      return Promise.resolve(rejectOutcome(options))
    }
    // The card's reason, suggestions and session key come from the same rules, re-run now (S11).
    const info = gate.cardFor(toolCall)
    if (!info || info.decision === 'deny') {
      logger.info(
        LOG,
        `permission request for ${toolCallId} answered deny without a card: ${info?.reason ?? 'the request cannot be read'}`
      )
      return Promise.resolve(rejectOutcome(options))
    }
    // The card binds to the call's tool_use; a child's call can be announced by its request alone.
    if (toolCallId) {
      this.dispatchOutputs(mapAcpUpdate({ ...toolCall, sessionUpdate: 'tool_call' }, this.mapper))
    }
    const input = toolCall.rawInput ?? toolCall.args
    const requestId = uuid()
    // An edit's ask carries its diff: the card shows it before the call runs.
    const fileDiffs = toolFileDiffs(toolCall)
    const approval: PendingApproval = {
      requestId,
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
      pending.answer(rejectOutcome(pending.options))
      return
    }
    const gate = this.gate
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
    if (decision === 'allowForSession' && pending.sessionAllowKey) {
      this.sessionAllows.add(pending.sessionAllowKey)
    }
    if (updatedPermissions && updatedPermissions.length > 0) {
      if (persistAllowSuggestions(updatedPermissions, this.cwd, LOG)) this.cachedRules = null
    }
    const option = pending.options.find((candidate) => candidate.kind === 'allow_once')
    if (!option) {
      logger.warn(LOG, `agy offered no allow_once option for ${pending.toolCallId}: cancelled`)
      pending.answer({ outcome: 'cancelled' })
      return
    }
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
    pending.answer({ outcome: 'cancelled' })
    if (!this.disposed) this.send('session:approval-dismiss', { requestId })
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
      case 'message':
        this.remember(output.message)
        this.send('session:message', output.message)
        break
      case 'tool_result':
        this.send('session:tool-result', {
          toolUseId: output.toolUseId,
          result: output.result,
          isError: output.isError,
          ...(output.fileDiffs ? { fileDiffs: output.fileDiffs } : {})
        })
        // The call is over: its card (if still open) answers nothing now.
        this.withdrawApprovalsFor(output.toolUseId)
        // ADR-053 sub-turn boundary: one of the agent's OWN calls ended (a child's id is
        // `<conversation>:call_n`), so a held item may join the running turn.
        // Not while a stop is pending: agy fails the running call on a cancel, and that is no
        // place to start the next prompt (the turn's end forwards it as the next turn).
        if (this.isProcessing && !this.stopPending && !output.toolUseId.includes(':')) {
          void this.flushQueuedItems()
        }
        break
      case 'context':
        this.contextUsed = output.used
        this.contextSize = output.size
        this.sendStatusLine()
        break
      case 'commands': {
        const key = JSON.stringify(output.commands)
        if (key === this.commandsKey) break
        this.commandsKey = key
        this.send('session:slash-commands', output.commands)
        break
      }
      case 'config':
        this.adoptConfig(output.configOptions)
        break
      case 'mode':
        this.adoptMode(output.modeId)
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
    if (!usage) return
    this.sumInputTokens += tokens(usage.inputTokens)
    this.sumOutputTokens += tokens(usage.outputTokens)
    this.sumCacheReadTokens += tokens(usage.cachedReadTokens)
    this.sumCacheWriteTokens += tokens(usage.cachedWriteTokens)
    this.sumThoughtTokens += tokens(usage.thoughtTokens)
  }

  /** The session's tokens so far; thought tokens are part of agy's output count. */
  get tokenTotals(): {
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
    thought: number
  } {
    return {
      input: this.sumInputTokens,
      output: this.sumOutputTokens,
      cacheRead: this.sumCacheReadTokens,
      cacheWrite: this.sumCacheWriteTokens,
      thought: this.sumThoughtTokens
    }
  }

  /** The live line; a cold load builds its own through the same `agyStatusLine`. */
  private buildStatusLine(): StatusLineData {
    const size = this.contextSize > 0 ? this.contextSize : this.capabilities.contextWindow
    return agyStatusLine({ used: this.contextUsed, size }, this.tokenTotals, {
      totalDurationMs: this.accTotalDurationMs,
      turnStartedAtMs: this.isProcessing && this.turnStartMs > 0 ? this.turnStartMs : null,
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
