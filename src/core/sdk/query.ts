/**
 * Main `query()` — spawns cli.js, wires up the stream-json protocol, and
 * returns an async-iterable with queryHandle methods attached.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { Readable, Writable } from 'node:stream'
import type {
  CanUseTool,
  CanUseToolResult,
  GetOAuthTokenCallback,
  HookCallback,
  OAuthTokenAnswer,
  PermissionMode,
  DictateReply,
  DictateRequest,
  QueryHandle,
  QueryInput,
  QueryOptions,
  SDKMessage,
  McpServerConfig
} from './types'
import { nativeLaunch, withLaunch, type HarnessLaunch } from '../harness/launch'
import { locateBunClaude, locateClaudeLaunch } from './locate'
import { buildArgs, buildSpawnEnv, splitMcpServers } from './args'
import { writeMcpConfigFile } from './mcp-config-file'
import { getHostTokenSource, type HostTokenSession } from './host-token'
import { NdjsonReader, NdjsonWriter } from './protocol'
import { ControlChannel } from './control'
import { McpHost } from './mcp-host'
import { WireLog } from './wire-log'
import { DictateWireTap } from './dictate-wire'

interface MessageQueueItem {
  value: SDKMessage | undefined
  done: boolean
  error?: Error
}

/**
 * Buffered message channel — push from the protocol reader, pull from the
 * caller's `for await` loop.
 */
export class MessageQueue {
  private items: MessageQueueItem[] = []
  private waiter: ((item: MessageQueueItem) => void) | null = null
  private finished = false

  push(msg: SDKMessage): void {
    if (this.finished) return
    this.dispatch({ value: msg, done: false })
  }

  finish(error?: Error): void {
    if (this.finished) return
    this.finished = true
    this.dispatch({ value: undefined, done: true, error })
  }

  next(): Promise<IteratorResult<SDKMessage>> {
    return new Promise((resolve, reject) => {
      const hand = (item: MessageQueueItem): void => {
        if (item.error) return reject(item.error)
        if (item.done) return resolve({ value: undefined, done: true })
        resolve({ value: item.value as SDKMessage, done: false })
      }
      if (this.items.length) {
        hand(this.items.shift()!)
      } else {
        this.waiter = hand
      }
    })
  }

  private dispatch(item: MessageQueueItem): void {
    if (this.waiter) {
      const w = this.waiter
      this.waiter = null
      w(item)
    } else {
      this.items.push(item)
    }
  }
}

/**
 * The launch this query spawns (ADR-082 §2):
 *   `executable` given     exactly that command, with `executableArgs` before
 *                          anything else (an embedder's own launcher);
 *   `pathToClaudeCodeExecutable` given
 *                          that path as a native executable;
 *   neither                the harness resolver's launch for Claude Code.
 * `executableArgs` without `executable` go before the launch's own args.
 */
function claudeLaunch(options: QueryOptions): HarnessLaunch {
  const extra = options.executableArgs ?? []
  if (options.executable !== undefined) return { command: options.executable, args: extra }
  const base =
    options.pathToClaudeCodeExecutable !== undefined
      ? nativeLaunch(options.pathToClaudeCodeExecutable)
      : locateClaudeLaunch()
  return extra.length ? { ...base, args: [...extra, ...base.args] } : base
}

/**
 * A child that never was: valid stdio, no process. `kill()` ends it the way a
 * terminated one ends (`exit` then `close`, SIGTERM), so the protocol plumbing
 * built around a real child finishes normally instead of needing a second path.
 */
function inertChild(): ChildProcess {
  const stdout = new Readable({
    read() {
      /* nothing to pull: ended by kill() */
    }
  })
  const child = Object.assign(new EventEmitter(), {
    stdin: new Writable({ write: (_chunk, _enc, cb): void => cb() }),
    stdout,
    stderr: new Readable({
      read() {
        /* nothing to pull: ended by kill() */
      }
    }),
    pid: undefined,
    kill: (): boolean => {
      setImmediate(() => {
        stdout.push(null)
        child.emit('exit', null, 'SIGTERM')
        child.emit('close', null, 'SIGTERM')
      })
      return true
    }
  })
  return child as unknown as ChildProcess
}

