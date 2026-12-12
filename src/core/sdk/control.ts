/**
 * Control channel: the request/response dance between the host (us) and
 * cli.js over the same newline-delimited JSON stream used for messages.
 *
 * Outgoing control request envelope:
 *   { type: 'control_request', request_id, request: { subtype, ...fields } }
 *
 * Incoming response envelope:
 *   { type: 'control_response', response: { subtype, request_id, response? | error? } }
 */
import { randomUUID } from 'node:crypto'
import type { NdjsonWriter, JsonLine } from './protocol'

export interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  /** Cancels the timeout timer when the response arrives. */
  clearTimer?: () => void
}

/**
 * Hooks supplied by the caller so the channel can (a) re-dispatch pending
 * permission requests that cli.js bundled inside an error response, and
 * (b) cancel in-flight inbound handlers when cli.js sends a
 * control_cancel_request.
 */
export interface ControlChannelHooks {
  onPendingPermissionRequests?: (requests: JsonLine[]) => void
}

/** Per-request options. `timeoutMs: 0` disables the timeout (use for
 * inherently long-lived operations like oauth_wait_for_completion). */
export interface RequestOptions {
  timeoutMs?: number
}

/**
 * cli.js answered a control_request with an error. `code` is its
 * `error_code` when it sent one: `unsupported_request` for a subtype this
 * build does not handle (an unpatched binary's `dictate`, ADR-127).
 */
export class ControlRequestError extends Error {
  constructor(
    message: string,
    readonly code?: string
  ) {
    super(message)
    this.name = 'ControlRequestError'
  }
}

/**
 * What a `DEBUG_SDK` print may show of a control_request: a `dictate` one's
 * audio (`pcm`) is masked. Microphone content is never written anywhere
 * (security.md §Audit), a debug print included.
 */
export function redactControlRequest(request: Record<string, unknown>): Record<string, unknown> {
  if (request.subtype === 'dictate' && typeof request.pcm === 'string') {
    return { ...request, pcm: `[${request.pcm.length} b64 chars]` }
  }
  return request
}

/** What a print may show of a `dictate` answer: the transcript is masked like the audio. */
export function redactDictateResponse(response: unknown): unknown {
  if (!response || typeof response !== 'object') return response
  const r = response as Record<string, unknown>
  return {
    ...r,
    ...(typeof r.text === 'string' ? { text: `[${r.text.length} chars]` } : {}),
    ...(typeof r.interim === 'string' ? { interim: `[${r.interim.length} chars]` } : {})
  }
}

/**
 * Default timeout for control_requests. Most cli.js subtypes should respond
 * within a few hundred ms; anything blocked for 30s is almost certainly a
 * hang — surface it as an error rather than leaking a pending promise.
 *
 * Long-lived subtypes (mcp_authenticate, claude_oauth_wait_for_completion,
 * interrupt while a long tool is running) should override via
 * `request(payload, { timeoutMs: 0 })`.
 */
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000

export class ControlChannel {
  private readonly pending = new Map<string, PendingRequest>()
  /**
   * Per-inbound-request AbortControllers. Keyed by the cli.js-supplied
   * request_id so we can abort exactly that handler when cli.js sends a
   * control_cancel_request, and so cleanup() can fire them all.
   */
  private readonly inbound = new Map<string, AbortController>()

  constructor(
    private readonly writer: NdjsonWriter,
    private readonly hooks: ControlChannelHooks = {}
  ) {}

  /**
   * Send a control_request and await its response. Returns the outer
   * `response` object so callers can pick fields like `.mcpServers` or
   * `.title` off it.
   *
   * Generic `T` is a convenience so callers can say
   *   `request<{ mcpServers: unknown[] }>({...})`
   * and skip the cast at the call site. No runtime validation — cli.js's
   * response shape is still a trust-the-peer deal.
   */
  request<T = unknown>(request: Record<string, unknown>, opts: RequestOptions = {}): Promise<T> {
    const request_id = this.newId()
    const subtype = (request as { subtype?: string }).subtype ?? '<unknown>'
    if (process.env.DEBUG_SDK) {
      console.error(
        `[sdk] → control_request ${request_id} ${JSON.stringify(redactControlRequest(request)).slice(0, 200)}`
      )
    }
    return this.send<T>(
      request_id,
      { type: 'control_request', request_id, request },
      `control_request ${subtype}`,
      { ...opts, ...(subtype === 'dictate' ? { redact: redactDictateResponse } : {}) }
    )
  }

  /**
   * Write an `update_environment_variables` frame and await cli.js's
   * `control_response` for it (docs/protocol-cc/06 §6.7).
   *
   * Not a `control_request`: the frame is its own top-level type, and cli.js
   * answers it with a `control_response` only when it carries a `request_id`
   * (`processLine`, `.cache/pristine-cli.js` @22073210). The id is what lets
   * the host tell an applied update from one that never landed. The values are
   * never logged: the one variable this carries today is an OAuth token.
   */
  updateEnvironmentVariables(
    variables: Record<string, string>,
    opts: RequestOptions = {}
  ): Promise<void> {
    const request_id = this.newId()
    if (process.env.DEBUG_SDK) {
      console.error(
        `[sdk] → update_environment_variables ${request_id} (${Object.keys(variables).join(', ')})`
      )
    }
    return this.send<unknown>(
      request_id,
      { type: 'update_environment_variables', variables, request_id },
      'update_environment_variables',
      opts
    ).then(() => undefined)
  }

