/**
 * AcpClient — the typed Agent Client Protocol v1 surface over an {@link AcpConnection}: one method
 * per agent-side method ClaudeUI calls, and typed registration for what the agent calls back
 * (session updates, permission requests, elicitations). Engine-agnostic: no session state, no
 * policy. Wire types: `./acp-protocol`.
 */
import { hostAppVersion } from '../host'
import { logger } from '../services/logger'
import type { AcpConnection, AcpIncomingRequestContext, AcpRequestOptions } from './AcpConnection'
import {
  ACP_AGENT_METHODS,
  ACP_CLIENT_METHODS,
  ACP_PROTOCOL_VERSION,
  type AcpAuthenticateRequest,
  type AcpAuthenticateResponse,
  type AcpCancelNotification,
  type AcpClientCapabilities,
  type AcpCloseSessionRequest,
  type AcpCloseSessionResponse,
  type AcpCreateElicitationRequest,
  type AcpCreateElicitationResponse,
  type AcpInitializeRequest,
  type AcpInitializeResponse,
  type AcpListSessionsRequest,
  type AcpListSessionsResponse,
  type AcpLoadSessionRequest,
  type AcpLoadSessionResponse,
  type AcpLogoutRequest,
  type AcpLogoutResponse,
  type AcpNewSessionRequest,
  type AcpNewSessionResponse,
  type AcpPromptRequest,
  type AcpPromptResponse,
  type AcpRequestPermissionOutcome,
  type AcpRequestPermissionRequest,
  type AcpRequestPermissionResponse,
  type AcpResumeSessionRequest,
  type AcpResumeSessionResponse,
  type AcpSessionNotification,
  type AcpSessionUpdate,
  type AcpSetSessionConfigOptionRequest,
  type AcpSetSessionConfigOptionResponse,
  type AcpSetSessionModeRequest,
  type AcpSetSessionModeResponse
} from './acp-protocol'

const LOG = 'AcpClient'

/** The name ClaudeUI gives itself in `initialize.clientInfo`. */
export const ACP_CLIENT_NAME = 'ClaudeUI'

/**
 * ClaudeUI implements no client-side file system or terminal, so it says so; every other client
 * capability is opt-in, added by the slice that implements it.
 */
function clientCapabilities(): AcpClientCapabilities {
  return { fs: { readTextFile: false, writeTextFile: false }, terminal: false }
}

/**
 * One `session/update`. Unknown kinds arrive as they are (narrow with `isKnownSessionUpdate`);
 * `notification` is the whole frame, for its `_meta`.
 */
export type AcpSessionUpdateListener = (
  sessionId: string,
  update: AcpSessionUpdate,
  notification: AcpSessionNotification
) => void

/** Decides a `session/request_permission`; the client wraps the outcome as the response. */
export type AcpPermissionHandler = (
  request: AcpRequestPermissionRequest,
  ctx: AcpIncomingRequestContext
) => Promise<AcpRequestPermissionOutcome>

export type AcpElicitationHandler = (
  request: AcpCreateElicitationRequest,
  ctx: AcpIncomingRequestContext
) => Promise<AcpCreateElicitationResponse>

function isSessionNotification(params: unknown): params is AcpSessionNotification {
  if (typeof params !== 'object' || params === null) return false
  const { sessionId, update } = params as Record<string, unknown>
  return (
    typeof sessionId === 'string' &&
    typeof update === 'object' &&
    update !== null &&
    typeof (update as Record<string, unknown>).sessionUpdate === 'string'
  )
}

export class AcpClient {
  constructor(readonly connection: AcpConnection) {}

  /**
   * The handshake. Throws when the agent answers with a protocol version other than ClaudeUI's
   * (ACP: the client should then close the connection; the caller owns it).
   */
  async initialize(opts?: AcpRequestOptions): Promise<AcpInitializeResponse> {
    const version = hostAppVersion()
    const params: AcpInitializeRequest = {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: clientCapabilities(),
      clientInfo: { name: ACP_CLIENT_NAME, ...(version !== 'unknown' ? { version } : {}) }
    }
    const response = await this.connection.request<AcpInitializeResponse>(
      ACP_AGENT_METHODS.initialize,
      params,
      opts
    )
    if (response?.protocolVersion !== ACP_PROTOCOL_VERSION) {
      throw new Error(
        `ACP agent speaks protocol version ${String(response?.protocolVersion)}; ` +
          `ClaudeUI speaks ${ACP_PROTOCOL_VERSION}`
      )
    }
    return response
  }