export function query(input: QueryInput): QueryHandle {
  const callerOptions: QueryOptions = input.options ?? {}
  // When `standaloneExecutable` (default for the Bun binary pipeline) is true,
  // the executable is self-contained and we don't inject a script path as an
  // argv entry; the legacy Node pipeline passes `[node, cli.js, ...]`.
  const standalone = callerOptions.standaloneExecutable ?? true
  const scriptArg = standalone
    ? []
    : [callerOptions.pathToClaudeCodeExecutable ?? locateBunClaude()]

  // `mcpConfigFile`: the non-sdk servers go to cli.js as a private file, not as
  // inline JSON on argv (`mcp-config-file.ts`). Never written for a caller that
  // is already cancelled (nothing is spawned then, see `preAborted` below), and
  // removed again if the launch below throws; otherwise the file is unlinked
  // once cli.js has answered `initialize` and its directory goes with the child
  // (`disposeMcpConfig` in finalize / the error handler).
  const { cliServers: fileServers } = callerOptions.mcpConfigFile
    ? splitMcpServers(callerOptions.mcpServers)
    : { cliServers: {} }
  const mcpConfig =
    Object.keys(fileServers).length > 0 && callerOptions.abortController?.signal.aborted !== true
      ? writeMcpConfigFile(fileServers)
      : null
  const disposeMcpConfig = (): void => mcpConfig?.dispose()

  // Env overlay for the CLI child ONLY — keeps any temporary env changes from
  // poisoning Electron's GPU/renderer children. The launch's own env (a
  // Node-script harness's) lies over the caller's. Throws before anything is
  // spawned when multi-account is on and the active account has no token.
  let launch: ReturnType<typeof withLaunch>
  let spawnEnv: ReturnType<typeof buildSpawnEnv>
  try {
    launch = withLaunch(
      claudeLaunch(callerOptions),
      [
        ...scriptArg,
        ...buildArgs(callerOptions, mcpConfig ? { mcpConfigPath: mcpConfig.path } : {})
      ],
      { ...process.env, ...(callerOptions.env ?? {}) }
    )
    spawnEnv = buildSpawnEnv(launch.env ?? {})
  } catch (err) {
    disposeMcpConfig()
    throw err
  }
  const executable = launch.command
  const args = launch.args
  const { env, hostToken } = spawnEnv

  // A host-token spawn (multi-account): this process runs on the active
  // account's token, which the app keeps fresh. Its record — the dir it was
  // spawned for, the token it holds — is registered with the token keeper for
  // the life of the process, so a rotation reaches it and its
  // `oauth_token_refresh` requests are answered by default.
  const hostTokenSource = hostToken ? getHostTokenSource() : null
  let hostTokenSession: HostTokenSession | null = null
  let detachHostToken = (): void => {}
  const hostTokenRefresh: GetOAuthTokenCallback | undefined = hostTokenSource
    ? () =>
        hostTokenSession
          ? hostTokenSource.answerRefresh(hostTokenSession)
          : Promise.resolve({ accessToken: null, reason: 'transient' })
    : undefined
  const options: QueryOptions =
    hostTokenRefresh && !callerOptions.getOAuthToken
      ? { ...callerOptions, getOAuthToken: hostTokenRefresh }
      : callerOptions

  const { sdkServers } = splitMcpServers(options.mcpServers)
  const mcpHost = new McpHost(sdkServers)

  // A caller that was cancelled before it got here (an awaited token refresh or
  // catalog fetch in between) hands over an ALREADY-aborted signal, and the abort
  // listener below never fires for one. Spawning anyway would run the whole
  // prompt of a run the user cancelled, so nothing is spawned: an inert child
  // stands in and is killed straight away, which ends the stream the way an abort
  // mid-run does (a clean finish, pending control requests rejected).
  const preAborted = options.abortController?.signal.aborted === true
  //
  // Custom spawn hook override — SDK parity. Lets embedders swap the default
  // child_process.spawn (e.g. for containerized launches).
  let child: ChildProcess
  try {
    child = preAborted
      ? inertChild()
      : options.spawnClaudeCodeProcess
        ? options.spawnClaudeCodeProcess({
            command: executable,
            args,
            cwd: options.cwd,
            env,
            signal: options.abortController?.signal
          })
        : spawn(executable, args, {
            cwd: options.cwd,
            env,
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true
          })
  } catch (err) {
    disposeMcpConfig()
    throw err
  }

  if (!child.stdin || !child.stdout || !child.stderr) {
    disposeMcpConfig()
    throw new Error('Failed to attach stdio to cli.js subprocess')
  }

  const wireLog = new WireLog({ capacity: options.wireLogCapacity ?? 1000 })
  // Tap the writer so every outbound line is captured before it crosses
  // the pipe. Cheap — one record per control_request / user message. The two
  // frames that carry an OAuth token are recorded with the token masked: the
  // wire log is a diagnostics dump, not a credential store.
  // `dictate` audio is never recorded, and its transcripts are masked
  // (`dictate-wire.ts`, ADR-127).
  const dictateTap = new DictateWireTap()
  const rawWriter = new NdjsonWriter(child.stdin)
  const origWrite = rawWriter.write.bind(rawWriter)
  rawWriter.write = (obj): boolean => {
    for (const line of dictateTap.outbound(obj)) wireLog.record('out', redactForWireLog(line))
    return origWrite(obj)
  }
  const writer = rawWriter
  const queue = new MessageQueue()

  // A half-open stdin can emit an async 'error' (EPIPE) after the child dies
  // while the streaming-input iterator is mid-write. With no listener that
  // becomes a process-level uncaughtException. Swallow it — writer.write()
  // already reports unwritable streams to callers (M-CL2).
  child.stdin.on('error', () => {
    /* child teardown races input writes — not a session failure */
  })

  // Optional startup-timing logs — toggle with DEBUG_SDK=1. Prints to stderr.
  const t0 = Date.now()
  const stamp = (label: string): void => {
    if (process.env.DEBUG_SDK) {
      console.error(`[sdk] +${Date.now() - t0}ms ${label}`)
    }
  }
  stamp('spawn')

  // stderr pass-through (for logger/debug)
  child.stderr.on('data', (chunk: Buffer) => {
    options.stderr?.(chunk)
  })

  // ---- Control channel with pending-permission re-dispatch hook --------
  // When cli.js rejects a control_request and rides along
  // pending_permission_requests (can_use_tool prompts that were waiting
  // for the change), each bundled request is fed back through
  // handleControlRequest so the user's canUseTool callback still fires.
  // Otherwise those prompts are silently dropped and the tool calls hang.
  const control = new ControlChannel(writer, {
    onPendingPermissionRequests: (requests) => {
      for (const req of requests) {
        void handleControlRequest(req, {
          control,
          mcpHost,
          queue,
          options,
          hookCallbacks
        })
      }
    }
  })

  // ---- Hook callback registry ------------------------------------------
  // Transform user-provided hooks config into { matcher, hookCallbackIds }
  // and keep a map callbackId → callback so we can dispatch when cli.js
  // fires a hook_callback control_request.
  const hookCallbacks = new Map<string, HookCallback>()
  let nextHookId = 0
  let initHooks:
    | Record<string, Array<{ matcher?: string; hookCallbackIds: string[]; timeout?: number }>>
    | undefined
  if (options.hooks) {
    initHooks = {}
    for (const [event, matchers] of Object.entries(options.hooks)) {
      if (!matchers.length) continue
      initHooks[event] = matchers.map((m) => {
        const ids: string[] = []
        for (const cb of m.hooks) {
          const id = `hook_${nextHookId++}`
          hookCallbacks.set(id, cb)
          ids.push(id)
        }
        return { matcher: m.matcher, hookCallbackIds: ids, timeout: m.timeout }
      })
    }
  }

  // Track first-byte / first-event timestamps for startup diagnostics.
  let sawFirstByte = false
  let sawFirstAssistant = false
  child.stdout.on('data', () => {
    if (!sawFirstByte) {
      sawFirstByte = true
      stamp('first cli.js stdout byte')
    }
  })

  // Main protocol loop
  const reader = new NdjsonReader(
    child.stdout,
    (line) => {
      const kept = dictateTap.inbound(line)
      if (kept) wireLog.record('in', kept)
      const t = line.type
      if (t === 'system' && (line as { subtype?: string }).subtype === 'init') {
        stamp('init system event')
      } else if (!sawFirstAssistant && t === 'assistant') {
        sawFirstAssistant = true
        stamp('first assistant message')
      }
      handleInbound(line, { control, mcpHost, queue, options, hookCallbacks })
    },
    (err) => {
      // H16: a single malformed line (a stray non-JSON debug print from cli.js
      // or a plugin) must NOT tear down a LIVE session. Finishing the queue
      // here reported the session dead while the child + its MCP subprocesses
      // kept running to app quit — the for-await consumer's next() REJECTS, and
      // IteratorClose (the iterator's return(), which calls killChild) is
      // skipped when next() itself rejects, so the child was never signalled.
      // The next run() then spawned a SECOND `--resume` process alongside the
      // orphan. Skip the bad line instead; the child's own exit/error events
      // (below) remain the authoritative teardown signals.
      wireLog.record('in', { __malformedLine: true, error: err.message })
      if (process.env.DEBUG_SDK || process.env.DEBUG_HARNESS) {
        console.error(`[sdk] skipped malformed stream-json line: ${err.message}`)
      }
    }
  )
  void reader // reader self-attaches; reference kept to silence unused warning

  // Initialize: tell CLI about our in-process MCP servers + systemPrompt +
  // other runtime-only options. Must happen AFTER the stream reader is wired
  // so we see the response.
  //
  // The response payload is the authoritative source for `models`,
  // `commands`, `agents` — cli.js does NOT expose these via dedicated
  // control_request subtypes. We cache the promise and hand it to the
  // queryHandle methods `supportedModels/Commands/Agents`.
  const initPayload: Record<string, unknown> = { subtype: 'initialize' }
  // cli.js expects sdkMcpServers as an ARRAY OF NAMES (strings), not
  // descriptor objects. Source: sdk.mjs builds the payload as
  //   sdkMcpServers: Array.from(this.sdkMcpTransports.keys())
  if (mcpHost.names().length) initPayload.sdkMcpServers = mcpHost.names()
  if (initHooks) initPayload.hooks = initHooks
  if (options.jsonSchema !== undefined) initPayload.jsonSchema = options.jsonSchema
  if (options.appendSubagentSystemPrompt !== undefined) {
    initPayload.appendSubagentSystemPrompt = options.appendSubagentSystemPrompt
  }
  if (options.excludeDynamicSections !== undefined) {
    initPayload.excludeDynamicSections = options.excludeDynamicSections
  }
  if (options.agents !== undefined) initPayload.agents = options.agents
  if (options.promptSuggestions !== undefined) {
    initPayload.promptSuggestions = options.promptSuggestions
  }
  if (options.agentProgressSummaries !== undefined) {
    initPayload.agentProgressSummaries = options.agentProgressSummaries
  }
  if (options.enableAuthStatus) {
    // cli.js's initialize handler checks `O.enableAuthStatus` and, when
    // truthy, starts emitting `{type:'auth_status', ...}` lines on auth
    // state changes. Off by default — existing consumers don't expect
    // the extra stream type.
    initPayload.enableAuthStatus = true
  }
  // Declared only when asked for: absence is cli.js's fail-closed default (an
  // interrupt also kills running background agents), never `false` on the wire.
  if (options.perTaskStopAffordance) initPayload.perTaskStopAffordance = true

  const sp = options.systemPrompt
  if (typeof sp === 'string') {
    // SDK wraps bare strings into a single-element array in the init payload.
    initPayload.systemPrompt = [sp]
  } else if (Array.isArray(sp)) {
    initPayload.systemPrompt = sp
  } else if (sp && typeof sp === 'object' && sp.type === 'preset') {
    // preset:'claude_code' + optional `append` — CLI uses its preset by default,
    // we only need to forward the append string.
    if (sp.append) initPayload.appendSystemPrompt = sp.append
  }
  // Initialize can stall indefinitely on pathological cli.js states; bound
  // it with a generous timeout so consumers don't hang forever on spawn.
  let initialized = false
  const initPromise: Promise<Record<string, unknown>> = control
    .request(initPayload, { timeoutMs: 60_000 })
    .then((r) => {
      stamp('initialize response')
      initialized = true
      // cli.js read `--mcp-config` before it could answer: the secrets leave the
      // disk now; the private directory goes with the process
      // (`mcp-config-file.ts`). A wait that gave up leaves the file for the
      // process's end, as a very slow start may still read it.
      mcpConfig?.unlinkFile()
      return (r ?? {}) as Record<string, unknown>
    })
    .catch((err: Error) => {
      // Swallowing the error entirely used to mask real problems (bad init
      // payload, upstream version mismatch) as empty supportedModels/etc.
      // Log it so the failure is at least visible during debugging.

      console.error(`[sdk] initialize failed: ${err?.message ?? err}`)
      options.stderr?.(Buffer.from(`[sdk] initialize failed: ${err?.message ?? err}\n`))
      return {}
    })

  // Flag set once the child is no longer accepting input — used to suppress
  // the inevitable EPIPE / "write after end" that occurs when the streaming
  // input iterator races child teardown. Those aren't user-facing failures.
  let childClosed = false

  // Plugin MCP servers. cli.js's headless startup never connects the MCP
  // servers of plugins enabled in settings: on the official 2.1.280 binary they
  // were still absent from `mcp_status` after 12 s. `reload_plugins` connects
  // them (`pending`, then `connected` about 2 s later); cli.js answers in tens
  // of milliseconds and connects in the background (docs/protocol-cc/
  // 07-control-outbound.md, `reload_plugins`).
  //
  // Sent once, after the initialize response, so it cannot race cli.js's own
  // setup. Nothing waits for it: the first prompt was written at spawn, so the
  // reload lands early in the first turn, where a tool-list change costs at
  // most one prompt-cache rewrite.
  //
  // Unconditional: for a local spawn the handler's marketplace install pass is
  // never admitted (managed cloud workers only) and a cached plugin loads from
  // disk, so the only fetch is an ENABLED plugin missing from the cache, which
  // a gate on `enabledPlugins` would not prevent anyway. With `strictMcpConfig`
  // the caller wants only the `--mcp-config` servers, so no plugin servers are
  // added. `reloadPlugins: false` is the caller saying the process never runs a
  // turn that could use them (a model probe, the service session), so
  // connecting them would be wasted work.
  if (!options.strictMcpConfig && options.reloadPlugins !== false) {
    void initPromise.then(() => {
      if (!initialized || childClosed) return
      control.request({ subtype: 'reload_plugins' }).then(
        () => stamp('reload_plugins response'),
        (err: Error) => {
          if (childClosed) return // the session ended first; nothing failed
          const text = `[sdk] reload_plugins after initialize failed: ${err?.message ?? err}`
          console.warn(text)
          options.stderr?.(Buffer.from(`${text}\n`))
        }
      )
    })
  }

  // Forward initial prompt(s) — do NOT await initPromise. cli.js queues
  // incoming messages and processes them in order after initialize completes,
  // so blocking on the response just adds user-visible latency to the first
  // turn.
  void (async () => {
    try {
      if (typeof input.prompt === 'string') {
        writer.write({
          type: 'user',
          message: { role: 'user', content: input.prompt }
        })
        stamp('first user message sent (string)')
      } else {
        for await (const msg of input.prompt) {
          if (childClosed) break
          writer.write(msg as Record<string, unknown>)
        }
      }
    } catch (err) {
      // Child teardown races the iterator — a write to a closed stdin is
      // expected and not a session failure. Everything else still surfaces.
      if (!childClosed) queue.finish(err as Error)
    }
  })()

  // Abort propagation. `{once:true}` + explicit removal on child exit so the
  // listener doesn't outlive the query — important for callers that reuse
  // the same AbortController across multiple query() calls.
  //
  // `killedByUs` distinguishes caller-initiated shutdowns (abort / iterator
  // return / handle.kill) from crashes. When cli.js handles SIGTERM
  // gracefully, Node reports `code=143, signal=null` rather than
  // `signal=SIGTERM`, so the signal alone isn't a reliable indicator — we
  // track intent explicitly.
  let killedByUs = false
  const killChild = (): void => {
    killedByUs = true
    try {
      child.kill('SIGTERM')
    } catch {
      /* ignore */
    }
  }
  const onAbort = (): void => killChild()
  if (options.abortController) {
    options.abortController.signal.addEventListener('abort', onAbort, { once: true })
  }
  if (preAborted) killChild()

  // Terminal-message drain (M-CL1). `'exit'` fires as soon as the process
  // dies, but stdout may still hold un-read bytes — the final `result`, crash
  // diagnostics, or an in-flight `control_response`. Finishing the queue on
  // `'exit'` discarded them, so the consumer saw a bare
  // "cli.js exited with code=…" instead of the real terminal message.
  //
  // We record the exit code on `'exit'` (to stop the input iterator writing to
  // a dead pipe) but finalize — reject pending control requests, finish the
  // queue — on `'close'`, which fires only after every stdio stream has ended
  // and the NdjsonReader has therefore processed every buffered line. A short
  // fallback timer guards the rare case where `'close'` is delayed by a
  // grandchild holding a pipe open (cli.js pipes its MCP subprocesses
  // separately, so in practice it fires promptly).
  let exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null
  let finalized = false
  let closeFallback: ReturnType<typeof setTimeout> | null = null
  const finalize = (): void => {
    if (finalized) return
    finalized = true
    if (closeFallback) {
      clearTimeout(closeFallback)
      closeFallback = null
    }
    options.abortController?.signal.removeEventListener('abort', onAbort)
    detachHostToken()
    disposeMcpConfig()
    control.rejectAll('cli.js exited')
    writer.end()
    const code = exitInfo?.code ?? null
    const signal = exitInfo?.signal ?? null
    if (isCleanExit(code, signal, killedByUs)) {
      queue.finish()
    } else {
      queue.finish(new Error(`cli.js exited with code=${code} signal=${signal}`))
    }
  }

  child.on('exit', (code, signal) => {
    childClosed = true
    detachHostToken()
    exitInfo = { code, signal }
    // Do NOT finalize here — let stdout drain first. Arm a fallback so a
    // never-arriving 'close' can't hang the consumer forever.
    if (!closeFallback && !finalized) {
      closeFallback = setTimeout(finalize, 2_000)
    }
  })

  child.on('close', (code, signal) => {
    childClosed = true
    if (!exitInfo) exitInfo = { code, signal }
    finalize()
  })

  child.on('error', (err) => {
    childClosed = true
    if (closeFallback) {
      clearTimeout(closeFallback)
      closeFallback = null
    }
    finalized = true
    options.abortController?.signal.removeEventListener('abort', onAbort)
    detachHostToken()
    disposeMcpConfig()
    control.rejectAll(err.message)
    queue.finish(err)
  })

  const handle = makeHandle(queue, control, child, options, initPromise, wireLog, killChild)

  // Registered last, once the handle that pushes a token exists. Unregistered
  // on the child's exit, close or spawn error (detachHostToken above), so a
  // rotation never writes to a dead pipe for long.
  if (hostToken && hostTokenSource && !childClosed) {
    const session: HostTokenSession = {
      dir: hostToken.dir,
      token: hostToken.token,
      push: (token) => handle.updateEnvironmentVariables({ CLAUDE_CODE_OAUTH_TOKEN: token })
    }
    hostTokenSession = session
    const detach = hostTokenSource.attach(session)
    detachHostToken = (): void => {
      detachHostToken = (): void => {}
      detach()
    }
  }

  return handle
}

