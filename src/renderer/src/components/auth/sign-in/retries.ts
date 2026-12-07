/**
 * The stopped prompts a sign-in dialog can offer to re-send, and the re-send itself — shared by
 * every provider body (`SignInDialog`'s, and Antigravity's `AgySignIn`), so the two cannot count or
 * settle the retry differently (ADR-070 §2/§3).
 */

import { useSessionStore, type SignInProviderId } from '../../../stores/session-store'
import type { AuthRetry } from '../../../stores/auth-issues'
import { useAuthSummary } from '../../../stores/use-auth-summary'
import { retrySend } from '../../../lib/session-spawn'

/**
 * The stopped prompt this dialog can offer to re-send, session FIRST
 * (ADR-070 §3) and the request's own copy only as a fallback.
 *
 * The order is the three lifetimes, newest first. `summary.retryable` is
 * lifetime 2 — resolved, retry owed — and it is STABLE by construction: the
 * reducer keeps `resolved: true` plus `retryPrompt` on the session until a
 * turn runs again or the retry is taken, and `provider:auth-resolved` is
 * exactly what drops the provider out of `issues` while leaving that entry
 * standing. So the done state, which renders after the resolution, reads the
 * answer off live state with no latch and no render-time mutation.
 *
 * ONE list, counted and re-sent. The row used to say "1 prompt was stopped"
 * from a hardcoded count while the click re-sent whatever the single `retry`
 * happened to be, so two prompts stopped by one dead credential read as one.
 */
export function useOwedRetries(providerId: SignInProviderId, fallback?: AuthRetry): AuthRetry[] {
  const summary = useAuthSummary()
  const owed = summary.issues.find((issue) => issue.providerId === providerId)
  const unblocked = summary.retryable.filter((candidate) => candidate.providerId === providerId)
  return unblocked.length > 0 ? unblocked : owed?.retry ? [owed.retry] : fallback ? [fallback] : []
}

/** Close the dialog and re-send every prompt in `retries`. */
export function retryPrompts(retries: readonly AuthRetry[]): void {
  if (retries.length === 0) return
  const { closeSignIn, clearAuthRequired } = useSessionStore.getState()
  closeSignIn()
  for (const { routingId, prompt } of retries) {
    void retrySend(routingId, prompt)
    // Performing the retry IS lifetime 3 (ADR-070 §2) — the same pair the pill
    // and the transcript row run, so the session settles from whichever surface
    // the user reached for rather than waiting out the respawn.
    clearAuthRequired(routingId)
  }
}