  authenticate(
    params: AcpAuthenticateRequest,
    opts?: AcpRequestOptions
  ): Promise<AcpAuthenticateResponse> {
    return this.connection.request(ACP_AGENT_METHODS.authenticate, params, opts)
  }

  logout(params: AcpLogoutRequest = {}, opts?: AcpRequestOptions): Promise<AcpLogoutResponse> {
    return this.connection.request(ACP_AGENT_METHODS.logout, params, opts)
  }

  newSession(
    params: AcpNewSessionRequest,
    opts?: AcpRequestOptions
  ): Promise<AcpNewSessionResponse> {
    return this.connection.request(ACP_AGENT_METHODS.sessionNew, params, opts)
  }

  /** Replays the history as `session/update`s before it resolves. */
  loadSession(
    params: AcpLoadSessionRequest,
    opts?: AcpRequestOptions
  ): Promise<AcpLoadSessionResponse> {
    return this.connection.request(ACP_AGENT_METHODS.sessionLoad, params, opts)
  }

  /** Reattaches without a replay. */
  resumeSession(
    params: AcpResumeSessionRequest,
    opts?: AcpRequestOptions
  ): Promise<AcpResumeSessionResponse> {
    return this.connection.request(ACP_AGENT_METHODS.sessionResume, params, opts)
  }

  listSessions(
    params: AcpListSessionsRequest = {},
    opts?: AcpRequestOptions
  ): Promise<AcpListSessionsResponse> {
    return this.connection.request(ACP_AGENT_METHODS.sessionList, params, opts)
  }

  closeSession(
    params: AcpCloseSessionRequest,
    opts?: AcpRequestOptions
  ): Promise<AcpCloseSessionResponse> {
    return this.connection.request(ACP_AGENT_METHODS.sessionClose, params, opts)
  }

  /**
   * One turn: resolves with the stop reason once the agent is done (updates stream meanwhile).
   * Stop a turn with {@link cancel}, not with `opts.signal`: the agent then answers `cancelled`.
   */
  prompt(params: AcpPromptRequest, opts?: AcpRequestOptions): Promise<AcpPromptResponse> {
    return this.connection.request(ACP_AGENT_METHODS.sessionPrompt, params, opts)
  }

  /** `session/cancel` (a notification): the running prompt resolves `{stopReason: 'cancelled'}`. */
  cancel(params: AcpCancelNotification): Promise<void> {
    return this.connection.notify(ACP_AGENT_METHODS.sessionCancel, params)
  }

  setMode(
    params: AcpSetSessionModeRequest,
    opts?: AcpRequestOptions
  ): Promise<AcpSetSessionModeResponse> {
    return this.connection.request(ACP_AGENT_METHODS.sessionSetMode, params, opts)
  }

  setConfigOption(
    params: AcpSetSessionConfigOptionRequest,
    opts?: AcpRequestOptions
  ): Promise<AcpSetSessionConfigOptionResponse> {
    return this.connection.request(ACP_AGENT_METHODS.sessionSetConfigOption, params, opts)
  }

  /** Every `session/update`, in arrival order. Returns an unsubscribe function. */
  onSessionUpdate(listener: AcpSessionUpdateListener): () => void {
    return this.connection.onNotification((method, params) => {
      if (method !== ACP_CLIENT_METHODS.sessionUpdate) return
      if (!isSessionNotification(params)) {
        logger.warn(LOG, 'Malformed session/update dropped (no sessionId or update kind)')
        return
      }
      listener(params.sessionId, params.update, params)
    })
  }

  /**
   * Answer `session/request_permission` with `handler`. `ctx.signal` aborts when the agent
   * withdraws the request or the connection closes. Returns a function that removes the handler.
   */
  onPermissionRequest(handler: AcpPermissionHandler): () => void {
    return this.connection.setRequestHandler(
      ACP_CLIENT_METHODS.sessionRequestPermission,
      async (params, ctx): Promise<AcpRequestPermissionResponse> => ({
        outcome: await handler(params as AcpRequestPermissionRequest, ctx)
      })
    )
  }

  /**
   * Answer `elicitation/create` with `handler`. Only reaches ClaudeUI once `initialize` advertises
   * the elicitation capability (a later slice). Returns a function that removes the handler.
   */
  onElicitation(handler: AcpElicitationHandler): () => void {
    return this.connection.setRequestHandler(ACP_CLIENT_METHODS.elicitationCreate, (params, ctx) =>
      handler(params as AcpCreateElicitationRequest, ctx)
    )
  }
}