/**
 * A copy of an outbound frame that is safe to keep in the wire log: the values
 * of `update_environment_variables` and the `accessToken` of an
 * `oauth_token_refresh` answer are masked. Everything else is returned as is.
 */
function redactForWireLog(obj: Record<string, unknown>): Record<string, unknown> {
  if (obj.type === 'update_environment_variables' && obj.variables) {
    const masked = Object.fromEntries(
      Object.keys(obj.variables as Record<string, unknown>).map((key) => [key, '[redacted]'])
    )
    return { ...obj, variables: masked }
  }
  if (obj.type === 'control_response') {
    const response = obj.response as { response?: { accessToken?: unknown } } | undefined
    if (typeof response?.response?.accessToken === 'string') {
      return {
        ...obj,
        response: {
          ...response,
          response: { ...response.response, accessToken: '[redacted]' }
        }
      }
    }
  }
  return obj
}

/**
 * The callback's answer as cli.js's response schema `aSr` wants it:
 * `{accessToken}`, or `{accessToken: null, reason}` when a reason was given.
 */
function oauthTokenResponse(answer: string | null | OAuthTokenAnswer): OAuthTokenAnswer {
  if (answer === null || typeof answer === 'string') return { accessToken: answer || null }
  if (answer.accessToken) return { accessToken: answer.accessToken }
  return answer.reason ? { accessToken: null, reason: answer.reason } : { accessToken: null }
}

