/**
 * The auxiliary agy host (S6.0): one `agy acp` process, process-wide, for every agy call that is
 * not a live session's (the session list, a cold load, the account and model probes). A burst of
 * jobs shares one backend (about 1.3 s and 271 MB per process, protocol findings).
 *
 * Lifecycle:
 *  - Jobs run FIFO, one at a time. The process is spawned on demand and lingers
 *    {@link AUX_LINGER_MS} after the queue drains, then ends by stdin EOF (agy exits on it).
 *  - At {@link AUX_LIFETIME_MS} it drains: it takes no new job, and ends after the one running.
 *  - It ends at once on a harness change (`onHarnessChanged('antigravity')`), when
 *    `agyDataDirs()` or agy's launch differ from what it was spawned with, on `dispose()` and on
 *    `stop()` (core stop). A running job then fails.
 *  - A ride-only job (`rideOnly`: the session list's poll) runs only on a process that is
 *    already up and never spawns one: every spawn starts all the user's global MCP servers
 *    (P-X3). Without one it fails `cold`.
 *  - It never sends `session/close` (S6 ruling: a close writes a hidden inbox notice into a
 *    conversation with subagents, cap 132, and drops the trailing updates): EOF, or SIGKILL.
 *  - Spawn (§7's table): `AcpConnection.spawn` (so `withLaunch` keeps a managed copy's
 *    `AGY_CLI_DISABLE_AUTO_UPDATE=true`), `detached` (a kill reaches all agy started), the
 *    `--gemini-dir` arguments, `ANTIGRAVITY_*` unset (m4), cwd `PERSISTED_SESSIONS_DIR` (no TCC
 *    prompt; no workspace `.agents/`, M5). No agy: the job fails with the harness message and
 *    nothing is spawned.
 *
 * Safety (ADR-126; design review §1.3, M1, M4, M5, m7, m8). A process that only lists and loads
 * must never run a tool:
 *  - Gate: every process gets S5's permission gate (`AgyGate`, the same start path a live
 *    session takes: the hook script, its runtime, ClaudeUI's entry installed in `hooks.json`, the
 *    loopback listener and the watch), with a fixed `decide` that denies every call. It cannot
 *    start (no Node runtime, an unparsable `hooks.json`): the job fails with the reason and
 *    nothing is spawned. `hooks.json` stops carrying the entry: the process is killed.
 *  - Rule 1 (by type, m8): a job gets {@link AgyAuxJobApi}, not the `AcpClient`: list, load, new
 *    session and updates only. No prompt, mode, config, close, cancel, resume, authenticate or
 *    logout can be sent.
 *  - Rule 2: every `session/request_permission` is answered `cancelled`, then the tree is killed.
 *  - Rule 3 (m7): per conversation, outside its own `session/load` window only
 *    {@link AUX_ALLOWED_UPDATES} may arrive; inside it, the replay kinds too. Anything else, and
 *    any frame for a conversation this process never opened, kills the tree. The window closes
 *    synchronously as the load's response frame is read.
 *  - Rule 4: every job has a timeout ({@link AGY_AUX_TIMEOUT_MS}); on expiry the tree is killed.
 *  - Loads and new sessions run in the neutral cwd, never the conversation's (M5, cap 123).
 *  - A load claims its conversation in `agy-activity` first: refused under a delete lock, or
 *    while a live process holds it (the live session is the source). A live start of a
 *    conversation this process holds evicts it (M4).
 */
import type { HarnessLaunch } from '../../shared/harness-types'
import { AcpClient, type AcpSessionUpdateListener } from '../acp/AcpClient'
import { AcpConnection, type AcpSpawnOptions } from '../acp/AcpConnection'
import type {
  AcpInitializeResponse,
  AcpListSessionsResponse,
  AcpLoadSessionResponse,
  AcpNewSessionResponse
} from '../acp/acp-protocol'
import { harnessRevision, harnessUnavailableMessage, onHarnessChanged } from '../harness/resolve'
import type { MergedClaudeRules } from '../pi/permission-engine'
import { logger } from '../services/logger'
import { PERSISTED_SESSIONS_DIR } from '../services/persisted-sessions-dir'
import {
  AGY_EXIT_WAIT_MS,
  claimAgyConversation,
  settlesWithin,
  type AgyClaimRefusal,
  type AgyProcessHandle
} from './agy-activity'
import { agyDataDirs, agySpawnEnv, sameAgyDataDirs, type AgyDataDirs } from './agy-data-dirs'
import {
  AgyGate,
  type AgyGateLaunch,
  type AgyGateLive,
  type AgyGateOptions,
  type AgySessionGate
} from './agy-gate'
import { locateAgy, type AgyLocation } from './agy-locate'
import { AGY_ACP_ARGS } from './agy-session-config'

const LOG = 'AgyAux'

