/**
 * AntigravityAuthProvider: the `EngineAuthProvider` for Antigravity (`agy`; S6 Part D, ADR-021,
 * ADR-070, ADR-124).
 *
 * Standard tier, and why: it reads, stores, passes and refreshes NO credential. agy keeps its own
 * sign-in (the system keyring); the state here is only what agy answered a session call
 * (`src/core/antigravity/agy-probe.ts`), and the plan label is the `_meta.antigravity.tier` a
 * `session/new` answer carried (`src/core/antigravity/model-discovery.ts`). Anything that would
 * hand agy a credential (an API key in its environment) is a Critical change, not this file.
 *
 * `probe()` only. Sign-in is delegated (owner ruling, option a): the user signs in with `agy` in a
 * terminal (`agy acp --login` exists for SSH hosts too), so `capabilities.auth.canDriveLogin` stays
 * false and there is no `signIn` or vendor method: the sign-in channels answer "does not support"
 * (`src/core/ipc/auth-commands.ts`), on the desktop and on the headless server alike. Never
 * `logout` or `authenticate`: the auxiliary job API cannot send them.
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
import type { AuthStatus, VendorAuthMap } from '../../shared/types'
import { probeAgyAccount, type AgyProbeResult } from '../antigravity/agy-probe'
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

export class AntigravityAuthProvider implements EngineAuthProvider {
  async probe(): Promise<VendorAuthMap> {
    const result = await probeAgyAccount()
    return { [AGY_AUTH_VENDOR_ID]: agyAuthStatus(result, peekAgyTier()) }
  }
}

export const antigravityAuthProvider = new AntigravityAuthProvider()
