/**
 * AgySignInView, pure: each stage's screen and the clicks it reports back.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { AgySignInView, type AgySignInStage, type AgySignInViewProps } from '../View'

afterEach(cleanup)

const URL = 'https://accounts.google.com/o/oauth2/auth?state=xyz'

function renderView(
  stage: AgySignInStage,
  over: Partial<AgySignInViewProps> = {}
): AgySignInViewProps {
  const props: AgySignInViewProps = {
    stage,
    isWeb: false,
    submitting: false,
    inputError: null,
    retries: [],
    onStart: vi.fn(),
    onSubmit: vi.fn(),
    onCancel: vi.fn(),
    onRetry: vi.fn(),
    onClose: vi.fn(),
    ...over
  }
  render(<AgySignInView {...props} />)
  return props
}

const tid = (id: string): HTMLElement => screen.getByTestId(id)

describe('AgySignInView', () => {
  it('confirm: names the Google account and starts nothing until the click', () => {
    const props = renderView({ kind: 'confirm' })
    expect(tid('AgySignIn')).toHaveAttribute('data-stage', 'confirm')
    expect(tid('SignInDialog')).toHaveAttribute('data-id', 'antigravity:google')
    expect(tid('AgySignIn.confirm')).toHaveTextContent('Your Google account')
    expect(tid('AgySignIn.start')).toHaveTextContent('Open browser')
    fireEvent.click(tid('AgySignIn.start'))
    expect(props.onStart).toHaveBeenCalledOnce()
  })

  it('confirm on a web client promises a link, not a browser (ADR-057)', () => {
    renderView({ kind: 'confirm' }, { isWeb: true })
    expect(tid('AgySignIn.start')).toHaveTextContent('Get a sign-in link')
    expect(tid('AgySignIn.confirm')).not.toHaveTextContent('Your browser opens')
  })

  it('the heading feeds Antigravity only', () => {
    renderView({ kind: 'confirm' })
    expect(screen.getAllByTestId('SignInDialog.engineChip')).toHaveLength(1)
    expect(tid('SignInDialog.engineChip')).toHaveTextContent('Antigravity')
  })

  it('code: the link to open, the code field, Copy link; the paste is handed back trimmed', () => {
    const props = renderView({ kind: 'code', url: URL })
    expect(tid('OAuthPasteBackFlow')).toHaveAttribute('data-variant', 'code')
    expect(tid('OAuthPasteBackFlow.open')).toBeEnabled()
    fireEvent.change(tid('OAuthPasteBackFlow.input'), { target: { value: '  4/abc  ' } })
    fireEvent.click(tid('OAuthPasteBackFlow.submit'))
    expect(props.onSubmit).toHaveBeenCalledWith('4/abc')
    fireEvent.click(tid('OAuthPasteBackFlow.cancel'))
    expect(props.onCancel).toHaveBeenCalledOnce()
  })

  it('Copy link writes the URL to the clipboard', async () => {
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    renderView({ kind: 'code', url: URL })
    await act(async () => {
      fireEvent.click(tid('AgySignIn.copyLink'))
    })
    expect(writeText).toHaveBeenCalledWith(URL)
    expect(tid('AgySignIn.copyLink')).toHaveTextContent('Copied')
  })

  it('code: a refused paste shows under the field, and a submit in flight locks it', () => {
    renderView({ kind: 'code', url: URL }, { inputError: 'That is too long', submitting: true })
    expect(tid('OAuthOutcomeNotice')).toHaveTextContent('That is too long')
    expect(tid('OAuthPasteBackFlow.input')).toBeDisabled()
  })

  it('starting and finishing are waits; finishing offers no Cancel (agy may be writing the keyring)', () => {
    renderView({ kind: 'starting' })
    expect(tid('AgySignIn.starting')).toBeInTheDocument()
    cleanup()
    renderView({ kind: 'finishing', since: 0 })
    expect(tid('AgySignIn.finishing')).toHaveTextContent('finishing the sign-in')
    expect(screen.queryByTestId('AgySignIn.cancel')).toBeNull()
    expect(screen.queryByText('Cancel')).toBeNull()
    // Close is still there: the dialog can go; agy finishes on its own.
    expect(tid('SignInDialog.close')).toBeInTheDocument()
  })

  it('done: signed in with the plan, Antigravity fed, and the owed retry', () => {
    const props = renderView(
      { kind: 'done', plan: 'Google AI Pro' },
      { retries: [{ routingId: 'r1', prompt: 'do it' }] }
    )
    expect(tid('SignInDialog.signedIn')).toHaveTextContent('Signed in')
    expect(tid('SignInDialog.plan')).toHaveTextContent('Google AI Pro')
    expect(screen.getAllByTestId('SignInDialog.fanOut').map((el) => el.dataset.id)).toEqual([
      'antigravity'
    ])
    fireEvent.click(tid('SignInDialog.retry'))
    expect(props.onRetry).toHaveBeenCalledOnce()
  })

  it("failed: agy's reason verbatim, and Start again", () => {
    const props = renderView({ kind: 'failed', error: 'Error: invalid authorization code' })
    expect(tid('OAuthOutcomeNotice')).toHaveTextContent('Error: invalid authorization code')
    fireEvent.click(tid('AgySignIn.restart'))
    expect(props.onStart).toHaveBeenCalledOnce()
  })
})