/** How long an idle process lingers for the next job. */
export const AUX_LINGER_MS = 15_000
/** After this a process takes no new job and ends after the running one. */
export const AUX_LIFETIME_MS = 180_000
/** Rule 4: each job's bound, from the moment it leaves the queue (spawn included). */
export const AGY_AUX_TIMEOUT_MS = { list: 30_000, load: 120_000, probe: 60_000 } as const
/** An ending process gets this long after stdin EOF before its tree is SIGKILLed (M4). */
export const AUX_EVICT_GRACE_MS = 2_000
/**
 * The longest a job may run whatever its caller asks (m-6): the lifetime cap drains after the
 * running job, so this is what bounds a process's life past {@link AUX_LIFETIME_MS}.
 */
export const AUX_MAX_JOB_MS = Math.max(...Object.values(AGY_AUX_TIMEOUT_MS))
/** `initialize` on a fresh process (the job's own timeout bounds it first). */
const AUX_INIT_TIMEOUT_MS = 60_000

/** What the gate answers every hook call of an auxiliary process. */
export const AGY_AUX_DENY_REASON = 'ClaudeUI history reader runs no tools'

/**
 * Rule 3: the updates a conversation may get outside its load window: none of them shows a turn
 * running (they follow a load, a new session or a config read; P-H4, cap 01).
 */
export const AUX_ALLOWED_UPDATES: ReadonlySet<string> = new Set([
  'available_commands_update',
  'usage_update',
  'session_info_update',
  'config_option_update',
  'current_mode_update'
])

/**
 * Rule 3: what a `session/load` replays (P-H1, cap 119): the user's text, thoughts, final-state
 * tool calls (no `tool_call_update`) and the answer. Allowed inside that conversation's window only.
 */
export const AUX_REPLAY_UPDATES: ReadonlySet<string> = new Set([
  'user_message_chunk',
  'agent_thought_chunk',
  'agent_message_chunk',
  'tool_call'
])

/** Why a job failed, for callers that treat some quietly. */
export type AgyAuxErrorKind =
  /** No agy: nothing was spawned. The message is `harnessUnavailableMessage('antigravity')`. */
  | 'not-installed'
  /** The deny-all gate could not start (no Node runtime, an unparsable `hooks.json`): nothing spawned. */
  | 'gate'
  /** agy could not start, did not answer `initialize`, or went away during the job. */
  | 'failed'
  /** A safety rule (2, 3, the gate's watch) killed the process. */
  | 'trip'
  /** Rule 4: the job ran out of time; the process was killed. */
  | 'timeout'
  /** The conversation is being deleted. */
  | 'deleting'
  /** A live session holds the conversation: read it from there. */
  | 'held-live'
  /** The process was ended under the job (a live session took a conversation over, a harness change). */
  | 'evicted'
  /** The host is shut down, or the job is already over. */
  | 'stopped'
  /** A ride-only job found no process up: nothing was spawned. */
  | 'cold'

export class AgyAuxError extends Error {
  constructor(
    readonly kind: AgyAuxErrorKind,
    message: string
  ) {
    super(message)
    this.name = 'AgyAuxError'
  }
}

/**
 * What a job may ask of agy (rule 1, enforced by type: m8). Every call runs on this job's process
 * only while the job runs; afterwards it rejects.
 */
export interface AgyAuxJobApi {
  /** What agy said at `initialize` on this process. */
  readonly init: AcpInitializeResponse
  /** `session/list` (global; `cursor` for a further page). */
  listSessions(params?: { cursor?: string }): Promise<AcpListSessionsResponse>
  /**
   * `session/load` of `sessionId` in the neutral cwd (M5), replaying the conversation as
   * `session/update`s before it resolves. Refused (`AgyAuxError`) under a delete lock
   * (`deleting`) or while a live session holds it (`held-live`). Never followed by a close.
   */
  loadSession(sessionId: string): Promise<AcpLoadSessionResponse>
  /** `session/new` in the neutral cwd (the account and model probe). Leaves a hidden conversation (P-M2). */
  newSession(): Promise<AcpNewSessionResponse>
  /** This job's view of `session/update`s; dropped when the job ends or the process is killed. */
  onSessionUpdate(listener: AcpSessionUpdateListener): () => void
}

export interface AgyAuxRunOptions {
  /** Named in logs and errors ("list", "load <id>"). */
  label: string
  /** Rule 4 (see {@link AGY_AUX_TIMEOUT_MS}). */
  timeoutMs: number
  /**
   * Run only on a process that is already up: never spawn one (every spawn starts the user's
   * MCP servers, P-X3). Without one the job fails `cold` and nothing is started.
   */
  rideOnly?: boolean
}

