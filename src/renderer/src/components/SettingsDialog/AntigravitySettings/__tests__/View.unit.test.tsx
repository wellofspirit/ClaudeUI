/**
 * Settings › Antigravity's pure bodies: each sign-in state, the models list and its empty states,
 * the conversation-list problem shown or not, the hook file line, and the button callbacks.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { AuthStatus } from '../../../../../../shared/types'
import {
  AntigravityConversationsView,
  AntigravityHarnessView,
  AntigravityHookView,
  AntigravityModelsView,
  AntigravitySignInView,
  agySignInState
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

const tid = (part: string): HTMLElement => screen.getByTestId(`AntigravitySettings.${part}`)

describe('agySignInState', () => {
  it.each([
    [undefined, 'loading'],
    [signedIn, 'signed-in'],
    [signedOut, 'signed-out'],
    [{ authState: 'unknown', billingType: 'unknown' } as AuthStatus, 'unknown'],
    [
      { authState: 'unknown', billingType: 'unknown', notInstalled: true } as AuthStatus,
      'not-installed'
    ]
  ])('%j is %s', (signIn, state) => {
    expect(agySignInState(signIn)).toBe(state)
  })
})

describe('AntigravitySignInView', () => {
  const renderSignIn = (
    signIn: AuthStatus | undefined,
    extra: { error?: string | null } = {}
  ): ReturnType<typeof vi.fn> => {
    const onOpenSubscriptions = vi.fn()
    render(
      <AntigravitySignInView
        signIn={signIn}
        error={extra.error ?? null}
        onOpenSubscriptions={onOpenSubscriptions}
      />
    )
    return onOpenSubscriptions
  }

  it('signed in: the plan as the label; one link, to Subscriptions', () => {
    const onOpen = renderSignIn(signedIn)
    expect(tid('signInState')).toHaveAttribute('data-id', 'signed-in')
    expect(tid('signInState')).toHaveTextContent('Signed in · Google AI Pro')
    expect(tid('signInState').querySelectorAll('button')).toHaveLength(1)
    fireEvent.click(tid('openSubscriptions'))
    expect(onOpen).toHaveBeenCalledOnce()
  })

  it("signed out: agy's own text", () => {
    renderSignIn(signedOut)
    expect(tid('signInState')).toHaveAttribute('data-id', 'signed-out')
    expect(tid('signInState')).toHaveTextContent('Signed out')
    expect(tid('signInState')).toHaveTextContent('Authentication required')
  })

  it('unknown: says why, never "signed out"', () => {
    renderSignIn({ authState: 'unknown', billingType: 'unknown', error: 'agy timed out' })
    expect(tid('signInState')).toHaveAttribute('data-id', 'unknown')
    expect(tid('signInState')).toHaveTextContent('agy timed out')
    expect(tid('signInState')).not.toHaveTextContent(/signed out/i)
  })

  it('Sign in and Check again are not here: they live in Subscriptions', () => {
    renderSignIn(signedOut)
    expect(screen.queryByTestId('AntigravitySettings.signInSlot')).toBeNull()
    expect(screen.queryByTestId('AntigravitySettings.checkAgain')).toBeNull()
  })

  it('a status that cannot be read shows the error', () => {
    renderSignIn(undefined, { error: 'Timeout: antigravity:status' })
    expect(tid('error')).toHaveTextContent('Timeout: antigravity:status')
  })
})

describe('AntigravityModelsView', () => {
  it('lists each model with its id, and Refresh calls back', () => {
    const onRefresh = vi.fn()
    render(
      <AntigravityModelsView
        models={[
          { value: 'google/gemini-4-neon', displayName: 'Gemini 4 Neon', description: '' },
          { value: 'google/gemini-4-flash', displayName: 'Gemini 4 Flash', description: '' }
        ]}
        signedOut={false}
        checking={false}
        onRefresh={onRefresh}
      />
    )
    expect(screen.getAllByTestId('AntigravitySettings.model').map((el) => el.dataset.id)).toEqual([
      'google/gemini-4-neon',
      'google/gemini-4-flash'
    ])
    expect(tid('modelsList')).toHaveTextContent('Gemini 4 Neon')
    fireEvent.click(tid('refreshModels'))
    expect(onRefresh).toHaveBeenCalledOnce()
  })

  it('empty: asks for a sign-in when signed out, else says none are listed yet', () => {
    const props = { checking: false, onRefresh: vi.fn() }
    render(<AntigravityModelsView models={[]} signedOut {...props} />)
    expect(tid('modelsEmpty')).toHaveTextContent('Sign in to Antigravity')
    cleanup()
    render(<AntigravityModelsView models={[]} signedOut={false} {...props} />)
    expect(tid('modelsEmpty')).toHaveTextContent('has not listed its models yet')
    cleanup()
    render(<AntigravityModelsView models={null} signedOut={false} {...props} checking />)
    expect(tid('modelsEmpty')).toHaveTextContent('Loading…')
    expect(tid('refreshModels')).toBeDisabled()
  })
})

describe('AntigravityConversationsView', () => {
  it('shows the list problem when there is one', () => {
    render(<AntigravityConversationsView listProblem="Sign in to Antigravity to list them" />)
    expect(tid('listProblem')).toHaveTextContent('Sign in to Antigravity to list them')
    expect(screen.queryByTestId('AntigravitySettings.listOk')).toBeNull()
  })

  it('no problem: one plain line', () => {
    render(<AntigravityConversationsView listProblem={null} />)
    expect(tid('listOk')).toHaveTextContent("Listed from Antigravity's own conversations")
    expect(screen.queryByTestId('AntigravitySettings.listProblem')).toBeNull()
  })
})

describe('AntigravityHookView', () => {
  it('names the file and says the entry is inert outside ClaudeUI', () => {
    render(<AntigravityHookView hooksFile="/tmp/iso/config/hooks.json" />)
    expect(tid('hookFile')).toHaveTextContent('/tmp/iso/config/hooks.json')
    expect(screen.getByTestId('AntigravitySettings')).toHaveTextContent(
      'ClaudeUI adds an inert entry to /tmp/iso/config/hooks.json; outside ClaudeUI it does nothing.'
    )
  })

  it('an unresolvable gemini dir still says where, generically', () => {
    render(<AntigravityHookView hooksFile={null} />)
    expect(tid('hookFile')).toHaveTextContent("Antigravity's config/hooks.json")
  })
})

describe('AntigravityHarnessView', () => {
  it('shows the running line and links to Installed', () => {
    const onManage = vi.fn()
    render(
      <AntigravityHarnessView
        line={{ state: 'running', text: "ClaudeUI's copy · 1.5.22", tone: 'normal' }}
        onManage={onManage}
      />
    )
    expect(tid('version')).toHaveAttribute('data-state', 'running')
    expect(tid('version')).toHaveTextContent("ClaudeUI's copy · 1.5.22")
    fireEvent.click(tid('manage'))
    expect(onManage).toHaveBeenCalledOnce()
  })
})
