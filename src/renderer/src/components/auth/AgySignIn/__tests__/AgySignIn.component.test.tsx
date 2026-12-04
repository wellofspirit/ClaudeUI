/**
 * Antigravity's sign-in through the one SignInDialog (S7): the dialog opened on
 * `antigravity:google` drives `engine-auth:*` against a faked host — start, open the link (desktop
 * only), relay the code once, poll while agy finishes, and cancel when closed mid-flow.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { StrictMode } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useSessionStore } from '../../../../stores/session-store'
import { SignInDialog } from '../../SignInDialog'
import { resetAntigravityStatusForTests } from '../../../SettingsDialog/AntigravitySettings/antigravity-status'

vi.mock('electron', async () => await import('../../../../../../test/stubs/electron-shim'))

const URL = 'https://accounts.google.com/o/oauth2/auth?state=xyz'
const none = { account: null, error: null }
const FLOW = 'flow-1'
const AWAITING = { status: 'authorizing', ...none, manualUrl: URL, flowId: FLOW }
const SIGNED_IN_STATUS = {
  signIn: { authState: 'authenticated', billingType: 'subscription', label: 'Google AI Pro' },
  listProblem: null,
  hooksFile: null
}

type Api = Record<string, ReturnType<typeof vi.fn> | string>

function installApi(platform: string, over: Partial<Api> = {}): Api {
  const api: Api = {
    platform,
    engineAuthSignIn: vi.fn(async () => AWAITING),
    engineAuthSubmitCode: vi.fn(async () => ({ status: 'success', ...none })),
    engineAuthSignInStatus: vi.fn(async () => ({ status: 'success', ...none })),
    engineAuthCancel: vi.fn(async () => {}),
    antigravityStatus: vi.fn(async () => SIGNED_IN_STATUS),
    listProviderRegistry: vi.fn(async () => ({ entries: [], opencodeInstalled: true })),
    ...over
  }
  ;(globalThis as unknown as { window: Record<string, unknown> }).window.api = api
  return api
}

const tid = (id: string): HTMLElement => screen.getByTestId(id)

async function openAndStart(opts: { strict?: boolean } = {}): Promise<void> {
  render(
    opts.strict ? (
      <StrictMode>
        <SignInDialog />
      </StrictMode>
    ) : (
      <SignInDialog />
    )
  )
  act(() =>
    useSessionStore.getState().openSignIn({ providerId: 'antigravity:google', mode: 'reauth' })
  )
  await act(async () => {
    fireEvent.click(tid('AgySignIn.start'))
  })
}

let openSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  resetAntigravityStatusForTests()
  useSessionStore.setState({ signInDialog: null })
  openSpy = vi.spyOn(window, 'open').mockImplementation(() => null)
})
afterEach(() => {
  cleanup()
  openSpy.mockRestore()
})

describe('AgySignIn', () => {
  it('opens on the confirm screen and starts nothing until the click (ADR-070 Ruling 1)', () => {
    const api = installApi('darwin')
    render(<SignInDialog />)
    act(() =>
      useSessionStore.getState().openSignIn({ providerId: 'antigravity:google', mode: 'reauth' })
    )
    expect(tid('AgySignIn')).toHaveAttribute('data-stage', 'confirm')
    expect(api.engineAuthSignIn).not.toHaveBeenCalled()
  })

  it('desktop: Start runs agy’s sign-in, opens the browser at its link once, shows the code field', async () => {
    const api = installApi('darwin')
    await openAndStart()
    expect(api.engineAuthSignIn).toHaveBeenCalledWith('antigravity')
    expect(openSpy).toHaveBeenCalledTimes(1)
    expect(openSpy.mock.calls[0][0]).toBe(URL)
    expect(tid('AgySignIn')).toHaveAttribute('data-stage', 'code')
  })

  it('web: nothing opens by itself; the link is there to open or copy (ADR-057)', async () => {
    installApi('web')
    await openAndStart()
    expect(openSpy).not.toHaveBeenCalled()
    expect(tid('OAuthPasteBackFlow.open')).toBeEnabled()
    expect(tid('AgySignIn.copyLink')).toBeInTheDocument()
  })

  it('the code is relayed once, and success shows the plan', async () => {
    const api = installApi('darwin')
    await openAndStart()
    fireEvent.change(tid('OAuthPasteBackFlow.input'), { target: { value: ' 4/the-code ' } })
    await act(async () => {
      fireEvent.click(tid('OAuthPasteBackFlow.submit'))
    })
    expect(api.engineAuthSubmitCode).toHaveBeenCalledTimes(1)
    expect(api.engineAuthSubmitCode).toHaveBeenCalledWith('antigravity', '4/the-code', FLOW)
    await waitFor(() => expect(tid('AgySignIn')).toHaveAttribute('data-stage', 'done'))
    expect(tid('SignInDialog.plan')).toHaveTextContent('Google AI Pro')
  })

  it('a refused paste keeps the field, with the host’s reason', async () => {
    installApi('darwin', {
      engineAuthSubmitCode: vi.fn(async () => {
        throw new Error('That is too long to be a sign-in code.')
      })
    })
    await openAndStart()
    fireEvent.change(tid('OAuthPasteBackFlow.input'), { target: { value: 'x' } })
    await act(async () => {
      fireEvent.click(tid('OAuthPasteBackFlow.submit'))
    })
    expect(tid('AgySignIn')).toHaveAttribute('data-stage', 'code')
    expect(tid('OAuthOutcomeNotice')).toHaveTextContent('That is too long to be a sign-in code.')
  })

  it('under StrictMode (development) the dialog still follows the host’s answers (review M1)', async () => {
    const api = installApi('darwin')
    await openAndStart({ strict: true })
    expect(api.engineAuthSignIn).toHaveBeenCalledTimes(1)
    expect(tid('AgySignIn')).toHaveAttribute('data-stage', 'code')
    fireEvent.change(tid('OAuthPasteBackFlow.input'), { target: { value: 'c' } })
    await act(async () => {
      fireEvent.click(tid('OAuthPasteBackFlow.submit'))
    })
    await waitFor(() => expect(tid('AgySignIn')).toHaveAttribute('data-stage', 'done'))
  })

  it('agy still finishing: no Cancel, and the dialog polls its own flow until the outcome', async () => {
    const api = installApi('darwin', {
      engineAuthSubmitCode: vi.fn(async () => ({ status: 'authorizing', ...none })),
      engineAuthSignInStatus: vi
        .fn()
        .mockResolvedValueOnce({ status: 'authorizing', ...none })
        .mockResolvedValue({ status: 'error', ...none, error: 'Error: invalid authorization code' })
    })
    await openAndStart()
    fireEvent.change(tid('OAuthPasteBackFlow.input'), { target: { value: 'c' } })
    await act(async () => {
      fireEvent.click(tid('OAuthPasteBackFlow.submit'))
    })
    expect(tid('AgySignIn')).toHaveAttribute('data-stage', 'finishing')
    expect(screen.queryByText('Cancel')).toBeNull()
    await waitFor(() => expect(tid('AgySignIn')).toHaveAttribute('data-stage', 'failed'), {
      timeout: 5_000
    })
    expect(tid('OAuthOutcomeNotice')).toHaveTextContent('Error: invalid authorization code')
    expect(api.engineAuthSignInStatus).toHaveBeenCalledWith('antigravity', FLOW)
  })

  it('a start that fails shows agy’s reason and Start again', async () => {
    installApi('darwin', {
      engineAuthSignIn: vi.fn(async () => ({
        status: 'error',
        ...none,
        error: 'Antigravity is not installed.'
      }))
    })
    await openAndStart()
    expect(tid('AgySignIn')).toHaveAttribute('data-stage', 'failed')
    expect(tid('OAuthOutcomeNotice')).toHaveTextContent('Antigravity is not installed.')
    expect(openSpy).not.toHaveBeenCalled()
  })

  it('Cancel ends agy’s flow and returns to confirm', async () => {
    const api = installApi('darwin')
    await openAndStart()
    await act(async () => {
      fireEvent.click(tid('OAuthPasteBackFlow.cancel'))
    })
    expect(api.engineAuthCancel).toHaveBeenCalledWith('antigravity', FLOW)
    expect(tid('AgySignIn')).toHaveAttribute('data-stage', 'confirm')
  })

  it('closing the dialog while agy waits for a code cancels it', async () => {
    const api = installApi('darwin')
    await openAndStart()
    await act(async () => {
      fireEvent.click(tid('SignInDialog.close'))
    })
    expect(screen.queryByTestId('AgySignIn')).toBeNull()
    expect(api.engineAuthCancel).toHaveBeenCalledWith('antigravity', FLOW)
  })

  it('closing while agy checks a code leaves it to finish', async () => {
    const api = installApi('darwin', {
      engineAuthSubmitCode: vi.fn(async () => ({ status: 'authorizing', ...none })),
      engineAuthSignInStatus: vi.fn(async () => ({ status: 'authorizing', ...none }))
    })
    await openAndStart()
    fireEvent.change(tid('OAuthPasteBackFlow.input'), { target: { value: 'c' } })
    await act(async () => {
      fireEvent.click(tid('OAuthPasteBackFlow.submit'))
    })
    await act(async () => {
      fireEvent.click(tid('SignInDialog.close'))
    })
    expect(api.engineAuthCancel).not.toHaveBeenCalled()
  })

  it('closing while agy starts ends the flow that start made, once its id is known', async () => {
    let answer!: (state: unknown) => void
    const api = installApi('darwin', {
      engineAuthSignIn: vi.fn(
        () =>
          new Promise((resolve) => {
            answer = resolve
          })
      )
    })
    render(<SignInDialog />)
    act(() =>
      useSessionStore.getState().openSignIn({ providerId: 'antigravity:google', mode: 'reauth' })
    )
    fireEvent.click(tid('AgySignIn.start'))
    await act(async () => {
      fireEvent.click(tid('SignInDialog.close'))
    })
    await act(async () => {
      answer(AWAITING)
    })
    expect(api.engineAuthCancel).toHaveBeenCalledWith('antigravity', FLOW)
    expect(openSpy).not.toHaveBeenCalled()
  })

  it('a stale paste (the host has another flow) shows the host’s answer and sends nothing else', async () => {
    const api = installApi('darwin', {
      engineAuthSubmitCode: vi.fn(async () => {
        throw new Error('This sign-in has ended or was replaced. Start again.')
      })
    })
    await openAndStart()
    fireEvent.change(tid('OAuthPasteBackFlow.input'), { target: { value: 'c' } })
    await act(async () => {
      fireEvent.click(tid('OAuthPasteBackFlow.submit'))
    })
    expect(tid('OAuthOutcomeNotice')).toHaveTextContent('This sign-in has ended or was replaced')
    expect(api.engineAuthCancel).not.toHaveBeenCalled()
  })
})
