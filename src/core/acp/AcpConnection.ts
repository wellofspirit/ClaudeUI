/**
 * AcpConnection — JSON-RPC 2.0 over an ACP agent's stdio (the Agent Client Protocol's `stdio`
 * transport). Engine-agnostic: framing, id correlation, cancellation and the process lifecycle,
 * nothing about sessions. The typed ACP calls are `AcpClient` on top.
 *
 * Framing (ACP "Transports", and the rules PiRpcClient verified for pi): one message per line.
 * Split stdout on `\n` ONLY and strip a trailing `\r`; never Node `readline`, which also splits on
 * U+2028/U+2029, legal inside JSON strings. A line can be megabytes (a tool call carrying a whole
 * file), so a partial line is buffered as pieces and joined once, never re-scanned per chunk. A
 * line that is not a JSON object is logged and skipped. stderr is free-form log text: a tail is
 * kept for the close diagnostic and never parsed.
 *
 * The framing/correlation core runs over any pair of streams (`new AcpConnection(streams)`), so it
 * is unit-testable without a process; `AcpConnection.spawn` adds the child process around it.
 *
 * Both sides send requests. Ours carry numeric ids from 1; the agent's may be numbers or strings
 * (agy sends "1", "2", …) and are echoed back verbatim.
 */
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import { logger } from '../services/logger'
import { killProcessTree } from '../services/process-tree'
import {
  killVerified,
  mergeSnapshots,
  readProcessTable,
  stopProcess,
  treeFromTable,
  type ProcRow,
  type TreeSnapshot
} from './kill-tree'
import { toLaunch, withLaunch, type HarnessLaunch } from '../harness/launch'
import {
  ACP_ERROR_CODES,
  ACP_PROTOCOL_METHODS,
  type AcpJsonRpcNotification,
  type AcpJsonRpcRequest,
  type AcpJsonRpcResponse,
  type AcpRequestId,
  type AcpRpcErrorShape
} from './acp-protocol'

const LOG = 'AcpConnection'

/** How much of the agent's stderr is kept for the close diagnostic. */
const STDERR_TAIL_CHARS = 4_000
/** The diagnostic quotes at most this many of the last stderr lines, capped at DIAGNOSTIC_MAX_CHARS. */
const DIAGNOSTIC_LINES = 3
const DIAGNOSTIC_MAX_CHARS = 500
/**
 * Once stdout ends or the process exits, the other of the two (and stderr's last chunk) usually
 * follows within milliseconds: 'exit' can fire before the last stdout line (a response!) or the
 * stderr text explaining the death has been delivered. The close waits for all three, at most
 * this long, so pending requests are rejected with what the agent said as it died.
 */
const CLOSE_FLUSH_GRACE_MS = 250
/**
 * How long dispose() waits for the agent to exit on its own after stdin EOF before SIGKILLing it
 * and its tree. agy shuts down on EOF (P-D7: a clean exit takes under 20 ms).
 */
export const ACP_DISPOSE_GRACE_MS = 2_000
/** Node clamps a larger (or non-finite) delay to 1 ms; such a timeoutMs means "no timeout" here. */
const MAX_TIMER_MS = 2 ** 31 - 1

/** The agent side of the pipe pair, named from the client's point of view. */
export interface AcpStreams {
  /** The agent's stdout: frames in. */
  readable: Readable
  /** The agent's stdin: frames out. */
  writable: Writable
  /** The agent's stderr: log text, kept as a tail. */
  stderr?: Readable | null
}

export interface AcpSpawnOptions {
  args: string[]
  cwd: string
  /**
   * Laid over `process.env`. A key set to `undefined` is removed from the agent's environment
   * (an inherited variable the agent must not see).
   */
  env?: NodeJS.ProcessEnv
  /**
   * POSIX: start the agent as the leader of a process group of its own, so {@link
   * AcpConnection.killTree} reaches everything it started. The normal close is unchanged (stdin
   * EOF, then a kill after the grace). Ignored on Windows.
   */
  detached?: boolean
}

export interface AcpRequestOptions {
  /**
   * No default: a prompt can run for hours. Pass one where a stalled agent must not hang the
   * caller. A non-finite value, or one above 2^31-1 ms, also means no timeout.
   */
  timeoutMs?: number
  /** Aborting sends `$/cancel_request` and rejects with {@link AcpAbortError}. */
  signal?: AbortSignal
  /**
   * Called synchronously when the agent's response frame is read (a result or an error), before
   * any later frame is delivered: the returned promise settles only after the rest of the chunk
   * has been dispatched, too late for bookkeeping that must not lag the stream (a window that
   * closes with the response). Not called on a timeout, an abort or a close.
   */
  onResponseFrame?: (response: AcpResponseFrame) => void
}