interface InboundCtx {
  control: ControlChannel
  mcpHost: McpHost
  queue: MessageQueue
  options: QueryOptions
  hookCallbacks: Map<string, HookCallback>
}

async function handleInbound(line: Record<string, unknown>, ctx: InboundCtx): Promise<void> {
  const type = line.type
  if (type === 'control_response') {
    ctx.control.handleResponse(line)
    return
  }
  if (type === 'control_request') {
    void handleControlRequest(line, ctx)
    return
  }
  if (type === 'control_cancel_request') {
    // cli.js cancelled an inbound request it previously sent us. Fire the
    // AbortController for that request_id so our callback (canUseTool,
    // hook, elicitation, oauth) can observe .signal.aborted and bail.
    const rid = line.request_id as string | undefined
    if (rid) ctx.control.cancelInbound(rid)
    return
  }
  try {
    ctx.options.onInboundFrame?.(line)
  } catch {
    /* an observer of the wire must never break it */
  }
  // Everything else flows up to the consumer.
  ctx.queue.push(line as SDKMessage)
}

async function handleControlRequest(line: Record<string, unknown>, ctx: InboundCtx): Promise<void> {
  const request_id = line.request_id as string
  const request = (line.request ?? {}) as { subtype?: string; [k: string]: unknown }
  const subtype = request.subtype

  // Register a per-request AbortController. cli.js can cancel this handler
  // by sending a control_cancel_request with the same request_id. Its
  // .signal is threaded into every callback context so user code can
  // short-circuit when the prompt is no longer relevant.
  const ac = ctx.control.beginInbound(request_id)
  try {
    if (subtype === 'can_use_tool') {
      const result = await handleCanUseTool(request, ctx.options.canUseTool, ac.signal)
      ctx.control.respondSuccess(request_id, result)
      return
    }
    if (subtype === 'mcp_message') {
      const serverName = request.server_name as string
      const message = request.message as Parameters<McpHost['dispatch']>[1]
      const innerMsg = message as { method?: string; id?: string | number | null }
      const isRequest = innerMsg && 'method' in innerMsg && 'id' in innerMsg && innerMsg.id != null
      // Thread the per-request abort signal (xhigh#10). When cli.js cancels this
      // mcp_message (control_cancel_request) or the query is torn down, ac
      // aborts — mcpHost tells the in-process MCP server to cancel the running
      // handler (e.g. a dispatch_agent target) so it stops spending instead of
      // being orphaned, and settles the dispatch with a cancellation error.
      const result = await ctx.mcpHost.dispatch(serverName, message, { signal: ac.signal })
      // cli.js expects the response wrapped as `{ mcp_response: <jsonrpc> }`.
      // For notifications (no id) the SDK synthesizes a dummy RPC result so
      // cli.js sees a well-formed reply.
      const mcp_response =
        isRequest && result ? result : { jsonrpc: '2.0' as const, result: {}, id: 0 }
      ctx.control.respondSuccess(request_id, { mcp_response })
      return
    }

    if (subtype === 'hook_callback') {
      // cli.js fires this when a matcher-registered hook triggers.
      const callback_id = request.callback_id as string
      const cb = ctx.hookCallbacks.get(callback_id)
      if (!cb) {
        ctx.control.respondError(request_id, `No hook callback for id: ${callback_id}`)
        return
      }
      const result = await cb(
        (request.input as Record<string, unknown>) ?? {},
        request.tool_use_id as string | undefined,
        { signal: ac.signal }
      )
      ctx.control.respondSuccess(request_id, (result as Record<string, unknown>) ?? {})
      return
    }

    if (subtype === 'elicitation') {
      // MCP server is asking the user for input.
      if (!ctx.options.onElicitation) {
        ctx.control.respondSuccess(request_id, { action: 'decline' })
        return
      }
      const result = await ctx.options.onElicitation(
        {
          serverName: request.mcp_server_name as string,
          message: request.message,
          mode: request.mode as string | undefined,
          url: request.url as string | undefined,
          elicitationId: request.elicitation_id as string | undefined,
          requestedSchema: request.requested_schema,
          title: request.title as string | undefined,
          displayName: request.display_name as string | undefined,
          description: request.description as string | undefined
        },
        { signal: ac.signal }
      )
      ctx.control.respondSuccess(request_id, (result as Record<string, unknown>) ?? {})
      return
    }

    if (subtype === 'oauth_token_refresh') {
      if (!ctx.options.getOAuthToken) {
        ctx.control.respondError(request_id, 'getOAuthToken callback is not provided.')
        return
      }
      const answer = await ctx.options.getOAuthToken({ signal: ac.signal })
      ctx.control.respondSuccess(request_id, oauthTokenResponse(answer ?? null))
      return
    }

    if (subtype === 'request_user_dialog') {
      // Generic user-dialog prompt. cli.js's default on no response is a
      // multi-second hang; always reply promptly. When the consumer hasn't
      // wired a handler we auto-cancel so the feature at the other end
      // (e.g. tool-use disambiguation) unblocks immediately.
      if (!ctx.options.onUserDialog) {
        ctx.control.respondSuccess(request_id, { behavior: 'cancelled' })
        return
      }
      const result = await ctx.options.onUserDialog(
        {
          dialogKind: request.dialog_kind as string | undefined,
          payload: request.payload,
          toolUseId: request.tool_use_id as string | undefined
        },
        { signal: ac.signal }
      )
      ctx.control.respondSuccess(request_id, (result as Record<string, unknown>) ?? {})
      return
    }

    // Unknown subtype — benign success so cli.js doesn't stall. Gated log
    // so we catch new subtypes that appear upstream without grepping diffs.
    if (process.env.DEBUG_SDK) {
      console.error(`[sdk] unknown inbound control subtype: ${subtype} (request_id=${request_id})`)
    }
    ctx.control.respondSuccess(request_id, {})
  } catch (err) {
    ctx.control.respondError(request_id, (err as Error)?.message ?? 'handler failed')
  } finally {
    ctx.control.endInbound(request_id)
  }
}

