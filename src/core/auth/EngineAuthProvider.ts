/**
 * EngineAuthProvider — per-engine auth abstraction (ADR-021 / Phase 4 + 5c update).
 *
 * One implementation per engine. Capability-gated:
 *   - signIn/submitCode/cancelSignIn → capabilities.auth.canDriveLogin
 *   - addAccount/switchAccount/deleteAccount → capabilities.auth.multiAccount
 *   - listVendorAuthOptions/setVendorApiKey/oauthAuthorize/oauthCallback/removeVendorAuth
 *     → capabilities.auth.canDriveLogin (multi-vendor engines like opencode)
 *
 * Claude's implementation (ClaudeAuthProvider) wraps the existing AuthManager +
 * AccountManager unchanged — no behavior change for Claude.
 *
 * ADR-021 update (Phase 5c): added per-vendor auth methods for multi-vendor engines
 * (opencode). Claude does NOT implement these; they are optional and gated.
 */

import type {
  VendorId,
  VendorAuthMap,
  VendorAuthOption,
  VendorDeviceCodeStart,
  VendorDeviceCodeStatus,
  AuthFlowState,
  AccountsState
} from '../../shared/types'

export interface EngineAuthProvider {
  /** Probe all vendors for this engine. Always available. */
  probe(): Promise<VendorAuthMap>

  // --- Driven login (capabilities.auth.canDriveLogin) ---
  /**
   * `opts.remote` (ADR-057): a remote-initiated sign-in must not open a browser
   * on the host — the host surfaces `manualUrl` on the returned state instead.
   * Desktop callers pass nothing and get the byte-identical host-browser flow.
   */
  signIn?(opts?: { remote?: boolean }): Promise<AuthFlowState>
  /** `flowId`: the flow the code answers, where the provider keys its flows (`AuthFlowState.flowId`). */
  submitCode?(code: string, flowId?: string): Promise<AuthFlowState>
  cancelSignIn?(flowId?: string): Promise<void>
  /**
   * Where a driven sign-in is now, for a flow whose outcome can outlast one invoke (Antigravity's:
   * agy may still be finishing after `submitCode` answered `authorizing`). Never carries a token.
   */
  signInStatus?(flowId?: string): Promise<AuthFlowState>

  // --- Multi-account (capabilities.auth.multiAccount) ---
  /** `opts.remote` threads through to the new account's sign-in (ADR-057), same as {@link signIn}. */
  addAccount?(opts?: { remote?: boolean }): Promise<AccountsState>
  switchAccount?(id: string): Promise<AccountsState>
  deleteAccount?(id: string): Promise<AccountsState>

  // --- Per-vendor auth (multi-vendor engines like opencode; canDriveLogin) ---

  /** GET /provider/auth — the auth-option catalog per vendor. */
  listVendorAuthOptions?(): Promise<Record<VendorId, VendorAuthOption[]>>

  /** PUT /auth/{vendorId} {type:'api', key} — store an API key for a vendor. */
  setVendorApiKey?(vendorId: VendorId, key: string): Promise<void>

  /**
   * Which vendor ids have stored credentials, read from the engine's own auth
   * store. READ-ONLY: returns only ids + credential kind, never key material.
   */
  listVendorCredentialIds?(): Promise<Record<VendorId, 'api' | 'oauth'>>

  /**
   * POST /provider/{vendorId}/oauth/authorize — start an OAuth flow.
   * Returns the URL to open plus instructions for the user.
   */
  oauthAuthorize?(
    vendorId: VendorId,
    method: number,
    inputs?: Record<string, string>
  ): Promise<{ url: string; method: 'auto' | 'code'; instructions: string }>

  /**
   * Start a DEVICE-CODE sign-in for a vendor (ADR-068 §3, Slice 7). Only pi
   * implements it, and only for `openai-codex` — the same vendor gate
   * `oauthAuthorize` applies. It also starts the HOST-SIDE wait, so the caller
   * follows it with `deviceCodeStatus()` rather than holding an invoke open for
   * fifteen minutes (the web transport times an invoke out at thirty seconds).
   */
  deviceCodeStart?(vendorId: VendorId): Promise<VendorDeviceCodeStart>

  /** Where the wait `deviceCodeStart` began has got to. Never carries a token. */
  deviceCodeStatus?(): Promise<VendorDeviceCodeStatus>

  /**
   * POST /provider/{vendorId}/oauth/callback — submit the paste code.
   * Returns true on success.
   */
  oauthCallback?(vendorId: VendorId, method: number, code?: string): Promise<boolean>

  /** DELETE /auth/{vendorId} — remove credentials for a vendor. */
  removeVendorAuth?(vendorId: VendorId): Promise<void>

  /**
   * Abandon an in-flight OAuth flow started via oauthAuthorize, releasing any
   * resources held open across the authorize → callback handshake (e.g. the
   * server process hosting the loopback redirect). Safe to call with no active
   * flow.
   */
  cancelVendorOauth?(): Promise<void>
}
