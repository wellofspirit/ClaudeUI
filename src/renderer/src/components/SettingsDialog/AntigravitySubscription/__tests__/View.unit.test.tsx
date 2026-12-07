/**
 * AntigravitySubscriptionView, pure: the header's health (signed in, signed out, the honest
 * unknown), the plan line, the fixed Antigravity-only engines row, and the two actions.
 */
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import type { AuthStatus } from '../../../../../../shared/types'
import type { ConfigurableHarnessId } from '../../../../../../shared/shared-provider'
import {
  AGY_SUBSCRIPTION_ENGINES,
  AntigravitySubscriptionView,
  type AntigravitySubscriptionViewProps
} from '../View'

afterEach(cleanup)

const signedIn: AuthStatus = {
  authState: 'authenticated',
  billingType: 'subscription',
  label: 'Google AI Pro'
}
const signedOut: AuthStatus = {
  authState: 'unauthenticated',
  billingType: 'unknown',
  requiresLogin: true,
  error: 'Authentication required'
}

function renderView(
  signIn: AuthStatus | undefined,
  over: Partial<AntigravitySubscriptionViewProps> = {}
): AntigravitySubscriptionViewProps {
  const props: AntigravitySubscriptionViewProps = {
    signIn,
    checking: false,
    error: null,
    onSignIn: vi.fn(),
    onCheckAgain: vi.fn(),
    ...over
  }
  render(<AntigravitySubscriptionView {...props} />)
  return props
}

const tid = (part: string): HTMLElement => screen.getByTestId(`AntigravitySubscription.${part}`)

describe('AntigravitySubscriptionView', () => {
  it('signed in: "Google (Antigravity)", Signed in, the plan agy reports', () => {
    const props = renderView(signedIn)
    expect(screen.getByTestId('AntigravitySubscription')).toHaveTextContent('Google (Antigravity)')
    expect(tid('status')).toHaveAttribute('data-id', 'signed-in')
    expect(tid('status')).toHaveTextContent('Signed in')
    expect(tid('account')).toHaveTextContent('Google AI Pro')
    expect(tid('signIn')).toHaveTextContent('Sign in again')
    fireEvent.click(tid('checkAgain'))
    expect(props.onCheckAgain).toHaveBeenCalledOnce()
  })

  it("signed out: Not signed in, agy's own text, Sign in is the primary", () => {
    const props = renderView(signedOut)
    expect(tid('status')).toHaveAttribute('data-id', 'signed-out')
    expect(tid('account')).toHaveTextContent('Authentication required')
    expect(tid('signIn')).toHaveTextContent('Sign in')
    expect(tid('signIn').className).toContain('bg-accent ')
    fireEvent.click(tid('signIn'))
    expect(props.onSignIn).toHaveBeenCalledOnce()
  })

  it('unknown is never "signed out" (ADR-030)', () => {
    renderView({ authState: 'unknown', billingType: 'unknown', error: 'agy timed out' })
    expect(tid('status')).toHaveAttribute('data-id', 'unknown')
    expect(tid('status')).toHaveTextContent('Not checked yet')
    expect(tid('account')).toHaveTextContent('agy timed out')
    expect(screen.getByTestId('AntigravitySubscription')).not.toHaveTextContent(/not signed in/i)
  })

  it('before the first answer: checking, and both actions wait', () => {
    renderView(undefined)
    expect(tid('status')).toHaveAttribute('data-id', 'loading')
    expect(tid('signIn')).toBeDisabled()
    expect(tid('checkAgain')).toBeDisabled()
  })

  it('a re-check in flight disables Check again; an unreadable status shows the error', () => {
    renderView(signedIn, { checking: true, error: 'Timeout: antigravity:recheck' })
    expect(tid('checkAgain')).toBeDisabled()
    expect(tid('checkAgain')).toHaveTextContent('Checking…')
    expect(tid('error')).toHaveTextContent('Timeout: antigravity:recheck')
  })

  it('a first read that failed is an honest unknown, with Check again there to retry (review m3)', () => {
    const props = renderView(undefined, { error: 'Timeout: antigravity:status' })
    expect(tid('status')).toHaveAttribute('data-id', 'unknown')
    expect(tid('error')).toHaveTextContent('Timeout: antigravity:status')
    expect(tid('checkAgain')).toBeEnabled()
    fireEvent.click(tid('checkAgain'))
    expect(props.onCheckAgain).toHaveBeenCalledOnce()
  })

  it('not installed: no actions', () => {
    renderView({ authState: 'unknown', billingType: 'unknown', notInstalled: true })
    expect(tid('status')).toHaveAttribute('data-id', 'not-installed')
    expect(screen.queryByTestId('AntigravitySubscription.actions')).toBeNull()
  })

  it('no account list operations: no Set active, Remove, Add account or Manage', () => {
    renderView(signedIn)
    const root = screen.getByTestId('AntigravitySubscription')
    expect(
      within(root)
        .getAllByRole('button')
        .map((b) => b.textContent)
    ).toEqual(['Sign in again', 'Check again'])
  })

  it('the engines row is Antigravity only, fixed: one pill, nothing to toggle', () => {
    renderView(signedIn)
    const pills = screen.getAllByTestId('AntigravitySubscription.enginePill')
    expect(pills.map((p) => p.dataset.id)).toEqual(['antigravity'])
    expect(pills[0]).toHaveAttribute('data-on', 'true')
    expect(within(tid('engines')).queryAllByRole('button')).toEqual([])
    expect(within(tid('engines')).queryAllByRole('checkbox')).toEqual([])
    expect(tid('enginesOnly')).toHaveTextContent('Antigravity only')
  })

  it('agy’s entitlement cannot be routed to another engine (ADR-124)', () => {
    // The block's engine list is a constant, and the shared-provider routes (the only thing that
    // can carry a subscription to an engine) cannot name Antigravity at all.
    expect(AGY_SUBSCRIPTION_ENGINES).toEqual(['antigravity'])
    expectTypeOf<'antigravity'>().not.toMatchTypeOf<ConfigurableHarnessId>()
  })
})