  /** Register `request_id` as pending, write `frame`, and settle on its response. */
  private send<T>(
    request_id: string,
    frame: JsonLine,
    label: string,
    opts: RequestOptions & { redact?: (response: unknown) => unknown }
  ): Promise<T> {
    const timeoutMs = opts.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null
      const clearTimer = (): void => {
        if (timer !== null) {
          clearTimeout(timer)
          timer = null
        }
      }
      this.pending.set(request_id, {
        resolve: (value) => {
          clearTimer()
          if (process.env.DEBUG_SDK) {
            const shown = opts.redact ? opts.redact(value) : value
            console.error(
              `[sdk] ← control_response ${request_id} ${JSON.stringify(shown).slice(0, 200)}`
            )
          }
          resolve(value as T)
        },
        reject: (err) => {
          clearTimer()
          if (process.env.DEBUG_SDK) {
            console.error(`[sdk] ← control_error ${request_id} ${err.message}`)
          }
          reject(err)
        },
        clearTimer
      })
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          const pending = this.pending.get(request_id)
          if (!pending) return
          this.pending.delete(request_id)
          pending.reject(new Error(`${label} (${request_id}) timed out after ${timeoutMs}ms`))
        }, timeoutMs)
      }
      // If the write doesn't land (child gone / stdin ended), reject NOW rather
      // than leaving the entry pending. Without this a request on a stale handle
      // waited the full timeout — and `timeoutMs: 0` subtypes (oauth /
      // mcp_authenticate) waited forever, sticking auth flows in 'authorizing'
      // when the child died between handle-capture and the call (M-CL2).
      const wrote = this.writer.write(frame)
      if (!wrote) {
        const pending = this.pending.get(request_id)
        if (pending) {
          this.pending.delete(request_id)
          pending.reject(new Error(`${label} (${request_id}) failed: stream not writable`))
        }
      }
    })
  }

  /**
   * Process an incoming control_response line. Returns true if it matched
   * a pending request.
   */
  handleResponse(line: JsonLine): boolean {
    if (line.type !== 'control_response') return false
    const resp = (line.response ?? {}) as {
      subtype?: string
      request_id?: string
      response?: unknown
      error?: string
      error_code?: unknown
      pending_permission_requests?: JsonLine[]
    }
    const id = resp.request_id
    if (!id) return false
    const pending = this.pending.get(id)
    if (!pending) return false
    this.pending.delete(id)
    if (resp.subtype === 'error') {
      pending.reject(
        new ControlRequestError(
          resp.error ?? 'control request failed',
          typeof resp.error_code === 'string' ? resp.error_code : undefined
        )
      )
      // cli.js may ride pending can_use_tool requests on top of an error
      // response when they were blocked by whatever we tried to change.
      // Hand them to the caller so the user's canUseTool callback still
      // fires for each — otherwise the prompts are silently dropped and
      // the tool call hangs forever.
      if (Array.isArray(resp.pending_permission_requests)) {
        try {
          this.hooks.onPendingPermissionRequests?.(resp.pending_permission_requests)
        } catch {
          /* ignore; we don't want hook errors to poison the channel */
        }
      }
    } else {
      pending.resolve(resp.response ?? null)
    }
    return true
  }

  // ---------------------------------------------------------------------
  // Inbound request lifecycle — cancel support
  // ---------------------------------------------------------------------

  /**
   * Register an AbortController for an inbound control_request so that a
   * subsequent control_cancel_request with the same id can abort its
   * handler. Must be paired with `endInbound(request_id)` in a finally.
   */
  beginInbound(request_id: string): AbortController {
    const ac = new AbortController()
    this.inbound.set(request_id, ac)
    return ac
  }

  endInbound(request_id: string): void {
    this.inbound.delete(request_id)
  }

  /** Abort the handler for a given inbound request. Silent no-op if done. */
  cancelInbound(request_id: string): void {
    const ac = this.inbound.get(request_id)
    if (ac) {
      this.inbound.delete(request_id)
      ac.abort()
    }
  }

  /** Abort every outstanding inbound handler. */
  abortAllInbound(): void {
    for (const ac of this.inbound.values()) {
      try {
        ac.abort()
      } catch {
        /* ignore */
      }
    }
    this.inbound.clear()
  }

  /** Send a control_response (host → child) correlating to an inbound request. */
  respondSuccess(request_id: string, response: unknown): void {
    this.writer.write({
      type: 'control_response',
      response: { subtype: 'success', request_id, response }
    })
  }

  respondError(request_id: string, error: string): void {
    this.writer.write({
      type: 'control_response',
      response: { subtype: 'error', request_id, error }
    })
  }

  /** Reject all outstanding requests + abort all inbound handlers on shutdown. */
  rejectAll(reason: string): void {
    for (const [, p] of this.pending) {
      p.clearTimer?.()
      p.reject(new Error(reason))
    }
    this.pending.clear()
    this.abortAllInbound()
  }

  private newId(): string {
    // Match the SDK's request_id flavor — a short random token is enough;
    // uniqueness is required within this process, not globally.
    return randomUUID().slice(0, 13)
  }
}