/** Test seams; production passes none. */
export interface AgyAuxHostDeps {
  locate?: () => AgyLocation | null
  connect?: (launch: HarnessLaunch, opts: AcpSpawnOptions) => Promise<AcpConnection>
  createGate?: (opts: AgyGateOptions) => AgySessionGate
  dataDirs?: () => AgyDataDirs
  /** The neutral cwd of every spawn, load and new session; default `PERSISTED_SESSIONS_DIR`. */
  cwd?: string
  lingerMs?: number
  lifetimeMs?: number
  evictGraceMs?: number
  exitWaitMs?: number
  /**
   * The binary agy resolves to now (`harnessRevision('antigravity')`): a harness change event
   * ends the reader only when this moved (a detection run rings for every harness).
   */
  revision?: () => string
}

/** A tool call's states a replay carries (P-H1: only the final one). */
const FINAL_TOOL_STATUSES: ReadonlySet<unknown> = new Set(['completed', 'failed'])

/**
 * Rule 3 for one `session/update`: why it shows a process that may be running a turn, or
 * undefined when it is allowed. `windows` holds the conversations whose load is in flight;
 * `status` is a tool call's (`tool_call`, `tool_call_update`).
 *
 * - A conversation this process never opened: always a trip.
 * - Outside its load window: only {@link AUX_ALLOWED_UPDATES}.
 * - Inside it: a `tool_call_update` whose status is not final trips (a replay carries no update,
 *   P-H1). A `tool_call` passes whatever its status (R2-1: an interrupted call may replay
 *   unfinished; a real one reaches the deny-all gate first, m-3), and so does any other kind
 *   (m-8); the caller logs them.
 */
export function auxUpdateProblem(
  sessionId: string,
  kind: string,
  known: Pick<ReadonlySet<string>, 'has'>,
  windows: Pick<ReadonlySet<string>, 'has'>,
  status?: unknown
): string | undefined {
  if (!known.has(sessionId)) {
    return `agy sent ${kind} for conversation ${sessionId}, which this reader never opened`
  }
  if (AUX_ALLOWED_UPDATES.has(kind)) return undefined
  if (windows.has(sessionId)) {
    // A replay never carries an update (P-H1): one still running is a tool at work (R2-1).
    if (kind === 'tool_call_update' && !FINAL_TOOL_STATUSES.has(status)) {
      return `agy sent ${kind} (${String(status ?? 'no status')}) for conversation ${sessionId} during its history replay: a tool may be running`
    }
    // A replayed `tool_call` without a final status (a call cut off when its process died, as
    // ClaudeUI's own trips leave them) passes: a real call reaches the deny-all gate first,
    // which trips (m-3). The caller logs it.
    return undefined
  }
  return `agy sent ${kind} for conversation ${sessionId} outside its history replay: a turn may be running`
}

/** The tool a hook payload names, for a log line (bounded). */
function hookToolName(payload: unknown): string {
  const name = (payload as { toolCall?: { name?: unknown } } | null)?.toolCall?.name
  return typeof name === 'string' && name !== '' ? name.slice(0, 80) : 'a tool'
}

const AUX_GATE_LIVE: AgyGateLive = {
  mode: 'plan',
  agyAuto: false,
  agyMode: null,
  rootConversationId: null,
  hostedReady: false,
  nonUserInput: false,
  mcpServers: []
}
const NO_RULES: MergedClaudeRules = {
  allow: [],
  deny: [],
  ask: [],
  additionalDirectories: [],
  defaultMode: undefined
}
const NO_ALLOWS: ReadonlySet<string> = new Set()

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function refusal(reason: AgyClaimRefusal, sessionId: string): AgyAuxError {
  return reason === 'deleting'
    ? new AgyAuxError('deleting', `Antigravity conversation ${sessionId} is being deleted`)
    : new AgyAuxError(
        'held-live',
        `Antigravity conversation ${sessionId} is open in a live session; it is read from there`
      )
}

interface AuxProcess {
  readonly id: number
  readonly conn: AcpConnection
  readonly client: AcpClient
  readonly gate: AgySessionGate
  readonly dirs: AgyDataDirs
  readonly launchKey: string
  handle: AgyProcessHandle
  init: AcpInitializeResponse | null
  /** Conversations this process loaded or created: a frame for any other trips (rule 3). */
  readonly known: Set<string>
  /** Conversations whose `session/load` is in flight (a count per id). */
  readonly windows: Map<string, number>
  /** Replay kinds outside the known vocabulary already logged (m-8: once each). */
  readonly oddKinds: Set<string>
  /** Lifetime cap reached: no new job; ends after the running one. */
  draining: boolean
  /** Unusable: ended, ending, killed or closed. */
  dead: boolean
  /** Its tree was SIGKILLed. */
  killed: boolean
  /** Why it became unusable (thrown by the job API from then on). */
  failure: AgyAuxError | null
  /** Rejects with {@link failure}; the running job races it. */
  readonly failed: Promise<never>
  rejectFailed: (err: AgyAuxError) => void
  lifetimeTimer: ReturnType<typeof setTimeout> | null
  /** The end in progress: true once the process has exited within its bound. */
  ending: Promise<boolean> | null
}

