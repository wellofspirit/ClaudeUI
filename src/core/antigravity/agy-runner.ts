/** One agy process at a time, independent of ISession and of the dispatch ledger.
 * The caller owns presentation, approvals and delivery. The runner owns the gate,
 * conversation claim, ACP traffic and the boundary between turns (including steers).
 */
import { EventEmitter } from 'node:events'
import { isDeepStrictEqual } from 'node:util'
import type { PermissionMode } from '../../shared/types'
import type { AgyAcpCallView } from './agy-hosted-records'
import type { AgyHostedDeps } from './agy-hosted-tools'
import { startAgyHostedHost, type AgyHostedHost } from './agy-hosted-host'
import { AGY_HOSTED_SERVER } from './agy-hosted-names'
import type { AgyCardInfo } from './agy-gate-verdict'
import type { AgyGateLive } from './agy-gate'
import type { AcpMcpServerStdio } from '../acp/acp-protocol'
import type { HarnessLaunch } from '../../shared/harness-types'
import { engineMeta } from '../../shared/engine-meta'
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
  type AcpMapperOutput
} from '../acp/acp-event-mapper'
import { harnessUnavailableMessage } from '../harness/resolve'
import { mapAgyUpdate } from './agy-read-image'
import { logger } from '../services/logger'
import { locateAgy, type AgyLocation } from './agy-locate'
import { noteAgyAuthMethods, noteAgySignedIn } from './agy-probe'
import { agyEffortLevels, noteAgyCatalogFromSession } from './model-discovery'
import { agyAskRank } from './agy-ladder-adapter'
import { harnessManifest } from '../harness/manifests'
import { HARNESS_VERSION_RE } from '../harness/selection-store'
import { compareVersions } from '../../shared/version-compare'
import {
  AGY_ACP_ARGS,
  AGY_EFFORT_OPTION,
  AGY_MODEL_OPTION,
  agyModeFor,
  agyModelId,
  agyModelValue,
  permissionModeForAgyMode,
  stricterPermissionMode
} from './agy-session-config'
import { AgyGate, type AgyGateOptions, type AgySessionGate } from './agy-gate'
import { AGY_GEMINI_DIR_ENV, agyDataDirs, agySpawnEnv } from './agy-data-dirs'
import {
  claimAgyConversation,
  evictAgyAux,
  isAgyDeleteLocked,
  reserveAgyConversation,
  settlesWithin,
  type AgyProcessHandle,
  type AgyReservation
} from './agy-activity'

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

/** Said when a start or resume meets a delete of the same agy conversation (M1). */
export const AGY_CONVERSATION_DELETING =
  'This Antigravity conversation is being deleted, so it cannot be opened.'

/** Said when ClaudeUI's history reader would not let go of the conversation (M4). */
export const AGY_CONVERSATION_BUSY =
  "ClaudeUI's Antigravity history reader still holds this conversation; try again."

/** Test seams; production passes none. */
export interface AgyRunnerDeps {
  startHosted?: typeof startAgyHostedHost
  /** Where agy is (`locateAgy`). */
  locate?: () => AgyLocation | null
  /** Start agy and connect to its stdio (`AcpConnection.spawn`). */
  connect?: (launch: HarnessLaunch, opts: AcpSpawnOptions) => Promise<AcpConnection>
  /** The approval gate of one agy process (`AgyGate`). */
  createGate?: (opts: AgyGateOptions) => AgySessionGate
}
/** A start that a cancel (or a newer start) made moot: nothing to report. */
export class StartSuperseded extends Error {
  constructor() {
    super('Antigravity start superseded')
    this.name = 'StartSuperseded'
  }
}