/** What {@link AcpRequestOptions.onResponseFrame} is told. */
export type AcpResponseFrame = { result: unknown } | { error: AcpRpcError }

/** The process behind a connection has exited (`exit`), or there never was one. */
export interface AcpProcessExit {
  exitCode: number | null
  signal: NodeJS.Signals | null
}

export interface AcpIncomingRequestContext {
  id: AcpRequestId
  /** Aborted when the agent sends `$/cancel_request` for this request, or the connection closes. */
  signal: AbortSignal
}

/**
 * Answers one agent → client request. The resolved value is the `result` (`undefined` is sent as
 * `{}`: every ACP response type is an object). A thrown {@link AcpRpcError} becomes that error
 * response; any other throw becomes -32603 with its message.
 */
export type AcpRequestHandler = (
  params: unknown,
  ctx: AcpIncomingRequestContext
) => unknown | Promise<unknown>

export type AcpNotificationListener = (method: string, params: unknown) => void

/** The facts of a closed connection. */
export interface AcpCloseInfo {
  /** Null when the process has not been seen to exit (or there is no process). */
  exitCode: number | null
  signal: NodeJS.Signals | null
  /** The last few KB of the agent's stderr, raw. */
  stderrTail: string
  /** True when {@link AcpConnection.dispose} was called before the close settled. */
  disposed: boolean
}

/** An error response from the agent, or one a request handler throws to answer with. */
export class AcpRpcError extends Error {
  readonly code: number
  readonly data?: unknown

  constructor(code: number, message: string, data?: unknown) {
    super(message)
    this.name = 'AcpRpcError'
    this.code = code
    if (data !== undefined) this.data = data
  }

  toShape(): AcpRpcErrorShape {
    return {
      code: this.code,
      message: this.message,
      ...(this.data !== undefined ? { data: this.data } : {})
    }
  }
}

export class AcpTimeoutError extends Error {
  constructor(
    readonly method: string,
    readonly id: number,
    readonly timeoutMs: number
  ) {
    super(`ACP request "${method}" (id=${id}) timed out after ${timeoutMs}ms`)
    this.name = 'AcpTimeoutError'
  }
}

/** Named `AbortError`, like the platform's, so generic abort checks recognise it. */
export class AcpAbortError extends Error {
  constructor(
    readonly method: string,
    /** Null when the signal was already aborted and nothing was sent. */
    readonly id: number | null
  ) {
    super(`ACP request "${method}" was aborted`)
    this.name = 'AbortError'
  }
}

export class AcpConnectionClosedError extends Error {
  readonly exitCode: number | null
  readonly signal: NodeJS.Signals | null
  readonly stderrTail: string
  readonly disposed: boolean

  constructor(info: AcpCloseInfo) {
    super(closedMessage(info))
    this.name = 'AcpConnectionClosedError'
    this.exitCode = info.exitCode
    this.signal = info.signal
    this.stderrTail = info.stderrTail
    this.disposed = info.disposed
  }
}

function closedMessage(info: AcpCloseInfo): string {
  if (info.disposed) return 'ACP connection disposed'
  const diagnostic = stderrDiagnostic(info.stderrTail)
  return (
    `ACP agent closed the connection (exit code=${info.exitCode}, signal=${info.signal})` +
    (diagnostic ? `: ${diagnostic}` : '')
  )
}