interface JobContext {
  readonly label: string
  readonly rideOnly: boolean
  /** The job is over (settled, timed out): its API refuses. */
  over: boolean
  proc: AuxProcess | null
  /** Run when the job ends: its update listeners go, its load windows close (m-4). */
  readonly cleanups: Array<() => void>
  /** Aborted when the job ends: a request it left in flight is abandoned (m-4). */
  readonly abort: AbortController
}

interface QueuedJob {
  job: (api: AgyAuxJobApi) => Promise<unknown>
  opts: AgyAuxRunOptions
  resolve: (value: unknown) => void
  reject: (err: unknown) => void
}

export class AgyAuxHost {
  private readonly locate: () => AgyLocation | null
  private readonly connect: (launch: HarnessLaunch, opts: AcpSpawnOptions) => Promise<AcpConnection>
  private readonly createGate: (opts: AgyGateOptions) => AgySessionGate
  private readonly dataDirs: () => AgyDataDirs
  private readonly cwd: string
  private readonly lingerMs: number
  private readonly lifetimeMs: number
  private readonly evictGraceMs: number
  private readonly exitWaitMs: number
  private readonly revision: () => string

  private current: AuxProcess | null = null
  /** The process the running job uses. */
  private runningOn: AuxProcess | null = null
  private readonly queue: QueuedJob[] = []
  private busy = false
  private lingerTimer: ReturnType<typeof setTimeout> | null = null
  private stopped = false
  private unsubscribe: (() => void) | null = null
  private seq = 0
  /** Processes ending: none is spawned until they have exited (m-5: one process at a time). */
  private readonly ending = new Set<AuxProcess>()
  /** Fails the running job at once (core stop), wherever it is: the gate start, the spawn, agy. */
  private haltRunning: ((err: AgyAuxError) => void) | null = null

  constructor(deps: AgyAuxHostDeps = {}) {
    this.locate = deps.locate ?? locateAgy
    this.connect = deps.connect ?? ((launch, opts) => AcpConnection.spawn(launch, opts))
    this.createGate = deps.createGate ?? ((opts) => new AgyGate(opts))
    this.dataDirs = deps.dataDirs ?? (() => agyDataDirs())
    this.cwd = deps.cwd ?? PERSISTED_SESSIONS_DIR
    this.lingerMs = deps.lingerMs ?? AUX_LINGER_MS
    this.lifetimeMs = deps.lifetimeMs ?? AUX_LIFETIME_MS
    this.evictGraceMs = deps.evictGraceMs ?? AUX_EVICT_GRACE_MS
    this.exitWaitMs = deps.exitWaitMs ?? AGY_EXIT_WAIT_MS
    this.revision = deps.revision ?? (() => harnessRevision('antigravity'))
  }

  /** At boot: a harness change (install, update, selection) ends the process at once. Idempotent. */
  start(): void {
    if (this.unsubscribe || this.stopped) return
    // A detection run rings for every harness whether or not anything changed (boot's, a few
    // seconds in): only a moved revision ends the reader, as `catalog-invalidation.ts` does.
    let last = this.revision()
    this.unsubscribe = onHarnessChanged((id) => {
      if (id !== 'antigravity') return
      const now = this.revision()
      if (now === last) return
      last = now
      if (this.current) void this.retire(this.current, 'the Antigravity install changed')
    })
  }

  /** Core stop: refuse every job from now on and end the process (EOF; SIGKILL after the grace). */
  stop(): void {
    if (this.stopped) return
    this.stopped = true
    this.unsubscribe?.()
    this.unsubscribe = null
    this.clearLinger()
    for (const queued of this.queue.splice(0)) {
      queued.reject(
        new AgyAuxError('stopped', "ClaudeUI's Antigravity history reader is shut down")
      )
    }
    // A job still starting its gate or agy fails now; what it starts afterwards is killed (its
    // continuation sees `stopped`).
    this.haltRunning?.(
      new AgyAuxError('stopped', "ClaudeUI's Antigravity history reader is shut down")
    )
    if (this.current) void this.retire(this.current, 'ClaudeUI is shutting down', 'stopped')
  }

  /** End the current process now, if any, and wait for its exit. The host stays usable. */
  async dispose(): Promise<void> {
    const proc = this.current
    if (proc) await this.retire(proc, 'disposed')
  }

  /** A process is up and would serve the next job without a spawn. */
  isWarm(): boolean {
    const proc = this.current
    if (this.stopped || !proc || proc.dead || proc.draining || !proc.init) return false
    try {
      return sameAgyDataDirs(proc.dirs, this.dataDirs())
    } catch {
      return false
    }
  }