export function rejectOutcome(
  options: readonly AcpPermissionOption[]
): AcpRequestPermissionOutcome {
  const reject = options.find((option) => option.kind === 'reject_once')
  return reject ? { outcome: 'selected', optionId: reject.optionId } : { outcome: 'cancelled' }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function gateStartFailure(cause: unknown): Error {
  return new Error(
    `Antigravity could not start because ClaudeUI's permission gate is unavailable: ${errorMessage(cause)}`,
    { cause }
  )
}

type Blocks = AcpContentBlock[] | (() => AcpContentBlock[])
interface AgyPromptOptions {
  /** Do not start a new turn to deliver this item. ACP has no atomic steer-if-busy:
   * if agy has finished but its final answer is still in transit, a non-wake
   * write can race that answer and wake agy (also applies to target steers). */
  nonWake: boolean
  active?: () => boolean
  holdSteer?: () => boolean
  onHeld?: () => void
  onAttempt?: (steering: boolean) => void
  /** Synchronous, before ACP delivers any later frame of the same stdout chunk. */
  onAccepted?: () => void
  onRejected?: () => void
}
type GateMode = Pick<AgyGateLive, 'mode' | 'agyMode' | 'agyAuto' | 'rootConversationId'>
export interface AgyRunnerOptions {
  cwd: string
  geminiDir?: string
  passGeminiDir?: boolean
  resumeId?: string
  /** Caller-specific policy. The wire's root id and real agy mode always come from the runner. */
  gateLive: (actual: GateMode) => Omit<
    AgyGateLive,
    'agyMode' | 'agyAuto' | 'rootConversationId' | 'hostedReady'
  > & {
    hostedReady?: boolean
  }
  /** Before this process's gate reads names. */
  prepareStart?: (geminiDir: string) => void
  /** Immediately after new/resume, before the gate is armed; a metadata error aborts the start. */
  onConversationOpened?: (id: string) => void
  systemPromptAppend?: () => string
  rules: AgyGateOptions['rules']
  sessionAllows: ReadonlySet<string>
  cardsOpen?: () => boolean
  hostedProfile: AgyHostedDeps['profile']
  hostedDeps?: AgyHostedDeps
  mcp: () => AcpMcpServerStdio[]
  /** Initial selections; live changes use the setters below. */
  model?: () => string | null | undefined
  effort?: () => string | null | undefined
  mode?: () => string | null | undefined
  onOutputs?: (outputs: AcpMapperOutput[]) => void
  onPermissionRequest?: (
    request: AcpRequestPermissionRequest,
    ctx: AcpIncomingRequestContext,
    info: AgyCardInfo
  ) => Promise<AcpRequestPermissionOutcome>
  onRecord?: AgyGateOptions['onRecord']
  onConversationSeen?: AgyGateOptions['onConversationSeen']
  onPromptAnswer?: (usage: AcpUsage | null | undefined) => void
  onTrip: (reason: string) => void
  onClose?: (info: AcpCloseInfo) => void
  onDisconnect?: () => void
  onTurnStart?: () => void
  onTurnEnd?: (stopReason: AcpStopReason | null) => void
  onWithdrawApprovals?: () => void
  /** Most recent prompt failed (not a superseded steer); the session owns its user-stop window. */
  onPromptError?: (message: string) => void
  onError: (message: string) => void
  onWarning?: (message: string) => void
  onAuthRequired?: (message: string) => void
  onReady?: () => void
  onStateChanged?: () => void
  onIntermediateAnswer?: () => void
  onMode?: (mode: string) => void
  onConfig?: (patch: { model?: string; effort?: string }) => void
  onEffort?: (effort: string | null) => void
  onConversationChanged?: (conversationId: string) => void
}

/** An independent witness for the hosted grant. Only the real wire's root tool_call can
 * introduce a call: request_permission can backfill the renderer's mapper but never this view.
 */
class RootAcpCalls implements AgyAcpCallView {
  private readonly calls = new Map<string, NonNullable<ReturnType<AgyAcpCallView['get']>>>()
  private readonly events = new EventEmitter()
  get(id: string) {
    return this.calls.get(id)
  }
  waitFor(id: string, ms: number): Promise<void> {
    if (this.calls.has(id)) return Promise.resolve()
    return new Promise((resolve) => {
      const event = `call:${id}`
      const done = (): void => {
        clearTimeout(timer)
        this.events.off(event, done)
        resolve()
      }
      const timer = setTimeout(done, ms)
      this.events.once(event, done)
    })
  }
  observe(frame: AcpToolCallUpdate, announced: boolean): void {
    const id = frame.toolCallId
    if (typeof id !== 'string' || !id || id.includes(':')) return
    const prior = this.calls.get(id)
    const terminal =
      frame.status != null && frame.status !== 'pending' && frame.status !== 'in_progress'
    if (prior?.terminal || (!announced && !prior && !terminal)) return
    // Only an announcement supplies the identity. An incremental update cannot fill in
    // missing evidence; conflicting evidence or a terminal update closes the match.
    const changed =
      prior &&
      ((frame.name !== undefined && frame.name !== prior.name) ||
        (frame.rawInput !== undefined && !isDeepStrictEqual(frame.rawInput, prior.rawInput)))
    this.calls.set(id, {
      name: prior ? prior.name : (frame.name ?? ''),
      rawInput: prior ? prior.rawInput : frame.rawInput,
      terminal: terminal || !!changed
    })
    this.events.emit(`call:${id}`)
  }
  clear(): void {
    this.calls.clear()
  }
}

export class AgyRunner {
  private readonly calls = new RootAcpCalls()
  readonly acpCalls: AgyAcpCallView = this.calls
  private readonly processWork = new Set<Promise<unknown>>()
  private readonly cwd: string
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
  private readonly childMappers = new Map<string, ReturnType<typeof createAcpMapperState>>()
  private hosted: AgyHostedHost | null = null
  private readonly startHosted: typeof startAgyHostedHost
  private turnNumber = 0
  private readonly held = new Map<() => void, () => void>()

  constructor(
    private readonly options: AgyRunnerOptions,
    deps: AgyRunnerDeps = {}
  ) {
    this.cwd = options.cwd
    this.startHosted = deps.startHosted ?? startAgyHostedHost
    this.locate = deps.locate ?? locateAgy
    this.connect = deps.connect ?? ((launch, spawnOpts) => AcpConnection.spawn(launch, spawnOpts))
    this.createGate = deps.createGate ?? ((gateOpts) => new AgyGate(gateOpts))
    this.geminiDirChoice = options.geminiDir ?? process.env[AGY_GEMINI_DIR_ENV]
    this.requestedModel = options.model?.() || null
    this.model = this.requestedModel || engineMeta('antigravity').defaultModelValue()
    this.requestedEffort = options.effort?.() || null
    this.announcedEffort = this.requestedEffort
    this.permissionMode = options.mode?.() || 'default'
    this.requestedMode = this.permissionMode
    this.agySessionId = options.resumeId || null
    this.agySessionHasContent = !!this.agySessionId
  }

  get sessionId() {
    return this.agySessionId
  }
  get sessionGate() {
    return this.gate
  }
  get processing() {
    return this.isProcessing
  }
  get stopping() {
    return this.stopPending
  }
  get isDisposed() {
    return this.disposed
  }
  get tripReason() {
    return this.unsafe
  }
  get live() {
    return this.ready && this.client !== null
  }
  get currentMode() {
    return this.permissionMode
  }
  get currentModel() {
    return this.model
  }
  get lastReportedModel() {
    return this.reportedModel
  }
  get autoAvailable() {
    return this.availableModes.includes('auto') && this.gate?.active === true
  }
  /** What agy said about itself at `initialize` (the sign-in slice reads them). */
  get agentInfo(): { capabilities: AcpAgentCapabilities | null; authMethods: AcpAuthMethod[] } {
    return { capabilities: this.agentCapabilities, authMethods: this.authMethods }
  }

  /** Includes a spawn in flight, and the actual child exit even after the transport closed. */
  get exited(): Promise<void> {
    return this.awaitProcessExits()
  }

  private async awaitProcessExits(): Promise<void> {
    // A handshake in the snapshot may still add a child (including a superseded spawn).
    while (this.processWork.size) await Promise.allSettled([...this.processWork])
  }

  private trackProcessWork(p: Promise<unknown>): void {
    this.processWork.add(p)
    const done = (): void => {
      this.processWork.delete(p)
    }
    p.then(done, done)
  }

  start(resumeId?: string): Promise<void> {
    if (this.disposed) return Promise.reject(new StartSuperseded())
    if (this.unsafe !== null) return Promise.reject(new Error(this.unsafe))
    if (resumeId && resumeId !== this.agySessionId) {
      if (this.startedPromise || this.agySessionId)
        return Promise.reject(new Error('Antigravity runner already bound'))
      this.agySessionId = resumeId
      this.agySessionHasContent = true
    }
    if (!this.startedPromise) {
      const started: Promise<void> = this.doStart().catch((err: unknown) => {
        if (this.startedPromise === started) this.startedPromise = null
        throw err
      })
      this.trackProcessWork(started)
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
    this.trackProcessWork(conn.exited)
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
      // The live H4 table depends on this minimum, even for a saved exact pin or dev override.
      const version = init.agentInfo?.version
      const { floor } = harnessManifest('antigravity')
      const update = 'update it in Settings › Harnesses'
      if (typeof version !== 'string' || !HARNESS_VERSION_RE.test(version)) {
        throw new Error(
          `Antigravity reported no readable version (${version ?? 'missing'}); this ClaudeUI requires ${floor} or newer; ${update}`
        )
      }
      if (compareVersions(version, floor) < 0) {
        throw new Error(
          `Antigravity ${version} is older than the oldest version this ClaudeUI supports (${floor}); ${update}`
        )
      }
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
          this.sessionParams(this.options.systemPromptAppend?.()),
          { timeoutMs: HANDSHAKE_TIMEOUT_MS }
        )
        if (typeof created?.sessionId !== 'string' || created.sessionId === '') {
          throw new Error('Antigravity created a session without an id')
        }
        await current()
        this.agySessionId = created.sessionId
        this.agySessionHasContent = false
        // A new conversation: nothing else can hold it, so nothing to evict.
        void this.claimConversation(handle, created.sessionId)
        state = created
      }
      // agy answered new/resume: it is signed in (ADR-070 §2), and the answer carries the
      // account's model catalog and plan (S6 Part E; signed in first, so a resolution's
      // re-check is satisfied by this very answer).
      await current()
      this.options.onConversationOpened?.(this.agySessionId!)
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
    // Live traffic from here (H2): a resume replays nothing.
    gate.gate.arm()
    this.options.onReady?.()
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
    let folder: ReturnType<typeof agyDataDirs>
    try {
      folder = agyDataDirs(this.geminiDirChoice)
    } catch (err) {
      throw gateStartFailure(err)
    }
    try {
      this.options.prepareStart?.(folder.geminiDir)
    } catch (err) {
      throw new Error(
        `Antigravity could not prepare the session's MCP servers: ${errorMessage(err)}`,
        { cause: err }
      )
    }
    try {
      if (
        this.options.passGeminiDir === false &&
        folder.passGeminiDir &&
        folder.geminiDir !== agyDataDirs('').geminiDir
      ) {
        throw new Error('Antigravity spawn and permission gate data folders must match')
      }
      const created: AgySessionGate = this.createGate({
        cwd: this.cwd,
        geminiDir: folder.geminiDir,
        passGeminiDir: this.options.passGeminiDir ?? folder.passGeminiDir,
        live: () => {
          // A mode change travels over two channels (ACP and the hook). Supply the conservative
          // in-flight view to H4, independently of the caller's policy for an interactive/target turn.
          const actual = {
            agyAuto: this.agyModeId === 'auto',
            agyMode: this.agyModeForGate(),
            rootConversationId: this.agySessionId
          }
          const mode = stricterPermissionMode(this.requestedMode, this.permissionMode)
          const live = this.options.gateLive({ ...actual, mode })
          return {
            ...live,
            ...actual,
            hostedReady: this.gate === created && this.hosted?.ready === true,
            mcpServers: this.options.hostedDeps
              ? [...live.mcpServers, { name: AGY_HOSTED_SERVER, origin: 'hosted' }]
              : live.mcpServers
          }
        },
        onTrip: (reason) => this.trip(created, reason),
        onConversationSeen: (id, payload) => {
          if (this.gate === created && this.isProcessing && !this.stopPending)
            this.options.onConversationSeen?.(id, payload)
        },
        onRecord: (event, payload) => {
          if (this.gate === created && this.isProcessing && !this.stopPending)
            this.options.onRecord?.(event, payload)
        },
        cardsOpen: this.options.cardsOpen,
        rules: this.options.rules,
        sessionAllows: this.options.sessionAllows
      })
      gate = created
      this.dropGate(this.gate)
      this.gate = created
      const launch = await created.start()
      if (generation !== this.generation || this.disposed || this.gate !== created) {
        throw new StartSuperseded()
      }
      if (this.options.hostedDeps) {
        if (this.options.hostedProfile !== this.options.hostedDeps.profile)
          throw new Error('Antigravity hosted profile mismatch')
        const hosted = await this.startHosted(this.options.hostedDeps, {
          records: created.records,
          acp: this.acpCalls,
          rootConversationId: () =>
            this.gate === created && this.isProcessing && !this.stopPending
              ? this.agySessionId
              : null
        })
        if (this.gate !== created || generation !== this.generation) {
          await hosted.close()
          throw new StartSuperseded()
        }
        this.hosted = hosted
      }
      return { gate: created, launch }
    } catch (err) {
      if (gate) this.dropGate(gate)
      if (err instanceof StartSuperseded) throw err
      throw gateStartFailure(err)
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
    if (this.agySessionId) this.options.onConversationChanged?.(this.agySessionId)
  }

  private sessionParams(append?: string) {
    const catalog = this.options.mcp()
    const mcpServers = this.hosted ? [...catalog, this.hosted.entry] : catalog
    // Since 1.5.26 lazy tools use call_mcp_tool instead of the names our gate and hosted grants match.
    const antigravity = {
      ...(mcpServers.length ? { eagerMcpServers: mcpServers.map((server) => server.name) } : {}),
      ...(append ? { systemPrompt: { append } } : {})
    }
    return {
      cwd: this.cwd,
      mcpServers,
      ...(mcpServers.length || append ? { _meta: { antigravity } } : {})
    }
  }

  /** Stop a gate; the session's own when it is the one. */
  private dropGate(gate: AgySessionGate | null): void {
    if (!gate) return
    if (this.gate === gate) {
      this.gate = null
      if (this.hosted) this.trackProcessWork(this.hosted.close())
      this.hosted = null
      this.childMappers.clear()
      this.calls.clear()
    }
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
    this.options.onWithdrawApprovals?.()
    this.dropHeld()
    this.dropGate(gate)
    // No grace: agy, its process group and every descendant go now (not only a session/cancel).
    if (conn) void conn.killTree()
    if (this.isProcessing) this.noteConversationChanged()
    this.isProcessing = false
    this.outstanding.clear()
    this.stopPending = false
    this.options.onTrip(reason)
    this.options.onDisconnect?.()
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
        { sessionId, ...this.sessionParams() },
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
      if (this.agySessionHasContent) this.options.onWarning?.(AGY_CONVERSATION_GONE)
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
        // Preserve field presence: a queued cancellation has neither rawOutput nor content.
        this.gate?.toolEvent(update)
        // The tripwire stopped agy on this very update.
        if (this.conn !== conn) return
        if (this.isProcessing && !this.stopPending)
          this.calls.observe(update as AcpToolCallUpdate, update.sessionUpdate === 'tool_call')
      }
      const id = 'toolCallId' in update ? update.toolCallId : null
      // `mapAgyUpdate` reads an image read's file: only here, after the tripwire passed this
      // frame (a call the hook never saw or denied has ended the session above).
      this.dispatchOutputs((this.gate ? mapAgyUpdate : mapAcpUpdate)(update, this.mapperFor(id)))
      this.retryHeld()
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
    this.dropHeld()
    this.dropGate(this.gate)
    const message = errorMessage(err)
    if (err instanceof AcpRpcError && err.code === ACP_ERROR_CODES.authRequired) {
      const report = this.options.onAuthRequired ?? this.options.onError
      report(message)
    } else if (err instanceof AcpConnectionClosedError) {
      this.options.onError(`Antigravity stopped while starting: ${message}`)
    } else {
      this.options.onError(message)
    }
    this.isProcessing = false
    this.outstanding.clear()
    this.stopPending = false
    this.options.onDisconnect?.()
  }

  /** The process went away. During the handshake the start's own error path reports it. */
  private connectionClosed(conn: AcpConnection, info: AcpCloseInfo): void {
    if (this.conn !== conn || !this.ready) return
    this.conn = null
    this.client = null
    this.ready = false
    this.startedPromise = null
    this.dispatchOutputs(finishAcpTurn(this.mapper))
    this.options.onWithdrawApprovals?.()
    this.dropHeld()
    this.dropGate(this.gate)
    if (this.isProcessing) this.noteConversationChanged()
    this.isProcessing = false
    this.outstanding.clear()
    this.stopPending = false
    this.options.onClose?.(info)
    this.options.onDisconnect?.()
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
      this.options.onWarning?.(AGY_AUTO_UNAVAILABLE)
    }
    this.pendingAgyMode = target.modeId
    try {
      await client.setMode({ sessionId, modeId: target.modeId }, { timeoutMs: CONFIG_TIMEOUT_MS })
      this.agyModeId = target.modeId
      this.permissionMode = target.permissionMode
    } catch (err) {
      if (err instanceof AcpConnectionClosedError) throw err
      logger.warn(LOG, `session/set_mode ${target.modeId} failed: ${errorMessage(err)}`)
      this.options.onWarning?.(
        `Antigravity did not switch to its ${target.modeId} mode: ${errorMessage(err)}`
      )
      this.permissionMode = (this.agyModeId && this.reportedMode(this.agyModeId)) || 'default'
    } finally {
      if (this.pendingAgyMode === target.modeId) this.pendingAgyMode = null
    }
    this.modeSettled = true
    this.options.onMode?.(this.permissionMode)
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
      this.options.onError(`Antigravity did not take ${configId} "${value}": ${errorMessage(err)}`)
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
    if (changed && this.ready) this.options.onStateChanged?.()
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
      this.options.onEffort?.(this.effort)
    } catch (err) {
      logger.warn(LOG, `could not record the thinking level for a reopen: ${errorMessage(err)}`)
    }
  }

  /** Tell clients the effort agy runs, when it is not what they hold. */
  private announceEffort(): void {
    if (!this.effort || this.effort === this.announcedEffort) return
    this.announcedEffort = this.effort
    this.options.onConfig?.({ effort: this.effort })
  }

  /** agy changed its mode (or confirmed ours): the session reports it. */
  private adoptMode(modeId: string): void {
    this.agyModeId = modeId
    if (!this.modeSettled) return
    const mode = this.reportedMode(modeId)
    if (!mode || mode === this.permissionMode) return
    this.permissionMode = mode
    this.options.onMode?.(mode)
  }

  /**
   * agy's mode as H4 reads it: while a switch is in flight agy may already run the target mode
   * (its echo travels on stdio, a hook on HTTP: no order between them), so the one of the two that
   * honours fewer asks (R4). An ask the window cannot raise is refused, never left to trip.
   */
  private agyModeForGate(): string | null {
    const pending = this.pendingAgyMode
    return pending !== null && agyAskRank(pending) < agyAskRank(this.agyModeId)
      ? pending
      : this.agyModeId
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

  async setModel(value: string): Promise<void> {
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
      this.options.onStateChanged?.()
    })
  }

  async setEffort(value: string): Promise<void> {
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
      if (!this.disposed) this.options.onConfig?.(patch)
    }, 0)
  }

  async setMode(mode: string): Promise<void> {
    this.permissionMode = mode
    this.requestedMode = mode
    // Before agy runs, the mode is recorded and applied (or degraded) when it starts.
    if (!this.ready) this.options.onMode?.(mode)
    await this.whenLive(async (client) => {
      await this.applyMode(client)
      this.options.onStateChanged?.()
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

  /** The two-argument API resolves on submission. With options, return whether ACP
   * accepted the frame (fresh write or preceding prompt's answer). onSent fires once on the
   * first submission; onAttempt covers retries after a busy refusal too. */
  prompt(blocks: Blocks, onSent?: () => void): Promise<void>
  prompt(
    blocks: Blocks,
    onSent: (() => void) | undefined,
    options: AgyPromptOptions
  ): Promise<boolean>
  prompt(blocks: Blocks, onSent?: () => void, options?: AgyPromptOptions): Promise<void | boolean> {
    const generation = this.generation,
      turn = this.turnNumber
    let submitted = false
    let acknowledge!: (ok: boolean) => void, submit!: () => void
    const accepted = new Promise<boolean>((r) => {
      acknowledge = r
    })
    const sent = new Promise<void>((r) => {
      submit = r
    })
    const done = (ok: boolean) => {
      if (!this.pendingSends.delete(drop)) return
      try {
        if (ok) options?.onAccepted?.()
      } catch (err) {
        // It was taken even if the caller could not publish its acknowledgement.
        logger.error(LOG, `Prompt acceptance callback failed: ${errorMessage(err)}`)
      } finally {
        acknowledge(ok)
        submit()
      }
    }
    const drop = () => done(false)
    const active = () =>
      generation === this.generation &&
      !this.disposed &&
      !this.stopPending &&
      (!options?.nonWake ||
        (this.isProcessing && this.turnNumber === turn && this.written.size > 0)) &&
      (options?.active?.() ?? true)
    const hold = () => {
      this.held.set(attempt, drop)
      options?.onHeld?.()
    }
    const blocked = (steering: boolean) =>
      this.options.cardsOpen?.() || (steering && options?.holdSteer?.())
    const attempt = () => {
      if (!active()) return drop()
      if (blocked(this.outstanding.size > 0)) {
        hold()
        return
      }
      void this.attemptPrompt(
        blocks,
        (steering) => {
          options?.onAttempt?.(steering)
          if (!submitted) {
            submitted = true
            onSent?.()
            submit()
          }
        },
        active,
        hold,
        done,
        blocked,
        options?.onRejected
      ).catch((err) => {
        drop()
        this.options.onError(errorMessage(err))
      })
    }
    this.pendingSends.add(drop)
    attempt()
    return options ? accepted : sent
  }

  private readonly pendingSends = new Set<() => void>()
  /** Actual writes still awaiting a wire response, NOT reservations in `outstanding`.
   * agy accepts a steer by answering the prompt it displaced (cap 04); a busy
   * rejection leaves that running prompt alone (cap 196). */
  private readonly written = new Map<number, { previous?: number; accept: () => void }>()

  private wireAnswer(seq: number, success: boolean): void {
    const entry = this.written.get(seq)
    if (!entry) return
    // At the wire frame, not promptDone's microtask: a later update can share this chunk.
    this.gate?.promptAnswered?.()
    this.written.delete(seq)
    if (success) entry.accept()
    for (const next of this.written.values()) {
      if (next.previous !== seq) continue
      if (success) next.accept()
      // A refused write never displaced its predecessor.
      next.previous = success ? undefined : entry.previous
    }
  }
  private retryHeld(): void {
    if (this.stopPending || this.options.cardsOpen?.()) return
    const held = [...this.held.keys()]
    this.held.clear()
    for (const retry of held) retry()
  }
  private dropHeld(): void {
    this.written.clear()
    this.held.clear()
    for (const drop of this.pendingSends) drop()
  }

  private async attemptPrompt(
    blocks: Blocks,
    onAttempt: (steering: boolean) => void,
    active: () => boolean,
    hold: () => void,
    done: (ok: boolean) => void,
    blocked: (steering: boolean) => boolean | undefined,
    rejected: (() => void) | undefined
  ): Promise<void> {
    if (this.disposed) return done(false)
    if (this.unsafe !== null) {
      this.options.onTrip(this.unsafe)
      return done(false)
    }
    const generation = this.generation
    const wasBusy = this.isProcessing
    if (!wasBusy) {
      // Running from the first moment: a send during the spawn queues behind this turn, and a
      // session whose agy went away reads running while it starts again.
      this.turnNumber++
      this.isProcessing = true
      this.options.onTurnStart?.()
      this.turnStop = null
      this.turnStopSeq = 0
      this.stopPending = false
    }
    // Counted now, before any await: an earlier prompt answered meanwhile (agy answers it as
    // soon as this one arrives) must not end the turn this prompt continues.
    const seq = ++this.promptSeq
    this.outstanding.add(seq)

    // The caller emits the user's message once this call returns its promise: say nothing before.
    await Promise.resolve()
    if (generation !== this.generation || this.disposed) return
    if (!wasBusy) this.options.onStateChanged?.()

    try {
      await this.start()
    } catch (err) {
      if (generation === this.generation) this.startFailed(err)
      return done(false)
    }
    const conn = this.conn
    const client = this.client
    const sessionId = this.agySessionId
    // Torn down meanwhile: whoever did it ended the turn.
    if (generation !== this.generation || this.disposed || !conn || !client || !sessionId) return
    // Closing under us: the close path ends the turn and recalls the queue; nothing is consumed.
    if (conn.isClosed) return
    if (!active()) {
      this.releaseHeldAttempt(seq)
      return done(false)
    }
    const steering = this.written.size > 0
    if (blocked(steering)) {
      hold()
      this.releaseHeldAttempt(seq)
      return
    }
    // agy runs no hook at all once its hooks.json stops loading: checked before every prompt.
    const gate = this.gate
    if (!gate) {
      this.options.onError("Antigravity's permission gate is not running: the prompt was not sent.")
      this.promptDone(seq, null)
      return done(false)
    }
    const problem = gate.verify()
    if (problem !== undefined) {
      this.trip(gate, problem)
      return
    }

    const prompt = typeof blocks === 'function' ? blocks() : blocks
    let taken = false,
      busyRefused = false
    const accept = () => {
      if (!taken) {
        taken = true
        // Finish the previous assistant message before the consumed user row (or
        // agent note) and before any text agy sends in response, even in this chunk.
        if (wasBusy) this.dispatchOutputs(finishAcpTurn(this.mapper))
        done(true)
      }
    }
    // Once writes overlap, ACP has no prompt id on tool frames. Fail closed until a
    // non-allow answer can again be attributed to exactly one live prompt.
    if (steering) gate.promptAnswered?.()
    this.written.set(seq, { previous: [...this.written.keys()].at(-1), accept })
    const request = client.prompt(
      { sessionId, prompt },
      {
        onResponseFrame: (frame) => {
          if (this.conn !== conn) return
          const success = 'result' in frame
          this.wireAnswer(seq, success)
          if (
            !success &&
            !taken &&
            steering &&
            frame.error.code === -32603 &&
            /waiting for a permission or question answer/i.test(frame.error.message)
          ) {
            busyRefused = true
            if (active()) hold()
            else done(false)
            this.releaseHeldAttempt(seq)
          }
        }
      }
    )
    this.promptsInFlight.add(request)
    const answered = (): void => {
      this.promptsInFlight.delete(request)
    }
    request.then(answered, answered)
    this.agySessionHasContent = true
    onAttempt(steering)
    if (!steering) accept()
    request.then(
      (response) => {
        this.promptSettled(conn, seq, response)
      },
      (err: unknown) => {
        if (busyRefused) return
        // Transport losses have no response frame. Never retract an accepted item
        // just because the turn it drove subsequently failed.
        this.wireAnswer(seq, false)
        if (!taken && this.conn === conn && err instanceof AcpRpcError) rejected?.()
        done(false)
        this.promptFailed(conn, seq, err)
      }
    )
  }

  /** A refused send is not a prompt answer nor a retry trigger. In particular it cannot
   * manufacture its own turn-end wake and spin indefinitely on an open question. */
  private releaseHeldAttempt(seq: number): void {
    this.outstanding.delete(seq)
    // If the preceding prompt answered between this write and its refusal, its
    // real answer is the turn-end trigger. A refused lone attempt is not one.
    if (!this.outstanding.size && this.isProcessing && (this.turnStopSeq > 0 || !this.held.size)) {
      this.endTurn(this.turnStopSeq === 0 && this.stopPending ? 'cancelled' : this.turnStop)
    }
    // If only a held first prompt remains, keep the same turn until accepted
    // or stopped. Emitting a synthetic turn end here would trigger its own retry.
  }

  private mapperFor(id: unknown) {
    if (typeof id !== 'string' || !id.includes(':')) return this.mapper
    // A child call must never enter the parent's accumulating assistant message.
    let mapper = this.childMappers.get(id)
    if (!mapper) this.childMappers.set(id, (mapper = createAcpMapperState()))
    return mapper
  }

  private promptSettled(conn: AcpConnection, seq: number, response: AcpPromptResponse): void {
    if (this.conn !== conn || this.disposed || !this.outstanding.has(seq)) return
    this.options.onPromptAnswer?.(response?.usage)
    this.promptDone(seq, response?.stopReason ?? 'end_turn')
  }

  private promptFailed(conn: AcpConnection, seq: number, err: unknown): void {
    if (this.conn !== conn || this.disposed || !this.outstanding.has(seq)) return
    // A lost process is the close path's to report.
    if (err instanceof AcpConnectionClosedError) return
    const message = errorMessage(err)
    if (err instanceof AcpRpcError && err.code === ACP_ERROR_CODES.authRequired) {
      // Before the status leaves `running` (the turn is still running here).
      const report = this.options.onAuthRequired ?? this.options.onError
      report(message)
    } else if (seq < Math.max(...this.outstanding)) {
      // A newer prompt carries the turn on: this one's failure is not the turn's.
      logger.warn(LOG, `prompt #${seq} failed while a newer one carries the turn on: ${message}`)
    } else {
      const report = this.options.onPromptError ?? this.options.onError
      report(message)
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
      this.options.onIntermediateAnswer?.()
      return
    }
    this.endTurn(this.turnStop)
  }

  /** The turn is over (all its prompts answered): seal, withdraw cards, report, forward the queue. */
  private endTurn(stopReason: AcpStopReason | null): void {
    this.dispatchOutputs(finishAcpTurn(this.mapper))
    this.options.onWithdrawApprovals?.()
    this.isProcessing = false
    this.outstanding.clear()
    this.stopPending = false
    this.calls.clear()
    this.childMappers.clear()
    this.gate?.records.clear()
    this.gate?.setStopping(false)
    this.options.onTurnEnd?.(stopReason)
    this.retryHeld()
  }

  async interrupt(): Promise<void> {
    if (!this.isProcessing) return
    // ADR-090: the window opens before the cancel goes out (agy fails the running call first).
    this.calls.clear()
    this.stopPending = true
    // Unsent holds leave the stopping turn. Submitted requests may still be accepted
    // (including a cancelled answer); don't replay them after Stop.
    for (const drop of this.held.values()) drop()
    this.held.clear()
    this.gate?.setStopping(true)
    const client = this.client
    const sessionId = this.agySessionId
    // Still starting: the turn's prompt has not gone out, and now will not (`run`).
    const cancelling = this.ready && client && sessionId ? client.cancel({ sessionId }) : null
    // ACP's order: the cancel first, then every open request answered `cancelled`.
    this.options.onWithdrawApprovals?.()
    if (!this.outstanding.size) this.endTurn('cancelled')
    try {
      await cancelling
    } catch (err) {
      logger.warn(LOG, `session/cancel failed: ${errorMessage(err)}`)
    }
  }

  /** Tear down (Disconnect, idle timeout, delete): stop the turn, withdraw cards, end agy. */
  cancel(): void {
    if (this.disposed) return
    this.generation++
    this.dropHeld()
    this.dispatchOutputs(finishAcpTurn(this.mapper))
    this.options.onWithdrawApprovals?.()
    const wasProcessing = this.isProcessing
    this.isProcessing = false
    this.outstanding.clear()
    this.stopPending = false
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
    this.options.onDisconnect?.()
  }

  dispose(): void {
    this.cancel()
    this.disposed = true
  }

  private askPermission(
    conn: AcpConnection,
    request: AcpRequestPermissionRequest,
    ctx: AcpIncomingRequestContext
  ): Promise<AcpRequestPermissionOutcome> {
    if (this.conn !== conn || this.disposed) {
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
    // ACP does not tag the card with a prompt id. A stale/dismissed card must not arm a
    // later prompt's exception, even when its response promise settles after turn end.
    const promptId = this.written.size === 1 ? this.written.keys().next().value : undefined
    const noteReject = () => {
      if (
        this.gate === gate &&
        request.sessionId === this.agySessionId &&
        promptId !== undefined &&
        this.written.size === 1 &&
        this.written.has(promptId)
      )
        gate.rejectAnswered?.()
    }
    // The card's reason, suggestions and session key come from the same rules, re-run now (S11).
    const info = gate.cardFor(toolCall)
    if (!info || info.decision === 'deny') {
      gate.records.revoke(toolCallId)
      noteReject()
      logger.info(
        LOG,
        `permission request for ${toolCallId} answered deny without a card: ${info?.reason ?? 'the request cannot be read'}`
      )
      return Promise.resolve(rejectOutcome(options))
    }
    // The card binds to the call's tool_use; a child's call can be announced by its request alone.
    if (toolCallId) {
      this.dispatchOutputs(
        mapAcpUpdate({ ...toolCall, sessionUpdate: 'tool_call' }, this.mapperFor(toolCallId))
      )
    }
    const answer =
      this.options.onPermissionRequest?.(request, ctx, info) ??
      Promise.resolve(rejectOutcome(options))
    // ACP writes the permission response after this promise resolves. Never race it with a steer.
    void answer.then(
      (result) => {
        // Registered before AcpClient's await: mark the *actual* non-allow before the
        // answer reaches agy. Unknown option ids are not proof of a rejection.
        if (
          result.outcome === 'cancelled' ||
          options.some(
            (o) =>
              o.optionId === result.optionId &&
              (o.kind === 'reject_once' || o.kind === 'reject_always')
          )
        )
          noteReject()
        setImmediate(() => {
          if (this.conn === conn) this.retryHeld()
        })
      },
      () => {}
    )
    return answer
  }

  private dispatchOutputs(outputs: AcpMapperOutput[]): void {
    for (const output of outputs) {
      if (output.kind === 'config') this.adoptConfig(output.configOptions)
      if (output.kind === 'mode') this.adoptMode(output.modeId)
    }
    this.options.onOutputs?.(outputs)
  }
}
