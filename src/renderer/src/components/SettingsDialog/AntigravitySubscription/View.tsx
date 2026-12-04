/**
 * AntigravitySubscriptionView — Antigravity's Google sign-in as a block in Models & providers ›
 * Subscriptions (S7, owner ruling 2026-12-04), pure: props in, clicks out.
 *
 * Same three zones as the Claude and ChatGPT blocks (ADR-074 §7): the HEADER (what it is, and its
 * health as agy last answered: signed in, signed out, or an honest unknown, ADR-030), the ACCOUNT
 * line (the plan agy reports; no account list: agy holds one account in its own store, and
 * ClaudeUI never holds the credential, ADR-124), and the ENGINES row: Antigravity only, fixed.
 * agy's entitlement is never shared with another engine (ADR-124), so the row has nothing to turn
 * on and no Manage. Actions: Sign in (the background `agy acp --login`, in the SignInDialog) and
 * Check again.
 */
import type { AuthStatus } from '../../../../../shared/types'
import { EngineLogo } from '../../shared/EngineLogo'
import { agySignInState, type AgySignInState } from '../AntigravitySettings/View'
import { EnginePill, Pill } from '../provider-pills'
import { Button } from '../settings-controls'

/** Testid namespace (ADR-027 tier 1). */
export const AGY_SUB = 'AntigravitySubscription'

/** The one engine this sign-in feeds. Not a setting: a fact (ADR-124). */
export const AGY_SUBSCRIPTION_ENGINES = ['antigravity'] as const

export interface AntigravitySubscriptionViewProps {
  /** Undefined until the first `antigravity:status` answer. */
  signIn: AuthStatus | undefined
  checking: boolean
  /** The status could not be read or re-checked. */
  error: string | null
  onSignIn: () => void
  onCheckAgain: () => void
}

function statusPill(state: AgySignInState): React.JSX.Element {
  const testid = `${AGY_SUB}.status`
  switch (state) {
    case 'signed-in':
      return (
        <Pill tone="ok" testid={testid} dataId={state}>
          Signed in
        </Pill>
      )
    case 'signed-out':
      return (
        <Pill tone="warn" testid={testid} dataId={state}>
          Not signed in
        </Pill>
      )
    case 'not-installed':
      return (
        <Pill testid={testid} dataId={state}>
          Not installed
        </Pill>
      )
    case 'loading':
      return (
        <Pill testid={testid} dataId={state}>
          Checking…
        </Pill>
      )
    case 'unknown':
      return (
        <Pill testid={testid} dataId={state}>
          Not checked yet
        </Pill>
      )
  }
}

/** The account line: the plan when signed in, else why not, else the honest unknown. */
export function accountLine(state: AgySignInState, signIn: AuthStatus | undefined): string {
  switch (state) {
    case 'signed-in':
      return signIn?.label ?? 'Signed in · plan not reported yet'
    case 'signed-out':
      return signIn?.error ?? 'Antigravity is not signed in.'
    case 'not-installed':
      return 'Install Antigravity from Harnesses › Installed to sign in.'
    case 'loading':
      return 'Reading what Antigravity last said…'
    case 'unknown':
      return signIn
        ? (signIn.error ?? 'ClaudeUI has not asked Antigravity yet.')
        : 'ClaudeUI could not read what Antigravity last said.'
  }
}

export function AntigravitySubscriptionView({
  signIn,
  checking,
  error,
  onSignIn,
  onCheckAgain
}: AntigravitySubscriptionViewProps): React.JSX.Element {
  // A first read that failed is not "loading" for ever: it is an honest unknown, with Check again
  // (and Sign in) there to try again in place (review m3, ADR-030).
  const state: AgySignInState = !signIn && error ? 'unknown' : agySignInState(signIn)
  const signedIn = state === 'signed-in'
  return (
    <div data-testid={AGY_SUB} data-id="antigravity:google" data-state={state}>
      <div className="flex items-center gap-3 px-4 pt-4 pb-2">
        <span
          aria-hidden="true"
          className="w-[34px] h-[34px] shrink-0 rounded-[9px] flex items-center justify-center bg-bg-tertiary border border-border"
        >
          <EngineLogo engineId="antigravity" size={20} testid={`${AGY_SUB}.logo`} />
        </span>
        <span className="flex-1 min-w-0">
          <span className="block text-[13px] font-semibold text-text-primary">
            Google (Antigravity)
          </span>
          <span className="block text-[12px] text-text-secondary">
            Antigravity’s own sign-in; ClaudeUI never holds it
          </span>
        </span>
        {statusPill(state)}
      </div>

      <div
        data-testid={`${AGY_SUB}.account`}
        data-id={state}
        className={`px-4 pb-2 text-[12px] ${signedIn ? 'text-text-primary' : 'text-text-secondary'}`}
      >
        {accountLine(state, signIn)}
      </div>

      {error && (
        <div
          data-testid={`${AGY_SUB}.error`}
          role="alert"
          className="px-4 pb-2 text-[12px] text-danger"
        >
          {error}
        </div>
      )}

      {state !== 'not-installed' && (
        <div data-testid={`${AGY_SUB}.actions`} className="flex items-center gap-2 px-4 pb-3">
          <Button
            variant={signedIn ? 'tinted' : 'primary'}
            testid={`${AGY_SUB}.signIn`}
            disabled={state === 'loading'}
            onClick={onSignIn}
          >
            {signedIn ? 'Sign in again' : 'Sign in'}
          </Button>
          <Button
            variant="tinted"
            testid={`${AGY_SUB}.checkAgain`}
            disabled={checking || state === 'loading'}
            onClick={onCheckAgain}
          >
            {checking ? 'Checking…' : 'Check again'}
          </Button>
        </div>
      )}

      <div
        data-testid={`${AGY_SUB}.engines`}
        className="flex items-center gap-3 mx-4 mb-3 px-3 py-2.5 rounded-[10px] border border-border bg-bg-primary/40"
      >
        <span className="text-[10px] font-semibold uppercase tracking-wide text-text-secondary">
          Harnesses
        </span>
        <span className="flex-1 min-w-0 flex flex-wrap gap-1.5">
          {AGY_SUBSCRIPTION_ENGINES.map((engine) => (
            <EnginePill key={engine} engine={engine} on testid={`${AGY_SUB}.enginePill`} />
          ))}
        </span>
        <span data-testid={`${AGY_SUB}.enginesOnly`} className="text-[12px] text-text-secondary">
          Antigravity only
        </span>
      </div>
    </div>
  )
}
