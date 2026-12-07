import type { EngineId } from '../engine'
import type {
  AuthFlowState,
  VendorAuthMap,
  VendorAuthOption,
  VendorDeviceCodeStart,
  VendorDeviceCodeStatus
} from '../auth'

/** Engine-routed per-vendor auth API (opencode's multi-vendor auth model). */
export interface VendorAuthAPI {
  /**
   * Start an engine's own driven sign-in (S7: Antigravity's `agy acp --login`). `manualUrl` on the
   * answer is the link the CLIENT opens; `error` status says why it could not start.
   */
  engineAuthSignIn(engineId: EngineId): Promise<AuthFlowState>
  /**
   * Relay the code the sign-in page showed (or the page's address), once, to flow `flowId` (the
   * `flowId` the start answered). Answers the outcome, or
   * `authorizing` while the engine is still finishing: then poll {@link engineAuthSignInStatus}.
   */
  engineAuthSubmitCode(engineId: EngineId, code: string, flowId: string): Promise<AuthFlowState>
  /** Where flow `flowId` is now (one that is not the current flow has ended). Never carries a token. */
  engineAuthSignInStatus(engineId: EngineId, flowId?: string): Promise<AuthFlowState>
  /** Abandon flow `flowId`. Another flow's id, or none running, does nothing. */
  engineAuthCancel(engineId: EngineId, flowId: string): Promise<void>
  /** Probe all vendors for a given engine. */
  vendorAuthProbe(engineId: EngineId): Promise<VendorAuthMap>
  /** List per-vendor auth options (GET /provider/auth). */
  vendorAuthListOptions(engineId: EngineId): Promise<Record<string, VendorAuthOption[]>>
  /**
   * Which vendor ids have stored credentials in the engine's own auth store
   * (read-only file peek — ids + credential kind only, never key material).
   */
  vendorAuthListKeys(engineId: EngineId): Promise<Record<string, 'api' | 'oauth'>>
  /** Set an API key for a vendor. */
  vendorAuthSetKey(engineId: EngineId, vendorId: string, key: string): Promise<void>
  /** Start an OAuth flow for a vendor. Returns the URL to open + instructions. */
  vendorAuthOauthAuthorize(
    engineId: EngineId,
    vendorId: string,
    method: number,
    inputs?: Record<string, string>
  ): Promise<{ url: string; method: 'auto' | 'code'; instructions: string }>
  /**
   * Start a DEVICE-CODE sign-in for a vendor (ADR-068 §3, Slice 7 — ChatGPT via
   * pi's `openai-codex` today). This ALSO starts the host-side wait; the caller
   * follows it with {@link vendorAuthDeviceCodeStatus}, never with a long
   * `vendorAuthOauthCallback` invoke.
   */
  vendorAuthDeviceCodeStart(engineId: EngineId, vendorId: string): Promise<VendorDeviceCodeStart>
  /**
   * How the started device-code sign-in is going. Polled; never carries a token.
   * See {@link VendorDeviceCodeStatus} for why the wait is not one long invoke.
   */
  vendorAuthDeviceCodeStatus(engineId: EngineId): Promise<VendorDeviceCodeStatus>
  /** Submit the OAuth code (paste-code flow). Omit code for auto/loopback flow. */
  vendorAuthOauthCallback(
    engineId: EngineId,
    vendorId: string,
    method: number,
    code?: string
  ): Promise<boolean>
  /** Remove auth credentials for a vendor. */
  vendorAuthRemove(engineId: EngineId, vendorId: string): Promise<void>
  /**
   * Abandon an in-flight vendor OAuth flow, releasing resources held open across
   * the authorize → callback handshake (e.g. the loopback-hosting server). Safe
   * to call with no active flow.
   */
  vendorAuthOauthCancel(engineId: EngineId): Promise<void>
}
