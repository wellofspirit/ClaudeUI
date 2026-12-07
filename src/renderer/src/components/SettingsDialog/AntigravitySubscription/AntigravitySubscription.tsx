/**
 * AntigravitySubscription — the Subscriptions block for Antigravity's Google sign-in (S7, owner
 * ruling 2026-12-04).
 *
 * NOT a provider-registry entry, on purpose. Every registry subscription is a credential ClaudeUI
 * holds or vends (the Claude account store, the ChatGPT vault) and can route to engines
 * (`ProviderEntry.engines`, shared-provider routes, credential sync, account vending, the judge's
 * provider list). agy's sign-in is none of that: agy holds it in its own keyring and it reaches
 * Antigravity only (ADR-124). Reading it straight from `antigravity:status` (the Settings ›
 * Antigravity store) keeps it out of every one of those paths by construction, rather than by a
 * list of exclusions to keep true.
 *
 * Sign in opens the SignInDialog on `antigravity:google` (`AgySignIn`, agy's own `--login` in the
 * background); Check again is `antigravity:recheck`. The status store follows
 * `provider:auth-resolved` for agy, so a finished sign-in updates this block on its own.
 */
import { useSessionStore } from '../../../stores/session-store'
import { AGY_PROVIDER_ID } from '../../../utils/sign-in-provider'
import { recheckAntigravity, useAntigravityStatus } from '../AntigravitySettings/antigravity-status'
import { AntigravitySubscriptionView } from './View'

export function AntigravitySubscription(): React.JSX.Element {
  const { status, checking, error } = useAntigravityStatus()
  const openSignIn = useSessionStore((s) => s.openSignIn)
  return (
    <AntigravitySubscriptionView
      signIn={status?.signIn}
      checking={checking}
      error={error}
      onSignIn={() => openSignIn({ providerId: AGY_PROVIDER_ID, mode: 'reauth' })}
      onCheckAgain={() => void recheckAntigravity()}
    />
  )
}