/** The last few meaningful stderr lines (ANSI colours stripped), as one line. */
function stderrDiagnostic(tail: string): string {
  const lines = tail
    // eslint-disable-next-line no-control-regex -- ANSI colour escapes
    .replace(/\u001b\[[0-9;]*m/g, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  return lines.slice(-DIAGNOSTIC_LINES).join(' | ').slice(-DIAGNOSTIC_MAX_CHARS)
}

interface PendingRequest {
  method: string
  resolve: (result: unknown) => void
  reject: (err: Error) => void
  /** Clears the timeout and the abort listener. */
  cleanup: () => void
  onFrame?: (response: AcpResponseFrame) => void
}

/**
 * How {@link AcpConnection.spawn} starts an agent: `launch` composed with the site's arguments and
 * environment (`withLaunch`), `opts.env` laid over `baseEnv`, and every key whose value is
 * `undefined` removed, so an unset variable is unset on every runtime. Pure.
 */
export function acpSpawnSpec(
  launch: HarnessLaunch | string,
  opts: Pick<AcpSpawnOptions, 'args' | 'env'>,
  baseEnv: NodeJS.ProcessEnv = process.env
): { command: string; args: string[]; env: NodeJS.ProcessEnv } {
  const spec = withLaunch(toLaunch(launch), opts.args, { ...baseEnv, ...opts.env })
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(spec.env ?? {})) {
    if (value !== undefined) env[key] = value
  }
  return { command: spec.command, args: spec.args, env }
}

type ResponseBody = { result: unknown } | { error: AcpRpcErrorShape }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isRequestId(value: unknown): value is AcpRequestId {
  return value === null || typeof value === 'string' || typeof value === 'number'
}

/** Our ids are numbers; an agent that echoes one as a numeric string still correlates. */
function correlationId(id: unknown): number | undefined {
  if (typeof id === 'number') return id
  if (typeof id === 'string' && /^\d+$/.test(id)) return Number(id)
  return undefined
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err))
}

export class AcpConnection {
  /**
   * Spawn an ACP agent and connect to its stdio. `launch` is how to start it (a bare path is a
   * native executable; ADR-082 §2). Resolves once the process has spawned; rejects if it could
   * not be (ENOENT, EACCES).
   */
  static spawn(launch: HarnessLaunch | string, opts: AcpSpawnOptions): Promise<AcpConnection> {
    return new Promise((resolve, reject) => {
      let child: ChildProcess
      try {
        const spec = acpSpawnSpec(launch, opts)
        child = spawn(spec.command, spec.args, {
          cwd: opts.cwd,
          env: spec.env,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          ...(opts.detached === true && process.platform !== 'win32' ? { detached: true } : {})
        })
      } catch (err) {
        reject(toError(err))
        return
      }
      const { stdin, stdout, stderr } = child
      if (!stdin || !stdout) {
        killProcessTree(child)
        reject(new Error('ACP agent spawned without stdio pipes'))
        return
      }
      // Wired before 'spawn' fires, so no early output or exit is missed.
      const connection = new AcpConnection({ readable: stdout, writable: stdin, stderr }, child)
      connection.leadsGroup = opts.detached === true && process.platform !== 'win32'
      // Settles the start only; a later 'error' is the connection's (see the constructor).
      child.once('spawn', () => resolve(connection))
      child.once('error', (err) => reject(err))
    })
  }

  private readonly writable: Writable
  private readonly child: ChildProcess | null
  /** The agent leads its own process group (spawned `detached`). */
  private leadsGroup = false
  /** The pieces of a line still waiting for its `\n`. */
  private readonly lineParts: string[] = []
  private nextId = 1
  private readonly pending = new Map<number, PendingRequest>()
  /** Agent → client requests whose handler is still running. */
  private readonly incoming = new Map<AcpRequestId, AbortController>()
  private readonly requestHandlers = new Map<string, AcpRequestHandler>()
  private readonly notificationListeners = new Set<AcpNotificationListener>()
  private readonly closeListeners = new Set<(info: AcpCloseInfo) => void>()
  private stdoutEnded = false
  private stderrEnded: boolean
  /** True from the start when there is no process to wait for. */
  private childExited: boolean
  private exitCode: number | null = null
  private exitSignal: NodeJS.Signals | null = null
  private stderrTail = ''
  /** No more writes: set by stdout EOF, process exit or dispose(). */
  private closing = false
  private disposed = false
  /** Set once the close has settled (pending rejected, listeners told). */
  private closeInfo: AcpCloseInfo | null = null
  private closeTimer: ReturnType<typeof setTimeout> | null = null
  private killTimer: ReturnType<typeof setTimeout> | null = null
  /** The agent's process tree, read before we ended it (POSIX); what its exit leaves is killed. */
  private treeSnapshot: TreeSnapshot | null = null
  private treeReaped = false
  private resolveClosed: (info: AcpCloseInfo) => void = () => {}
  /** Settles once the connection has closed, with the same facts {@link onClose} gets. Never rejects. */
  readonly closed: Promise<AcpCloseInfo> = new Promise((resolve) => {
    this.resolveClosed = resolve
  })
  private resolveExited: (exit: AcpProcessExit) => void = () => {}
  /**
   * Settles once the agent's process has really exited (the child's `exit` event; a spawn that
   * failed; at once when there is no process). Unlike {@link closed}, which also settles when a
   * killed agent ignores the kill, this never settles while the process lives. Never rejects.
   */
  readonly exited: Promise<AcpProcessExit> = new Promise((resolve) => {
    this.resolveExited = resolve
  })