  /**
   * Queue `job` (FIFO, one at a time) on the auxiliary process, spawning it if needed. Rejects
   * with {@link AgyAuxError} for the host's own failures; an agy error answer (`AcpRpcError`,
   * e.g. -32000 signed out, -32002 unknown) is the job's to handle and passes through.
   */
  run<T>(job: (api: AgyAuxJobApi) => Promise<T>, opts: AgyAuxRunOptions): Promise<T> {
    // Rule 4 needs a real bound (m-6): Node would turn a non-finite delay into 1 ms.
    if (!Number.isFinite(opts.timeoutMs) || opts.timeoutMs <= 0) {
      return Promise.reject(
        new RangeError(
          `An Antigravity history job needs a finite, positive timeout (got ${String(opts.timeoutMs)})`
        )
      )
    }
    if (this.stopped) {
      return Promise.reject(
        new AgyAuxError('stopped', "ClaudeUI's Antigravity history reader is shut down")
      )
    }
    return new Promise<T>((resolve, reject) => {
      this.queue.push({
        job,
        opts,
        resolve: resolve as (value: unknown) => void,
        reject
      })
      this.clearLinger()
      void this.pump()
    })
  }

  // ---------------------------------------------------------------------------
  // The queue
  // ---------------------------------------------------------------------------

  private async pump(): Promise<void> {
    if (this.busy) return
    this.busy = true
    try {
      while (this.queue.length > 0 && !this.stopped) await this.execute(this.queue.shift()!)
    } finally {
      this.busy = false
      this.armLinger()
    }
  }