async function handleCanUseTool(
  request: Record<string, unknown>,
  callback: CanUseTool | undefined,
  signal: AbortSignal
): Promise<Record<string, unknown>> {
  // cli.js validates the response with a Zod discriminated union over
  // `behavior`:
  //   { behavior: 'allow', updatedInput?, updatedPermissions?, toolUseID? }
  //   { behavior: 'deny', message: string, interrupt?, toolUseID? }
  // `message` is REQUIRED on the deny branch. An earlier revision of this
  // function shipped `{ permitted: boolean, ... }` (the legacy stdin-tool
  // shape, not the control-channel shape) which cli.js rejects with a
  // ZodError — the failure only shows up when the consumer has
  // canUseTool configured AND a tool actually triggers a prompt.
  const toolUseID = request.tool_use_id as string | undefined

  if (!callback) {
    return { behavior: 'allow', toolUseID }
  }
  const toolName = (request.tool_name as string) ?? ''
  const input = (request.input as Record<string, unknown>) ?? {}
  const context = {
    // cli.js-scoped abort: fires if cli.js sends control_cancel_request for
    // this request_id, or if the query is torn down. Callers can observe
    // signal.aborted to dismiss UI prompts that are no longer wanted.
    signal,
    suggestions: request.permission_suggestions as CanUseToolResult['updatedPermissions'],
    blockedPath: request.blocked_path as string | undefined,
    decisionReason: request.decision_reason as string | undefined,
    decisionReasonType: request.decision_reason_type as string | undefined,
    decisionReasonCode: request.decision_reason_code as string | undefined,
    title: request.title as string | undefined,
    displayName: request.display_name as string | undefined,
    description: request.description as string | undefined,
    toolUseId: request.tool_use_id as string | undefined,
    agentId: request.agent_id as string | undefined
  }
  const result: CanUseToolResult = await callback(toolName, input, context)
  if (result.behavior === 'allow') {
    const response: Record<string, unknown> = {
      behavior: 'allow',
      updatedInput: result.updatedInput ?? input,
      toolUseID
    }
    if (result.updatedPermissions !== undefined) {
      response.updatedPermissions = result.updatedPermissions
    }
    return response
  }
  // Deny: `message` is required by cli.js's schema. Callers that omit it
  // would trigger a ZodError and the tool call would hang — coerce to a
  // sensible default so the channel stays consistent even on sloppy
  // consumer code.
  const response: Record<string, unknown> = {
    behavior: 'deny',
    message: result.message ?? 'Denied',
    toolUseID
  }
  if (result.interrupt !== undefined) response.interrupt = result.interrupt
  return response
}