  /**
   * Connect over `streams`. `child` is the process behind them, when there is one: its exit
   * code joins the close facts and dispose() can tree-kill it. Prefer {@link AcpConnection.spawn}.
   */
  constructor(
    streams: AcpStreams,
    child: ChildProcess | null = null,
    private readonly platform: NodeJS.Platform = process.platform
  ) {
    this.writable = streams.writable
    this.child = child
    this.childExited = child === null
    if (child === null) this.resolveExited({ exitCode: null, signal: null })
    this.stderrEnded = !streams.stderr

    const { readable, stderr } = streams
    readable.setEncoding('utf8')
    readable.on('data', (chunk: string) => this.handleChunk(chunk))
    const stdoutDone = (): void => {
      if (this.stdoutEnded) return
      this.stdoutEnded = true
      this.flushTrailingLine()
      this.beginClose()
    }
    readable.once('end', stdoutDone)
    readable.once('close', stdoutDone)
    readable.on('error', (err: Error) => {
      logger.debug(LOG, `stdout error: ${err.message}`)
      stdoutDone()
    })

    if (stderr) {
      stderr.setEncoding('utf8')
      stderr.on('data', (chunk: string) => {
        this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_TAIL_CHARS)
        logger.debug(LOG, `stderr: ${chunk.trimEnd()}`)
      })
      const stderrDone = (): void => {
        if (this.stderrEnded) return
        this.stderrEnded = true
        this.maybeFinalize()
      }
      stderr.once('end', stderrDone)
      stderr.once('close', stderrDone)
      stderr.on('error', (err: Error) => {
        logger.debug(LOG, `stderr error: ${err.message}`)
        stderrDone()
      })
    }

    // A write racing the agent's death raises an async EPIPE here; unhandled, it would be an
    // uncaughtException. A broken stdin ends the connection: the close rejects what was pending.
    this.writable.on('error', (err: Error) => this.stdinFailed(err))

