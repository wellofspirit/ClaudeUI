/**
 * AntigravityAuthProvider: the `EngineAuthProvider` for Antigravity (`agy`; S6 Part D, ADR-021,
 * ADR-070, ADR-124).
 *
 * It reads, stores, passes and refreshes NO credential. agy keeps its own sign-in (the system
 * keyring); the state here is only what agy answered a session call
 * (`src/core/antigravity/agy-probe.ts`), and the plan label is the `_meta.antigravity.tier` a
 * `session/new` answer carried (`src/core/antigravity/model-discovery.ts`). Anything that would
 * hand agy a credential (an API key in its environment) is a Critical change, not this file.
 *
 * Sign-in (S7, owner ruling 2026-12-04): `signIn`/`submitCode`/`cancelSignIn`/`signInStatus` drive
 * agy's OWN `agy acp --login` in the background (`src/core/antigravity/agy-sign-in.ts`). `signIn`
 * answers agy's Google link as `manualUrl` (the client opens it; the host never opens a browser);
 * `submitCode` writes the one-time code the user pasted to agy's stdin once (never stored or
 * logged) and answers the outcome, or `authorizing` while agy is still finishing (the caller polls
 * `signInStatus`). Each flow carries a `flowId` that submit, cancel and status must name. agy exiting 0 is success, followed by the re-probe whose resolution signal
 * emits `provider:auth-resolved`. So `capabilities.auth.canDriveLogin` is true. Never `logout` or
 * `authenticate`: the auxiliary job API cannot send them.
 *
 * One vendor, `google` (`AGY_AUTH_PROVIDER_ID` is `antigravity:google`):
 *  - signed in: `authenticated`, the plan's name as the label ("Google AI Pro"); billing from the
 *    plan (`agyTierBilling`: a free plan is `free`, a paid one `subscription`, anything else or no
 *    plan `unknown`). The plan is the last one agy named (a live start refreshes it); it is not
 *    keyed by account, since ClaudeUI learns no account identity from agy;
 *  - signed out: `unauthenticated`, `requiresLogin`, agy's text as `error`;
 *  - no answer: `unknown` with the error, which never renders as signed out (ADR-021 "Probe");
 *  - no agy: `unknown`, `notInstalled`.
 */
import type { AuthFlowState, AuthStatus, VendorAuthMap } from '../../shared/types'
import { probeAgyAccount, type AgyProbeResult } from '../antigravity/agy-probe'
import { agySignIn, type AgySignIn, type AgySignInState } from '../antigravity/agy-sign-in'
import { peekAgyTier, type AgyTier } from '../antigravity/model-discovery'
import type { EngineAuthProvider } from './EngineAuthProvider'

export {
  noteAgySignedIn,
  noteAgySignedOut,
  onAgySignInResolved,
  agyAuthMethods
} from '../antigravity/agy-probe'

/** The one vendor agy signs in to. */
export const AGY_AUTH_VENDOR_ID = 'google'

const FREE_TIER = /\bfree\b/i
const PAID_TIER = /\b(?:pro|ultra|plus|premium|standard|business|enterprise)\b/i

/**
 * How an agy plan is billed, from its id and name (agy 1.5.22 knows `free-tier`, `standard-tier`,
 * `pro-tier`, `ultra-tier` and `g1-pro-tier`, "Google AI Pro"). Unrecognised: `unknown`, never a
 * guess.
 */
export function agyTierBilling(tier: AgyTier | null): AuthStatus['billingType'] {
  if (!tier) return 'unknown'
  const text = `${tier.id ?? ''} ${tier.name}`
  if (FREE_TIER.test(text)) return 'free'
  return PAID_TIER.test(text) ? 'subscription' : 'unknown'
}

/** What a probe answer means as an `AuthStatus` (pure). */
export function agyAuthStatus(result: AgyProbeResult, tier: AgyTier | null): AuthStatus {
  switch (result.kind) {
    case 'ok':
      return tier
        ? { authState: 'authenticated', billingType: agyTierBilling(tier), label: tier.name }
        : { authState: 'authenticated', billingType: 'unknown' }
    case 'signed-out':
      return {
        authState: 'unauthenticated',
        billingType: 'unknown',
        requiresLogin: true,
        error: result.message
      }
    case 'failed':
      return { authState: 'unknown', billingType: 'unknown', error: result.error }
    case 'not-installed':
      return { authState: 'unknown', billingType: 'unknown', notInstalled: true }
  }
}

/**
 * The sign-in flow's state in the shape every driven sign-in answers (pure). `manualUrl` only while
 * agy waits for its code: `authorizing` without it means the code is being checked.
 */
export function agyFlowState(state: AgySignInState): AuthFlowState {
  const flow = state.flowId ? { flowId: state.flowId } : {}
  switch (state.phase) {
    case 'idle':
      return { status: 'idle', account: null, error: null, ...flow }
    case 'starting':
    case 'verifying':
      return { status: 'authorizing', account: null, error: null, ...flow }
    case 'awaiting-code':
      return { status: 'authorizing', account: null, error: null, manualUrl: state.url, ...flow }
    case 'succeeded':
      return { status: 'success', account: null, error: null, ...flow }
    case 'failed':
      return { status: 'error', account: null, error: state.error, ...flow }
  }
}

export class AntigravityAuthProvider implements EngineAuthProvider {
  constructor(private readonly flow: AgySignIn = agySignIn) {}

  async probe(): Promise<VendorAuthMap> {
    const result = await probeAgyAccount()
    return { [AGY_AUTH_VENDOR_ID]: agyAuthStatus(result, peekAgyTier()) }
  }

  /**
   * Start agy's sign-in. `remote` changes nothing: the host never opens a browser for agy's flow
   * (the desktop renderer opens `manualUrl` itself, a web client shows it to open or copy).
   */
  async signIn(): Promise<AuthFlowState> {
    return agyFlowState(await this.flow.start())
  }

  /** The code for flow `flowId` (required: a code for another flow is refused). */
  async submitCode(code: string, flowId?: string): Promise<AuthFlowState> {
    return agyFlowState(await this.flow.submit(code, flowId))
  }

  /** Ends flow `flowId` (required); another flow's id does nothing. */
  async cancelSignIn(flowId?: string): Promise<void> {
    await this.flow.cancel(flowId)
  }

  /** Flow `flowId`'s state (one that is not the current flow has ended); no id: the current one. */
  async signInStatus(flowId?: string): Promise<AuthFlowState> {
    return agyFlowState(this.flow.status(flowId))
  }
}

export const antigravityAuthProvider = new AntigravityAuthProvider()