/**
 * Decide whether cli.js's exit should be surfaced as an error.
 *
 * Clean: exit 0 (normal), exit 143 (SIGTERM caught by cli.js then cleaned up —
 * Node reports 128+15 rather than signal name), signal=SIGTERM (direct kill),
 * or we initiated the shutdown ourselves (abort / iterator return / idle
 * timeout — the signal may be lost in translation but intent is clear).
 *
 * Anything else (segfault, syntax error, unhandled throw) is a real crash and
 * gets reported to the user as a session error.
 */
export function isCleanExit(
  code: number | null,
  signal: NodeJS.Signals | null,
  killedByUs: boolean
): boolean {
  return code === 0 || code === 143 || signal === 'SIGTERM' || killedByUs
}

export function makeHandle(
  queue: MessageQueue,
  control: ControlChannel,
  child: ChildProcess,
  options: QueryOptions,
  initResponse: Promise<Record<string, unknown>>,
  wireLog: WireLog,
  killChild: () => void
): QueryHandle {
  const pickInit = async <T>(field: string): Promise<T[]> => {
    const r = await initResponse
    const v = r[field]
    return Array.isArray(v) ? (v as T[]) : []
  }
  const handle: QueryHandle = {
    exited: new Promise<void>((resolve) => {
      child.once('exit', () => resolve())
      // Also emitted when a live child could not be signalled: only a spawn that failed has no pid.
      child.once('error', () => {
        if (child.pid === undefined) resolve()
      })
    }),
    [Symbol.asyncIterator](): AsyncIterator<SDKMessage> {
      return {
        next: () => queue.next(),
        return: async () => {
          killChild()
          return { value: undefined, done: true }
        }
      }
    },
    // --- Turn / session control -------------------------------------------
    interrupt: () => control.request({ subtype: 'interrupt' }),
    endSession: () =>
      // cli.js's `end_session` subtype is a cleaner shutdown than SIGTERM —
      // the main loop `break`s out gracefully after completing any final
      // flush. Host should still observe the child's exit event afterwards.
      control.request({ subtype: 'end_session' }, { timeoutMs: 5_000 }),
    setPermissionMode: (mode: PermissionMode) =>
      control.request({ subtype: 'set_permission_mode', mode }),
    setModel: (model?: string) => control.request({ subtype: 'set_model', model }),
    setMaxThinkingTokens: (max_thinking_tokens: number | null) =>
      control.request({ subtype: 'set_max_thinking_tokens', max_thinking_tokens }),
    applyFlagSettings: (settings: Record<string, unknown>) =>
      control.request({ subtype: 'apply_flag_settings', settings }),
    getSettings: () => control.request({ subtype: 'get_settings' }),
    rewindFiles: (user_message_id: string, opts?: { dryRun?: boolean }) =>
      control.request({
        subtype: 'rewind_files',
        user_message_id,
        dry_run: opts?.dryRun
      }),
    // Native take-back of a queued user message by the `uuid` its frame
    // carried. `{cancelled:false}` is a SUCCESS answer (cli.js does not hold
    // that uuid), so anything short of an explicit `true` reads as not taken.
    cancelAsyncMessage: (message_uuid: string) =>
      control
        .request<{ cancelled?: boolean } | null>({ subtype: 'cancel_async_message', message_uuid })
        .then((r) => ({ cancelled: r?.cancelled === true })),
    seedReadState: (path: string, mtime: number) =>
      control.request({ subtype: 'seed_read_state', path, mtime }),
    enableRemoteControl: (enabled: boolean, opts?: { name?: string }) =>
      control.request({ subtype: 'remote_control', enabled, name: opts?.name }),
    generateSessionTitle: (description: string, opts?: { persist?: boolean }) =>
      control.request({
        subtype: 'generate_session_title',
        description,
        persist: opts?.persist
      }),
    askSideQuestion: (question: string) =>
      control
        .request<{ response?: string | null; synthetic?: boolean } | null>({
          subtype: 'side_question',
          question
        })
        .then((r) => r?.response ?? null),
    launchUltrareview: (args: unknown, opts?: { confirm?: boolean }) =>
      control.request({ subtype: 'ultrareview_launch', args, confirm: opts?.confirm }),
    stopTask: (task_id: string) => control.request({ subtype: 'stop_task', task_id }),
    // Native `background_tasks` (the control-request Ctrl+B). With a
    // tool_use_id the SUCCESS payload is `{backgrounded}`: false when no
    // foreground task with that id is registered — not yet (a foreground Bash
    // registers seconds after its tool_use), already backgrounded, or finished.
    backgroundTask: (tool_use_id: string) =>
      control
        .request<{ backgrounded?: boolean } | null>({ subtype: 'background_tasks', tool_use_id })
        .then((r) => ({ backgrounded: r?.backgrounded === true })),
    dictate: (request: DictateRequest, timeoutMs: number) =>
      control
        .request<Partial<DictateReply> | null>({ subtype: 'dictate', ...request }, { timeoutMs })
        .then((r) => ({
          ...r,
          status: typeof r?.status === 'string' ? r.status : 'unavailable',
          text: typeof r?.text === 'string' ? r.text : ''
        })),
    // Native since 2.1.177. `skip_behaviors` skips cli.js's scan of every
    // transcript touched in the last seven days (~600 ms → ~1 ms); the scan
    // only fills the response's `behaviors`, which parseUsageResponse never
    // reads — the usage meter needs the rate limits alone.
    getUsage: () =>
      control
        .request<Record<string, unknown> | null>({ subtype: 'get_usage', skip_behaviors: true })
        .then((r) => r ?? {}),
    // `detail` (2.1.333+): 'full', cli.js's default, counts every category with the
    // token-count API; 'summary' answers from the last response's usage and local estimates.
    getContextUsage: (opts?: { detail?: 'summary' | 'full' }) =>
      control
        .request<Record<string, unknown> | null>({
          subtype: 'get_context_usage',
          ...(opts?.detail ? { detail: opts.detail } : {})
        })
        .then((r) => r ?? {}),
    updateEnvironmentVariables: (variables: Record<string, string>) =>
      control.updateEnvironmentVariables(variables).then(
        () => true,
        (err: Error) => {
          // Keys only: the values are credentials.
          const text = `[sdk] update_environment_variables (${Object.keys(variables).join(', ')}) failed: ${err?.message ?? err}`
          console.warn(text)
          options.stderr?.(Buffer.from(`${text}\n`))
          return false
        }
      ),

    // --- MCP servers ------------------------------------------------------
    mcpServerStatus: () =>
      control
        .request<{ mcpServers?: unknown[] } | unknown[] | null>({ subtype: 'mcp_status' })
        .then((r) => {
          if (Array.isArray(r)) return r
          const resp = (r ?? {}) as { mcpServers?: unknown[] }
          return resp.mcpServers ?? []
        }),
    toggleMcpServer: (serverName: string, enabled: boolean) =>
      control.request({ subtype: 'mcp_toggle', serverName, enabled }),
    reconnectMcpServer: (serverName: string) =>
      control.request({ subtype: 'mcp_reconnect', serverName }),
    setMcpServers: (servers: Record<string, McpServerConfig>) => {
      const { cliServers, sdkServers } = splitMcpServers(servers)
      return control.request({
        subtype: 'mcp_set_servers',
        servers: cliServers,
        sdkMcpServers: Object.keys(sdkServers)
      })
    },
    enableChannel: (serverName: string) =>
      control.request({ subtype: 'channel_enable', serverName }),
    mcpAuthenticate: (serverName: string) =>
      // Long-lived: blocks on user completing OAuth flow in a browser.
      control.request({ subtype: 'mcp_authenticate', serverName }, { timeoutMs: 0 }),
    mcpClearAuth: (serverName: string) =>
      control.request({ subtype: 'mcp_clear_auth', serverName }),
    mcpSubmitOAuthCallbackUrl: (serverName: string, callbackUrl: string) =>
      control.request({ subtype: 'mcp_oauth_callback_url', serverName, callbackUrl }),

    // --- Claude OAuth -----------------------------------------------------
    // All three are user-driven and can take minutes; never timeout.
    claudeAuthenticate: (loginWithClaudeAi: boolean) =>
      control.request({ subtype: 'claude_authenticate', loginWithClaudeAi }, { timeoutMs: 0 }),
    claudeOAuthCallback: (authorizationCode: string, state: string) =>
      control.request(
        { subtype: 'claude_oauth_callback', authorizationCode, state },
        { timeoutMs: 0 }
      ),
    claudeOAuthWaitForCompletion: () =>
      control.request({ subtype: 'claude_oauth_wait_for_completion' }, { timeoutMs: 0 }),

    // --- Plugins ----------------------------------------------------------
    reloadPlugins: () => control.request({ subtype: 'reload_plugins' }),

    // --- Initialization accessors (cached from initialize response) ------
    // cli.js doesn't expose these as dedicated control_request subtypes —
    // the values come bundled inside the `initialize` response.
    initializationResult: () => initResponse,
    supportedModels: () => pickInit<unknown>('models'),
    supportedCommands: () => pickInit<unknown>('commands'),
    supportedAgents: () => pickInit<unknown>('agents'),

    // --- Diagnostics ------------------------------------------------------
    /** Snapshot the per-query wire-log ring buffer (every ndjson line the
     *  harness has read from or written to cli.js). Shallow copy — callers
     *  may mutate. Intended for debug dumps on unexpected session state. */
    wireLog: () => wireLog.snapshot()
  }
  void options
  return handle
}