    if (child) {
      child.on('error', (err: Error) => {
        logger.debug(LOG, `process error: ${err.message}`)
        // A spawn failure has no 'exit' to follow.
        if (child.pid === undefined && !this.childExited) {
          this.childExited = true
          this.resolveExited({ exitCode: null, signal: null })
          this.beginClose()
        }
      })
      child.once('exit', (code, signal) => {
        this.childExited = true
        this.exitCode = code
        this.exitSignal = signal
        this.clearKillTimer()
        this.beginClose()
        // We ended it: what it started and left behind goes too (verified, its pid being free),
        // before `exited` settles, so whoever waits for the exit finds nothing of it running.
        void this.reapTree().then(() => this.resolveExited({ exitCode: code, signal }))
      })
    }
  }

  get pid(): number | undefined {
    return this.child?.pid
  }

  /** True once the connection stopped accepting writes (closing or closed). */
  get isClosed(): boolean {
    return this.closing
  }

  /**
   * Send a request and await its result. Rejects with {@link AcpRpcError} on an error response,
   * {@link AcpTimeoutError} on `timeoutMs`, {@link AcpAbortError} on `signal`, and
   * {@link AcpConnectionClosedError} when the connection is or becomes closed. A timeout or an
   * abort also sends `$/cancel_request`, so the agent can stop the work nobody waits for.
   */
  request<R = unknown>(method: string, params?: unknown, opts: AcpRequestOptions = {}): Promise<R> {
    if (this.closing) return Promise.reject(this.closedError())
    const { signal, timeoutMs, onResponseFrame } = opts
    if (signal?.aborted) return Promise.reject(new AcpAbortError(method, null))
    const id = this.nextId++
    return new Promise<R>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null
      const onAbort = (): void => this.abandon(id, new AcpAbortError(method, id))
      this.pending.set(id, {
        method,
        resolve: resolve as (result: unknown) => void,
        reject,
        cleanup: () => {
          if (timer) clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
        },
        ...(onResponseFrame ? { onFrame: onResponseFrame } : {})
      })
      if (timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs <= MAX_TIMER_MS) {
        timer = setTimeout(
          () => this.abandon(id, new AcpTimeoutError(method, id, timeoutMs)),
          timeoutMs
        )
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.trace(`→ ${method} #${id}`)
      const message: AcpJsonRpcRequest = {
        jsonrpc: '2.0',
        id,
        method,
        ...(params === undefined ? {} : { params })
      }
      this.write(message, (err) => this.settle(id)?.reject(err))
    })
  }

  /** Send a notification. Resolves once written; rejects when the connection is closed. */
  notify(method: string, params?: unknown): Promise<void> {
    if (this.closing) return Promise.reject(this.closedError())
    this.trace(`→ ${method}`)
    const message: AcpJsonRpcNotification = {
      jsonrpc: '2.0',
      method,
      ...(params === undefined ? {} : { params })
    }
    return new Promise((resolve, reject) => this.write(message, reject, resolve))
  }

  /**
   * Answer the agent's `method` requests with `handler` (replacing any earlier one). Unhandled
   * methods are answered -32601. Returns a function that removes this handler.
   */
  setRequestHandler(method: string, handler: AcpRequestHandler): () => void {
    this.requestHandlers.set(method, handler)
    return () => {
      if (this.requestHandlers.get(method) === handler) this.requestHandlers.delete(method)
    }
  }

  /** Every agent notification except `$/cancel_request` (handled here), in arrival order. */
  onNotification(listener: AcpNotificationListener): () => void {
    this.notificationListeners.add(listener)
    return () => {
      this.notificationListeners.delete(listener)
    }
  }

  /** Called once when the connection has closed; at once (asynchronously) if it already has. */
  onClose(listener: (info: AcpCloseInfo) => void): () => void {
    const info = this.closeInfo
    if (info) {
      queueMicrotask(() => this.callCloseListener(listener, info))
      return () => {}
    }
    this.closeListeners.add(listener)
    return () => {
      this.closeListeners.delete(listener)
    }
  }

  /**
   * Kill the agent and everything it started, now (no grace, no chance to wind down): SIGKILL to
   * its descendants and (Linux) its session, read first, to its process group when it leads one,
   * and to whatever of that reading outlives it (`kill-tree.ts`); `taskkill /T /F` on Windows.
   * Then the connection closes as on dispose.
   */
  killTree(): Promise<AcpCloseInfo> {
    this.beginEnd()
    this.clearKillTimer()
    void this.killNow().finally(() => {
      this.endStdin()
      // Settle even if the agent ignores the kill.
      this.armCloseTimer()
    })
    return this.closed
  }

  /**
   * End the agent, the one way an agent ends (POSIX):
   *  1. read its process tree, while it lives (what it started can no longer be found from it
   *     once it has exited and they were re-parented); asynchronously and bounded
   *     (`readProcessTable`), with stdin EOF waiting for it;
   *  2. close its stdin (agy shuts down on EOF);
   *  3. wait `graceMs` for it to exit;
   *  4. still running: stop it (SIGSTOP), read the tree again, and SIGKILL it, its group and every
   *     member the table proves to be the same process (pid and start time). Once it has exited
   *     (cleanly or killed), what of the tree is still the same process, and the groups those are
   *     in, are SIGKILLed before {@link exited} settles. On Windows step 4 is `taskkill /T /F`
   *     and nothing is read.
   * Pending requests reject at once and nothing more is delivered. Idempotent; resolves (every
   * call, the same promise) once the connection has closed, which can be before the process has
   * exited: wait on {@link exited} for that.
   */
  dispose(graceMs = ACP_DISPOSE_GRACE_MS): Promise<AcpCloseInfo> {
    if (!this.beginEnd()) return this.closed
    const reading: Promise<unknown> = this.treeSnapshot ? Promise.resolve() : this.readTree()
    void reading.then(() => {
      this.endStdin()
      if (this.closeInfo || !this.child || this.childExited) return
      this.killTimer = setTimeout(() => {
        this.killTimer = null
        void this.killNow().finally(() => this.armCloseTimer())
      }, graceMs)
      // Never hold the app open just to reap a child.
      this.killTimer.unref?.()
    })
    return this.closed
  }

  /** The first end: pending requests rejected, nothing more written or delivered. */
  private beginEnd(): boolean {
    if (this.disposed) return false
    this.disposed = true
    // Callers tearing down must not wait out the agent's shutdown for answers that will never come.
    this.rejectPending(new AcpConnectionClosedError(this.currentInfo()))
    this.beginClose()
    return true
  }

  private endStdin(): void {
    try {
      this.writable.end()
    } catch {
      /* already torn down */
    }
  }

  /**
   * POSIX, a live agent: the process table read now (bounded, never blocking), its tree merged
   * with any earlier reading. The table, or null when there was nothing to read.
   */
  private async readTree(): Promise<readonly ProcRow[] | null> {
    const child = this.child
    if (!child || child.pid === undefined || this.childExited || this.platform === 'win32') {
      return null
    }
    const pid = child.pid
    try {
      const table = await readProcessTable()
      const fresh = treeFromTable(pid, this.leadsGroup, table)
      this.treeSnapshot = this.treeSnapshot ? mergeSnapshots(this.treeSnapshot, fresh) : fresh
      // It exited during the read (R2-3): the exit's reap found no reading yet, so reap now.
      if (this.childExited && this.disposed) void this.reapTree()
      return table
    } catch (err) {
      logger.warn(LOG, `reading the agent's process tree failed: ${toError(err).message}`)
      return null
    }
  }

  /**
   * SIGKILL the running agent, its group and its tree: stopped first (it forks and exits no more,
   * so nothing it started is re-parented out of reach while the table is read), then every member
   * the fresh table proves to be the same process (N-1).
   */
  private async killNow(): Promise<void> {
    const child = this.child
    if (!child || child.pid === undefined || this.childExited) return
    if (this.platform === 'win32') {
      killProcessTree(child)
      return
    }
    const pid = child.pid
    stopProcess(pid)
    let settled = false
    try {
      const table = await this.readTree()
      const snapshot = this.treeSnapshot ?? { pid, leadsGroup: this.leadsGroup, members: [] }
      // While it is not reaped, the agent's pid (and its group) are its own.
      killVerified(snapshot, !this.childExited, table ?? [])
      settled = true
    } catch (err) {
      logger.warn(LOG, `killing the agent's process tree failed: ${toError(err).message}`)
    } finally {
      // R2-2: a stopped agy is never left stopped: whatever happened above, it is SIGKILLed.
      if (!settled) {
        killVerified({ pid, leadsGroup: this.leadsGroup, members: [] }, !this.childExited, [])
      }
    }
  }

  /** The agent we ended has exited: what is left of its tree goes too, verified. Once. */
  private async reapTree(): Promise<void> {
    const snapshot = this.treeSnapshot
    if (!snapshot || this.treeReaped) return
    this.treeReaped = true
    try {
      killVerified(snapshot, false, await readProcessTable())
    } catch (err) {
      logger.warn(LOG, `reaping the agent's process tree failed: ${toError(err).message}`)
    }
  }

  // ---------------------------------------------------------------------------
  // Framing
  // ---------------------------------------------------------------------------

  private handleChunk(chunk: string): void {
    let start = 0
    let newline = chunk.indexOf('\n')
    while (newline !== -1) {
      let line = chunk.slice(start, newline)
      if (this.lineParts.length > 0) {
        this.lineParts.push(line)
        line = this.lineParts.join('')
        this.lineParts.length = 0
      }
      this.handleLine(line)
      start = newline + 1
      newline = chunk.indexOf('\n', start)
    }
    if (start < chunk.length) this.lineParts.push(start === 0 ? chunk : chunk.slice(start))
  }

  /** At EOF, a last line without its `\n` is still a message. */
  private flushTrailingLine(): void {
    if (this.lineParts.length === 0) return
    const line = this.lineParts.join('')
    this.lineParts.length = 0
    this.handleLine(line)
  }

  private handleLine(raw: string): void {
    // After dispose() stdout keeps draining (an unread pipe would stall the agent's shutdown into
    // the kill), but nothing is delivered.
    if (this.disposed || this.closeInfo) return
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    if (line.length === 0) return
    let message: unknown
    try {
      message = JSON.parse(line)
    } catch {
      logger.warn(LOG, `Non-JSON stdout line skipped: ${line.slice(0, 200)}`)
      return
    }
    if (!isRecord(message)) {
      logger.warn(LOG, `Non-object stdout line skipped: ${line.slice(0, 200)}`)
      return
    }
    this.dispatch(message)
  }

  private dispatch(message: Record<string, unknown>): void {
    const { method } = message
    if (typeof method === 'string') {
      if ('id' in message) this.handleIncomingRequest(message.id, method, message.params)
      else this.handleIncomingNotification(method, message.params)
      return
    }
    if ('result' in message || 'error' in message) {
      this.handleResponse(message)
      return
    }
    logger.warn(LOG, 'stdout message is not a request, notification or response: skipped')
  }

  // ---------------------------------------------------------------------------
  // Incoming
  // ---------------------------------------------------------------------------

  private handleResponse(message: Record<string, unknown>): void {
    const id = correlationId(message.id)
    const entry = id === undefined ? undefined : this.settle(id)
    if (!entry) {
      // Also the late answer to a request we timed out or aborted.
      logger.warn(LOG, `Response for unknown id ${JSON.stringify(message.id)} dropped`)
      return
    }
    const { error } = message
    if (error !== undefined && error !== null) {
      const shape = isRecord(error) ? error : {}
      const code = typeof shape.code === 'number' ? shape.code : ACP_ERROR_CODES.internalError
      const text = typeof shape.message === 'string' ? shape.message : 'Malformed error response'
      this.trace(`← response #${id} (${entry.method}) error ${code}`)
      const rpcError = new AcpRpcError(code, text, shape.data)
      this.tellFrame(entry, { error: rpcError })
      entry.reject(rpcError)
      return
    }
    this.trace(`← response #${id} (${entry.method})`)
    this.tellFrame(entry, { result: message.result })
    entry.resolve(message.result)
  }

  /** {@link AcpRequestOptions.onResponseFrame}: now, before the next frame of the chunk. */
  private tellFrame(entry: PendingRequest, response: AcpResponseFrame): void {
    if (!entry.onFrame) return
    try {
      entry.onFrame(response)
    } catch (err) {
      logger.error(LOG, `${entry.method} response-frame listener threw`, err)
    }
  }

  private handleIncomingNotification(method: string, params: unknown): void {
    this.trace(`← ${method}`)
    if (method === ACP_PROTOCOL_METHODS.cancelRequest) {
      const requestId = isRecord(params) ? params.requestId : undefined
      // The handler decides what to answer (a "cancelled" result, or -32800).
      if (isRequestId(requestId)) this.incoming.get(requestId)?.abort()
      return
    }
    for (const listener of [...this.notificationListeners]) {
      try {
        listener(method, params)
      } catch (err) {
        logger.error(LOG, `${method} listener threw`, err)
      }
    }
  }

  private handleIncomingRequest(id: unknown, method: string, params: unknown): void {
    if (!isRequestId(id)) {
      logger.warn(LOG, `${method} request with an invalid id dropped`)
      return
    }
    this.trace(`← ${method} #${String(id)}`)
    if (this.closing) {
      // Arrived during the close grace: it can no longer be answered, so no handler runs.
      this.trace(`${method} #${String(id)} dropped: connection closing`)
      return
    }
    const handler = this.requestHandlers.get(method)
    if (!handler) {
      this.respond(id, null, {
        error: { code: ACP_ERROR_CODES.methodNotFound, message: `Method not found: ${method}` }
      })
      return
    }
    if (this.incoming.has(id)) logger.warn(LOG, `Agent reused request id ${String(id)} in flight`)
    const controller = new AbortController()
    this.incoming.set(id, controller)
    let outcome: Promise<unknown>
    try {
      outcome = Promise.resolve(handler(params, { id, signal: controller.signal }))
    } catch (err) {
      outcome = Promise.reject(err)
    }
    outcome.then(
      (result) => this.respond(id, controller, { result: result === undefined ? {} : result }),
      (err: unknown) => {
        if (!(err instanceof AcpRpcError)) logger.warn(LOG, `${method} handler threw`, err)
        this.respond(id, controller, { error: toErrorShape(err) })
      }
    )
  }

  private respond(id: AcpRequestId, controller: AbortController | null, body: ResponseBody): void {
    if (controller && this.incoming.get(id) === controller) this.incoming.delete(id)
    if (this.closing) {
      this.trace(`response #${String(id)} dropped: connection closed`)
      return
    }
    this.trace(`→ response #${String(id)}` + ('error' in body ? ` error ${body.error.code}` : ''))
    const message: AcpJsonRpcResponse = { jsonrpc: '2.0', id, ...body }
    this.write(message, (err) =>
      logger.debug(LOG, `response #${String(id)} not written: ${err.message}`)
    )
  }

  // ---------------------------------------------------------------------------
  // Outgoing
  // ---------------------------------------------------------------------------

  /**
   * Write one frame. `onError` gets the error the caller should see: the close error when the
   * connection is closing, a serialisation error, or, when the agent's stdin breaks (EPIPE as it
   * dies), the close error once the close has settled, so it carries the exit code and stderr.
   * A pending request is rejected by the close itself, so its `onError` then finds nothing to do.
   */
  private write(
    message: AcpJsonRpcRequest | AcpJsonRpcNotification | AcpJsonRpcResponse,
    onError: (err: Error) => void,
    onWritten?: () => void
  ): void {
    if (this.closing) {
      onError(this.closedError())
      return
    }
    let line: string
    try {
      // JSON.stringify never emits a raw newline, so one message stays one line.
      line = JSON.stringify(message) + '\n'
    } catch (err) {
      onError(toError(err))
      return
    }
    const failed = (err: unknown): void => {
      this.stdinFailed(toError(err))
      void this.closed.then((info) => onError(new AcpConnectionClosedError(info)))
    }
    try {
      this.writable.write(line, (err) => (err ? failed(err) : onWritten?.()))
    } catch (err) {
      failed(err)
    }
  }

  /** The agent's stdin broke: nothing more can be sent, so the connection closes. */
  private stdinFailed(err: Error): void {
    logger.debug(LOG, `stdin error: ${err.message}`)
    this.beginClose()
  }

  /** Stop waiting for request `id`: tell the agent, reject the caller. */
  private abandon(id: number, err: Error): void {
    const entry = this.settle(id)
    if (!entry) return
    if (!this.closing) {
      this.trace(`→ ${ACP_PROTOCOL_METHODS.cancelRequest} #${id}`)
      this.write(
        { jsonrpc: '2.0', method: ACP_PROTOCOL_METHODS.cancelRequest, params: { requestId: id } },
        () => {}
      )
    }
    entry.reject(err)
  }

  /** Remove request `id` from the pending table, returning it if it was still there. */
  private settle(id: number): PendingRequest | undefined {
    const entry = this.pending.get(id)
    if (!entry) return undefined
    this.pending.delete(id)
    entry.cleanup()
    return entry
  }

  private rejectPending(err: Error): void {
    for (const id of [...this.pending.keys()]) this.settle(id)?.reject(err)
  }

  // ---------------------------------------------------------------------------
  // Close
  // ---------------------------------------------------------------------------

  private beginClose(): void {
    if (!this.closing) {
      this.closing = true
      // In-flight agent requests can no longer be answered.
      for (const controller of this.incoming.values()) controller.abort()
      this.incoming.clear()
    }
    // dispose() gives a live agent its own, longer grace to exit. Once it has exited (or when
    // there is no process), the close settles within the flush grace even if a descendant that
    // inherited stdout/stderr (an MCP stdio server, a background shell) keeps them open.
    if (!this.disposed || this.childExited) this.armCloseTimer()
    this.maybeFinalize()
  }

  private armCloseTimer(): void {
    if (this.closeTimer || this.closeInfo) return
    this.closeTimer = setTimeout(() => this.finalize(), CLOSE_FLUSH_GRACE_MS)
    this.closeTimer.unref?.()
  }

  private maybeFinalize(): void {
    if (this.closing && this.stdoutEnded && this.stderrEnded && this.childExited) this.finalize()
  }

  private finalize(): void {
    if (this.closeInfo) return
    this.closing = true
    if (this.closeTimer) {
      clearTimeout(this.closeTimer)
      this.closeTimer = null
    }
    const info = this.currentInfo()
    this.closeInfo = info
    this.rejectPending(new AcpConnectionClosedError(info))
    if (this.child && !this.childExited && !this.disposed) {
      // stdout is gone, so the process is of no further use; do not leave it running.
      logger.warn(LOG, 'Agent closed its stdout but kept running: killing it')
      void this.killNow()
    }
    if (this.childExited) this.clearKillTimer()
    for (const listener of this.closeListeners) this.callCloseListener(listener, info)
    this.closeListeners.clear()
    this.resolveClosed(info)
  }

  private callCloseListener(listener: (info: AcpCloseInfo) => void, info: AcpCloseInfo): void {
    try {
      listener(info)
    } catch (err) {
      logger.error(LOG, 'onClose listener threw', err)
    }
  }

  private clearKillTimer(): void {
    if (!this.killTimer) return
    clearTimeout(this.killTimer)
    this.killTimer = null
  }

  private currentInfo(): AcpCloseInfo {
    return {
      exitCode: this.exitCode,
      signal: this.exitSignal,
      stderrTail: this.stderrTail,
      disposed: this.disposed
    }
  }

  private closedError(): AcpConnectionClosedError {
    return new AcpConnectionClosedError(this.closeInfo ?? this.currentInfo())
  }

  /** Frame tracing: gated, because a turn streams thousands of `session/update` frames. */
  private trace(message: string): void {
    if (logger.isEnabled(LOG, 'debug')) logger.debug(LOG, message)
  }
}

function toErrorShape(err: unknown): AcpRpcErrorShape {
  if (err instanceof AcpRpcError) return err.toShape()
  return {
    code: ACP_ERROR_CODES.internalError,
    message: err instanceof Error ? err.message : String(err)
  }
}