  private async execute(entry: QueuedJob): Promise<void> {
    const { label } = entry.opts
    // m-6: no caller keeps a process past its lifetime cap for longer than the longest job.
    const timeoutMs = Math.min(entry.opts.timeoutMs, AUX_MAX_JOB_MS)
    const ctx: JobContext = {
      label,
      rideOnly: entry.opts.rideOnly === true,
      over: false,
      proc: null,
      cleanups: [],
      abort: new AbortController()
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(
          new AgyAuxError(
            'timeout',
            `Antigravity's history reader did not finish "${label}" within ${Math.round(timeoutMs / 1000)} s`
          )
        )
        ctx.over = true
        if (ctx.proc) this.trip(ctx.proc, `"${label}" ran out of time`)
      }, timeoutMs)
    })
    const halted = new Promise<never>((_, reject) => {
      this.haltRunning = (err) => {
        ctx.over = true
        reject(err)
      }
    })
    const work = (async (): Promise<unknown> => {
      const proc = await this.acquire(ctx)
      ctx.proc = proc
      this.runningOn = proc
      return Promise.race([entry.job(this.jobApi(proc, ctx)), proc.failed])
    })()
    try {
      entry.resolve(await Promise.race([work, timedOut, halted]))
    } catch (err) {
      entry.reject(err)
    } finally {
      clearTimeout(timer)
      this.haltRunning = null
      ctx.over = true
      // m-4: nothing of the job outlives it: a request it did not await is abandoned and its
      // load window closed, so later replay frames for that conversation trip.
      ctx.abort.abort()
      for (const off of ctx.cleanups.splice(0)) off()
      const proc = ctx.proc
      if (proc && this.runningOn === proc) this.runningOn = null
      // The lifetime cap: drained, so it ends now that its job is done.
      if (proc && proc.draining && !proc.dead) void this.retire(proc, 'it reached its lifetime cap')
    }
  }

  private armLinger(): void {
    this.clearLinger()
    const proc = this.current
    if (!proc || this.stopped) return
    this.lingerTimer = setTimeout(() => {
      this.lingerTimer = null
      if (this.current === proc && !this.busy) void this.retire(proc, 'idle')
    }, this.lingerMs)
    this.lingerTimer.unref?.()
  }

  private clearLinger(): void {
    if (!this.lingerTimer) return
    clearTimeout(this.lingerTimer)
    this.lingerTimer = null
  }

  // ---------------------------------------------------------------------------
  // The process
  // ---------------------------------------------------------------------------

  /** The process for the next job: the current one when it still fits, else a new one. */
  private async acquire(ctx: JobContext): Promise<AuxProcess> {
    if (this.stopped) {
      throw new AgyAuxError('stopped', "ClaudeUI's Antigravity history reader is shut down")
    }
    const location = this.locate()
    if (!location) {
      if (this.current) await this.retire(this.current, 'Antigravity is no longer installed')
      throw new AgyAuxError('not-installed', harnessUnavailableMessage('antigravity'))
    }
    let dirs: AgyDataDirs
    try {
      dirs = this.dataDirs()
    } catch (err) {
      throw new AgyAuxError('failed', errorMessage(err))
    }
    const current = this.current
    // One process at a time: an old one is gone before a new one opens anything.
    if (current) {
      const stale = current.draining
        ? 'it reached its lifetime cap'
        : !sameAgyDataDirs(current.dirs, dirs)
          ? 'the Antigravity data folder changed'
          : current.launchKey !== JSON.stringify(location.launch)
            ? 'the Antigravity install changed'
            : undefined
      if (stale !== undefined) {
        await this.retire(current, stale)
      } else {
        // agy runs no hook at all once hooks.json stops carrying the entry: checked per job.
        const problem = current.gate.verify()
        if (problem === undefined) return current
        this.trip(current, problem)
        await current.ending
      }
    }
    if (ctx.rideOnly) {
      throw new AgyAuxError('cold', `No Antigravity history reader is running for "${ctx.label}"`)
    }
    return this.spawn(location, dirs, ctx)
  }

  private async spawn(
    location: AgyLocation,
    dirs: AgyDataDirs,
    ctx: JobContext
  ): Promise<AuxProcess> {
    // m-5: one process at a time. One still ending (linger, evict, harness change) has exited
    // first; each end is bounded (the grace, then SIGKILL and its wait).
    if (this.ending.size > 0) await Promise.all([...this.ending].map((p) => p.ending))
    // A job that ran out of time while waiting for an old process starts nothing.
    if (ctx.over || this.stopped) throw this.overError(ctx)
    let proc: AuxProcess | null = null
    let earlyTrip: string | null = null
    const stopFor = (reason: string, deferKill: boolean): void => {
      if (proc) this.trip(proc, reason, { deferKill })
      else earlyTrip ??= reason
    }
    const gate = this.createGate({
      cwd: this.cwd,
      geminiDir: dirs.geminiDir,
      passGeminiDir: dirs.passGeminiDir,
      live: () => AUX_GATE_LIVE,
      onTrip: (reason) => stopFor(reason, false),
      rules: () => NO_RULES,
      sessionAllows: NO_ALLOWS,
      // m-3: a hook call here is the earliest proof that a turn runs in a reader. Denied, then
      // the process goes (on the next macrotask, after the answer is written).
      decide: (payload) => {
        stopFor(
          `agy asked ClaudeUI's permission gate about ${hookToolName(payload)}: a turn is running in the history reader`,
          true
        )
        return { decision: 'deny', reason: AGY_AUX_DENY_REASON }
      }
    })
    let launch: AgyGateLaunch
    try {
      launch = await gate.start()
    } catch (err) {
      gate.dispose()
      throw new AgyAuxError(
        'gate',
        `ClaudeUI cannot read Antigravity conversations because its permission gate is unavailable: ${errorMessage(err)}`
      )
    }
    if (ctx.over || this.stopped) {
      gate.dispose()
      throw this.overError(ctx)
    }
    let conn: AcpConnection
    try {
      conn = await this.connect(location.launch, {
        args: [...AGY_ACP_ARGS, ...launch.args],
        cwd: this.cwd,
        env: agySpawnEnv(launch.env),
        detached: true
      })
    } catch (err) {
      gate.dispose()
      throw new AgyAuxError('failed', `Antigravity could not start: ${errorMessage(err)}`)
    }
    const made = this.makeProcess(conn, gate, dirs, location)
    proc = made
    ctx.proc = made
    if (earlyTrip !== null) this.trip(made, earlyTrip)
    if (ctx.over || this.stopped || made.dead) {
      this.trip(made, 'its job ended while agy started')
      throw made.failure ?? this.overError(ctx)
    }
    this.current = made
    try {
      made.init = await Promise.race([
        made.client.initialize({ timeoutMs: AUX_INIT_TIMEOUT_MS }),
        made.failed
      ])
    } catch (err) {
      if (!made.dead) void this.retire(made, `initialize failed: ${errorMessage(err)}`, 'failed')
      throw err instanceof AgyAuxError
        ? err
        : new AgyAuxError('failed', `Antigravity did not start: ${errorMessage(err)}`)
    }
    made.lifetimeTimer = setTimeout(() => {
      made.lifetimeTimer = null
      if (made.dead) return
      made.draining = true
      if (this.runningOn !== made) void this.retire(made, 'it reached its lifetime cap')
    }, this.lifetimeMs)
    made.lifetimeTimer.unref?.()
    logger.info(LOG, `history reader #${made.id} started (pid ${conn.pid ?? '?'})`)
    return made
  }

  private makeProcess(
    conn: AcpConnection,
    gate: AgySessionGate,
    dirs: AgyDataDirs,
    location: AgyLocation
  ): AuxProcess {
    let rejectFailed: (err: AgyAuxError) => void = () => {}
    const failed = new Promise<never>((_, reject) => {
      rejectFailed = reject
    })
    // Raced by jobs; never an unhandled rejection when none runs.
    failed.catch(() => {})
    const proc: AuxProcess = {
      id: ++this.seq,
      conn,
      client: new AcpClient(conn),
      gate,
      dirs,
      launchKey: JSON.stringify(location.launch),
      handle: null as unknown as AgyProcessHandle,
      init: null,
      known: new Set(),
      windows: new Map(),
      oddKinds: new Set(),
      draining: false,
      dead: false,
      killed: false,
      failure: null,
      failed,
      rejectFailed,
      lifetimeTimer: null,
      ending: null
    }
    proc.handle = {
      kind: 'aux',
      exited: conn.exited,
      // m-2: a delete stopping the reader is not a safety event: the job fails `evicted`.
      killTree: () =>
        this.kill(
          proc,
          new AgyAuxError(
            'evicted',
            "Antigravity's history reader was stopped: a conversation it held is being deleted"
          ),
          'info'
        ),
      end: () => void this.retire(proc, 'a conversation it held is being deleted'),
      evict: () => this.retire(proc, 'a live Antigravity session opened a conversation it held')
    }
    const { client } = proc
    // Rule 2: never a card, never a tool. Answered first, then the tree goes.
    client.onPermissionRequest(async (request) => {
      const id = request?.toolCall?.toolCallId ?? '?'
      this.trip(proc, `agy asked permission for a tool call (${id})`, { deferKill: true })
      return { outcome: 'cancelled' }
    })
    // Rule 3, ahead of every job's listener (registered first).
    client.onSessionUpdate((sessionId, update) => {
      if (proc.killed) return
      const kind = update.sessionUpdate
      const status = (update as { status?: unknown }).status
      const problem = auxUpdateProblem(sessionId, kind, proc.known, proc.windows, status)
      if (problem) {
        this.trip(proc, problem)
        return
      }
      if (
        kind === 'tool_call' &&
        !FINAL_TOOL_STATUSES.has((update as { status?: unknown }).status)
      ) {
        logger.info(
          LOG,
          `history reader #${proc.id}: a replay carried an unfinished tool_call (${String(
            (update as { status?: unknown }).status ?? 'no status'
          )}); ignored`
        )
      }
      if (!AUX_ALLOWED_UPDATES.has(kind) && !AUX_REPLAY_UPDATES.has(kind)) {
        // m-8: tolerated inside a load window; logged once per kind, for the bump checklist.
        if (!proc.oddKinds.has(kind)) {
          proc.oddKinds.add(kind)
          logger.warn(LOG, `history reader #${proc.id}: a replay carried ${kind}; ignored`)
        }
      }
    })
    conn.onClose((info) => {
      gate.dispose()
      this.clearLifetime(proc)
      if (proc.dead) return
      const message = info.disposed
        ? 'its connection was disposed'
        : `agy exited (code ${info.exitCode}, signal ${info.signal})`
      logger.warn(LOG, `history reader #${proc.id} closed: ${message}`)
      this.condemn(
        proc,
        new AgyAuxError('failed', `Antigravity's history reader stopped: ${message}`)
      )
    })
    return proc
  }

  /** The job API of one job on one process (m8: list, load, new, updates; nothing else). */
  private jobApi(proc: AuxProcess, ctx: JobContext): AgyAuxJobApi {
    const usable = (): void => {
      if (proc.dead) throw proc.failure ?? new AgyAuxError('failed', 'the history reader is gone')
      if (ctx.over) throw this.overError(ctx)
    }
    if (!proc.init) throw new AgyAuxError('failed', 'the history reader did not start')
    const api: AgyAuxJobApi = {
      init: proc.init,
      listSessions: async (params = {}) => {
        usable()
        return proc.client.listSessions(
          typeof params.cursor === 'string' && params.cursor !== ''
            ? { cursor: params.cursor }
            : {},
          { signal: ctx.abort.signal }
        )
      },
      loadSession: async (sessionId) => {
        usable()
        if (typeof sessionId !== 'string' || sessionId === '') {
          throw new AgyAuxError('failed', 'a history load needs a conversation id')
        }
        const claim = claimAgyConversation(sessionId, proc.handle)
        if ('refused' in claim) throw refusal(claim.refused, sessionId)
        proc.known.add(sessionId)
        this.openWindow(proc, sessionId)
        let open = true
        const close = (): void => {
          if (!open) return
          open = false
          this.closeWindow(proc, sessionId)
        }
        // m-4: the window never outlives the job, awaited or not.
        ctx.cleanups.push(close)
        try {
          return await proc.client.loadSession(
            { sessionId, cwd: this.cwd, mcpServers: [] },
            // Rule 3: the window closes as the response frame is read, before the next frame.
            { onResponseFrame: close, signal: ctx.abort.signal }
          )
        } finally {
          close()
        }
      },
      newSession: async () => {
        usable()
        return proc.client.newSession(
          { cwd: this.cwd, mcpServers: [] },
          {
            // Its trailing updates follow in the same chunk: known before they are read.
            onResponseFrame: (frame) => {
              if ('result' in frame) this.learnCreated(proc, frame.result)
            },
            signal: ctx.abort.signal
          }
        )
      },
      onSessionUpdate: (listener) => {
        // After its job (or its process) ended nothing would ever remove it: not attached.
        if (ctx.over || proc.dead) return () => {}
        const off = proc.client.onSessionUpdate((sessionId, update, notification) => {
          if (proc.dead || ctx.over) return
          listener(sessionId, update, notification)
        })
        ctx.cleanups.push(off)
        return off
      }
    }
    return Object.freeze(api)
  }

  private openWindow(proc: AuxProcess, sessionId: string): void {
    proc.windows.set(sessionId, (proc.windows.get(sessionId) ?? 0) + 1)
  }

  private closeWindow(proc: AuxProcess, sessionId: string): void {
    const count = (proc.windows.get(sessionId) ?? 0) - 1
    if (count > 0) proc.windows.set(sessionId, count)
    else proc.windows.delete(sessionId)
  }

  private learnCreated(proc: AuxProcess, result: unknown): void {
    const sessionId = (result as { sessionId?: unknown } | null)?.sessionId
    if (typeof sessionId !== 'string' || sessionId === '') return
    proc.known.add(sessionId)
    claimAgyConversation(sessionId, proc.handle)
  }

  /** Unusable from now on: the running job fails with `err`. */
  private condemn(proc: AuxProcess, err: AgyAuxError): void {
    if (proc.dead) return
    proc.dead = true
    proc.failure = err
    if (this.current === proc) this.current = null
    this.clearLifetime(proc)
    proc.rejectFailed(err)
  }

  /**
   * A safety rule fired: the process tree is SIGKILLed (no grace) and the running job fails
   * `trip`. `deferKill` answers an agent request first (rules 2, m-3) and kills on the next
   * macrotask.
   */
  private trip(proc: AuxProcess, reason: string, opts: { deferKill?: boolean } = {}): void {
    this.kill(
      proc,
      new AgyAuxError('trip', `ClaudeUI stopped its Antigravity history reader: ${reason}`),
      'warn',
      opts
    )
  }

  /** SIGKILL the process tree now (`AcpConnection.killTree`); the running job fails with `err`. */
  private kill(
    proc: AuxProcess,
    err: AgyAuxError,
    level: 'warn' | 'info',
    opts: { deferKill?: boolean } = {}
  ): void {
    if (proc.killed) return
    proc.killed = true
    logger[level](LOG, `history reader #${proc.id} killed: ${err.message}`)
    this.condemn(proc, err)
    // Deferred, the answer being given (a permission request's, a hook call's deny) is written
    // before the gate's listener and agy go.
    const kill = (): void => {
      proc.gate.dispose()
      void proc.conn.killTree()
    }
    if (opts.deferKill) setTimeout(kill, 0)
    else kill()
    if (!proc.ending) this.track(proc, settlesWithin(proc.conn.exited, this.exitWaitMs))
  }

  /**
   * End a process the one way an agy process ends (`AcpConnection.dispose`: its tree read, stdin
   * EOF, SIGKILL of agy, its group and its tree after the grace), then wait for the exit
   * (bounded). Resolves true once it exited. A job running on it fails with `kind`.
   */
  private retire(
    proc: AuxProcess,
    reason: string,
    kind: AgyAuxErrorKind = 'evicted'
  ): Promise<boolean> {
    if (proc.ending) return proc.ending
    this.condemn(proc, new AgyAuxError(kind, `Antigravity's history reader was stopped: ${reason}`))
    logger.info(LOG, `history reader #${proc.id} ends: ${reason}`)
    const { conn } = proc
    void conn.dispose(this.evictGraceMs)
    return this.track(
      proc,
      settlesWithin(conn.exited, this.evictGraceMs + this.exitWaitMs).then((exited) => {
        if (!exited) logger.error(LOG, `history reader #${proc.id} did not exit after SIGKILL`)
        return exited
      })
    )
  }

  /** Record `proc`'s end, so no new process starts before it has exited (m-5). */
  private track(proc: AuxProcess, ending: Promise<boolean>): Promise<boolean> {
    proc.ending = ending
    this.ending.add(proc)
    void ending.then(() => this.ending.delete(proc))
    return ending
  }

  private clearLifetime(proc: AuxProcess): void {
    if (!proc.lifetimeTimer) return
    clearTimeout(proc.lifetimeTimer)
    proc.lifetimeTimer = null
  }

  private overError(ctx: JobContext): AgyAuxError {
    return this.stopped
      ? new AgyAuxError('stopped', "ClaudeUI's Antigravity history reader is shut down")
      : new AgyAuxError('stopped', `The Antigravity history job "${ctx.label}" is over`)
  }
}

/** The process-wide host; started at boot and stopped by core stop (`core-services.ts`). */
export const agyAuxHost = new AgyAuxHost()
