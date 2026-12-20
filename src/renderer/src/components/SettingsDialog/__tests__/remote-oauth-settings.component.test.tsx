/**
 * The SETTINGS half of ADR-057 / S4-UI — the two provider/account panes that
 * can start an OAuth flow from a remote client.
 *
 * 1. Subscriptions › Anthropic › + Add account. `account:add` starts a login
 *    host-side, and the URL a remote user needs rides back on the RESPONSE
 *    (`pendingSignIn`) rather than on the host-local `auth:state` event. Since
 *    ADR-068 §3 the card only opens the sign-in dialog, which owns the flow.
 * 2. Models & providers › the two provider SHEETS (ADR-065 phase 6c): the Add
 *    sheet's catalog pick and the Manage sheet's re-authorise, whose OAuth
 *    button parks the shared paste-back flow on web and keeps its own local
 *    instructions UI on desktop.
 *
 * Both directions of each platform branch are pinned.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { SECTIONS } from '../settings-sections'
import { ProviderList } from '../ProviderList'
import { useSessionStore } from '../../../stores/session-store'
import type { OpencodeProviderCatalogEntry } from '../../../../../shared/types'
import type { ProviderEntry } from '../../../../../shared/provider-registry'

vi.mock('electron', async () => await import('../../../../../test/stubs/electron-shim'))

function renderSection(id: string): void {
  const section = SECTIONS.find((s) => s.id === id)!
  render(
    section.items[0].render(
      {} as never,
      () => {},
      {} as never,
      () => {},
      {} as never,
      () => {}
    )
  )
}

const MANUAL_URL = 'https://claude.ai/oauth/authorize?state=acct'

afterEach(cleanup)

// ── The Anthropic subscription card ──────────────────────────────────────

const ACCOUNTS = {
  enabled: true,
  activeId: 'a1',
  accounts: [{ id: 'a1', email: null, subscriptionType: null, organization: null, createdAt: 0 }]
}

/** The Subscriptions section reads the registry from the store; seed the Anthropic row. */
const ANTHROPIC: ProviderEntry = {
  id: 'anthropic',
  name: 'Anthropic',
  origin: 'anthropic',
  credential: 'signed-in',
  engines: { claude: { enabled: true } },
  subscription: true
}

function installAccountsApi(platform: string, over: Record<string, unknown> = {}): void {
  ;(globalThis as unknown as { window: Record<string, unknown> }).window.api = {
    platform,
    getAccounts: vi.fn(async () => ACCOUNTS),
    addAccount: vi.fn(async () =>
      platform === 'web'
        ? {
            ...ACCOUNTS,
            pendingSignIn: {
              status: 'authorizing',
              account: null,
              error: null,
              manualUrl: MANUAL_URL
            }
          }
        : ACCOUNTS
    ),
    submitOAuthCode: vi.fn(async () => ({ status: 'success', account: null, error: null })),
    cancelSignIn: vi.fn(async () => {}),
    ...over
  }
  ;(globalThis as unknown as { window: Record<string, unknown> }).window.open = vi.fn()
}

describe('Settings › Subscriptions — add-account opens the ONE dialog', () => {
  beforeEach(() => {
    useSessionStore.setState({
      accountsState: null,
      authState: null,
      signInDialog: null,
      providerRegistry: { entries: [ANTHROPIC], opencodeInstalled: true }
    })
  })

  it('+ Add account opens SignInDialog in add mode and starts no flow here', async () => {
    // ADR-068 §3: the accounts pane used to host the paste-back flow AND fold
    // `pendingSignIn` into `authState` itself, which made it the fourth copy of
    // the Claude sign-in. `addAccount()` is unchanged; the DIALOG calls it now.
    installAccountsApi('web')
    await act(async () => renderSection('subscriptions'))

    await act(async () => {
      fireEvent.click(screen.getByTestId('SubscriptionsSection.addAccount'))
    })

    expect(useSessionStore.getState().signInDialog).toEqual({
      providerId: 'anthropic',
      mode: 'add'
    })
    expect(window.api.addAccount).not.toHaveBeenCalled()
    expect(useSessionStore.getState().authState).toBeNull()
  })

  it('the card carries no flow UI on either platform', async () => {
    for (const platform of ['web', 'darwin']) {
      installAccountsApi(platform)
      await act(async () => renderSection('subscriptions'))
      act(() =>
        useSessionStore.getState().setAuthState({
          status: 'authorizing',
          account: null,
          error: null,
          manualUrl: MANUAL_URL
        })
      )
      expect(screen.queryByTestId('OAuthPasteBackFlow')).toBeNull()
      expect(screen.queryByTestId('OAuthOutcomeNotice')).toBeNull()
      cleanup()
    }
  })
})

// ── The provider sheets ──────────────────────────────────────────────────

/**
 * SURFACE MOVED, CONTRACT KEPT. These four cases used to drive
 * `VendorOpencodeSection` — its catalog picker's inline OAuth panel, and the
 * same flow re-hosted in the provider configuration dialog. ADR-065 phase 6c
 * retired that pane: acquiring a provider is the ADD sheet's job and
 * re-authorising an existing one is the MANAGE sheet's, and both render the one
 * `VendorOAuthFlow`. The behaviours pinned here are unchanged — on web the
 * shared paste-back flow replaces the local instructions UI and the pasted
 * string reaches `vendor-auth:oauth-callback` verbatim; on desktop the local
 * code box survives and the host opens the browser.
 */

const OAUTH_PROVIDER: OpencodeProviderCatalogEntry = {
  id: 'anthropic',
  name: 'Anthropic',
  authState: 'unauthenticated',
  authMethods: ['oauth'],
  modelCount: 0,
  disabled: false,
  actions: {
    canSetCredential: true,
    canEditDeclaration: false,
    canRemove: false,
    removeKind: null
  }
}
const AUTHORIZE_URL = 'https://console.anthropic.com/oauth?state=s'

/** The Manage sheet's subject: the same provider, already signed in. */
const CONNECTED_ROW: ProviderEntry = {
  id: 'opencode:anthropic',
  name: 'Anthropic',
  origin: 'opencode-native',
  credential: 'connected',
  engines: { opencode: { enabled: true, native: true } }
}

function installOpencodeApi(
  platform: string,
  entries: ProviderEntry[] = [],
  over: Record<string, unknown> = {}
): void {
  ;(globalThis as unknown as { window: Record<string, unknown> }).window.api = {
    platform,
    engineIsInstalled: vi.fn(async () => true),
    listProviderRegistry: vi.fn(async () => ({ entries, opencodeInstalled: true })),
    getOpencodeProviders: vi.fn(async () => [OAUTH_PROVIDER]),
    loadOpencodeSettings: vi.fn(async () => ({})),
    saveOpencodeSettings: vi.fn(async () => {}),
    vendorAuthListOptions: vi.fn(async () => ({
      anthropic: [{ type: 'oauth', label: 'Sign in with Claude Pro/Max' }]
    })),
    vendorAuthOauthAuthorize: vi.fn(async () => ({
      url: AUTHORIZE_URL,
      method: 'code',
      instructions: 'Paste the code from the browser.'
    })),
    vendorAuthOauthCallback: vi.fn(async () => true),
    vendorAuthOauthCancel: vi.fn(async () => {}),
    vendorAuthSetKey: vi.fn(async () => {}),
    getOpencodeProviderModels: vi.fn(async () => []),
    listSharedProviders: vi.fn(async () => []),
    getPiBinaryPath: vi.fn(async () => null),
    // The row's credential-kind badge reads opencode's auth store.
    vendorAuthListKeys: vi.fn(async () => ({})),
    // Orphan-guard inputs (the sheet's model curation reads these).
    getEngineModels: vi.fn(async () => []),
    loadEngineConfig: vi.fn(async () => ({})),
    ...over
  }
  ;(globalThis as unknown as { window: Record<string, unknown> }).window.open = vi.fn()
}

/** Open the Add sheet the way the group header does, and pick the catalog row. */
async function openAddSheetOAuth(
  platform: string,
  over: Record<string, unknown> = {}
): Promise<void> {
  installOpencodeApi(platform, [], over)
  await act(async () => {
    render(<ProviderList />)
  })
  await act(async () => {
    window.dispatchEvent(new CustomEvent('settings:add-provider'))
  })
  await act(async () => {
    fireEvent.click(
      screen.getAllByTestId('ProviderAddSheet.catalog').find((el) => el.dataset.id === 'anthropic')!
    )
  })
  await act(async () => {
    fireEvent.click(screen.getByTestId('VendorOAuthFlow.start'))
  })
}

/**
 * The SECOND host of the same flow: an already-connected provider re-authing
 * from its Manage sheet. That affordance used to be an inline panel on the
 * pane's row, then a block in the configuration dialog; it is the sheet's
 * credential group now, and the flow machinery is one component shared with the
 * Add sheet — so this pins that the move did not fork it.
 */
async function reauthFromSheet(platform: string): Promise<void> {
  installOpencodeApi(platform, [CONNECTED_ROW])
  await act(async () => {
    render(<ProviderList />)
  })
  await act(async () => {
    fireEvent.click(await screen.findByTestId('ProviderList.manage'))
  })
  await act(async () => {
    fireEvent.click(await screen.findByTestId('VendorOAuthFlow.start'))
  })
}

describe('Settings › the provider sheets — opencode OAuth', () => {
  beforeEach(() => {
    useSessionStore.setState({ vendorOAuth: null })
  })

  it('shows the native notice as plain text before opening or polling, and can cancel then retry', async () => {
    const notice = 'Google AI plan\n<b>Read before continuing</b>'
    const authorize = vi.fn(async () => ({
      url: AUTHORIZE_URL,
      method: 'auto',
      instructions: 'Open',
      notice
    }))
    await openAddSheetOAuth('darwin', {
      vendorAuthOauthAuthorize: authorize,
      vendorAuthOauthCallback: vi.fn(async () => false)
    })
    const message = screen.getByTestId('VendorOAuthFlow.notice')
    expect(message.textContent).toBe(notice)
    expect(message.children).toHaveLength(0)
    expect(window.open).not.toHaveBeenCalled()
    expect(window.api.vendorAuthOauthCallback).not.toHaveBeenCalled()
    const cancelled = useSessionStore.getState().vendorOAuth!
    await act(async () => {
      fireEvent.click(screen.getByTestId('VendorOAuthFlow.cancel'))
    })
    expect(window.api.vendorAuthOauthCancel).toHaveBeenCalledWith('opencode')
    expect(screen.queryByTestId('VendorOAuthFlow.notice')).toBeNull()
    await act(async () => {
      fireEvent.click(screen.getByTestId('VendorOAuthFlow.start'))
    })
    await useSessionStore.getState().authorizeVendorOAuth('opencode', 'anthropic', cancelled)
    expect(window.open).not.toHaveBeenCalled()
    expect(window.api.vendorAuthOauthCallback).not.toHaveBeenCalled()
    await act(async () => {
      fireEvent.click(screen.getByTestId('VendorOAuthFlow.continue'))
    })
    expect(authorize).toHaveBeenCalledTimes(2)
    expect(window.open).toHaveBeenCalledExactlyOnceWith(AUTHORIZE_URL, '_blank')
    expect(window.api.vendorAuthOauthCallback).toHaveBeenCalledExactlyOnceWith(
      'opencode',
      'anthropic',
      0
    )
    expect(screen.getByTestId('VendorOAuthFlow.start')).toBeEnabled()
    expect(screen.queryByTestId('VendorOAuthFlow.notice')).toBeNull()
  })

  it.each(['back', 'cancel', 'close'])(
    'abandons an unacknowledged attempt on Add sheet %s',
    async (control) => {
      await openAddSheetOAuth('darwin', {
        vendorAuthOauthAuthorize: vi.fn(async () => ({
          url: AUTHORIZE_URL,
          method: 'auto',
          instructions: 'Open',
          notice: 'Terms'
        }))
      })
      expect(screen.getByTestId('VendorOAuthFlow.notice')).toBeTruthy()
      await act(async () => {
        fireEvent.click(screen.getByTestId(`ProviderAddSheet.${control}`))
      })
      expect(window.api.vendorAuthOauthCancel).toHaveBeenCalledExactlyOnceWith('opencode')
      expect(useSessionStore.getState().vendorOAuth).toBeNull()
      expect(window.open).not.toHaveBeenCalled()
    }
  )

  it('retires a notice at expiry, leaving a fresh sign-in available', async () => {
    vi.useFakeTimers()
    try {
      await openAddSheetOAuth('darwin', {
        vendorAuthOauthAuthorize: vi.fn(async () => ({
          url: AUTHORIZE_URL,
          method: 'auto',
          instructions: 'Open',
          notice: 'Terms',
          expiresAt: Date.now() + 1000
        }))
      })
      expect(screen.getByTestId('VendorOAuthFlow.notice')).toBeTruthy()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000)
      })
      expect(screen.queryByTestId('VendorOAuthFlow.continue')).toBeNull()
      expect(screen.getByTestId('VendorOAuthFlow.start')).toBeEnabled()
      expect(window.open).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['web', 'darwin'])(
    'requires acknowledgement before the %s code flow',
    async (platform) => {
      await openAddSheetOAuth(platform, {
        vendorAuthOauthAuthorize: vi.fn(async () => ({
          url: AUTHORIZE_URL,
          method: 'code',
          instructions: 'Paste code',
          notice: 'Terms'
        }))
      })
      const next = platform === 'web' ? 'OAuthPasteBackFlow' : 'VendorOAuthFlow.code'
      expect(screen.queryByTestId(next)).toBeNull()
      expect(window.open).not.toHaveBeenCalled()
      await act(async () => {
        fireEvent.click(screen.getByTestId('VendorOAuthFlow.continue'))
      })
      expect(screen.getByTestId(next)).toBeTruthy()
      expect(window.open).toHaveBeenCalledTimes(platform === 'web' ? 0 : 1)
      expect(window.api.vendorAuthOauthCallback).not.toHaveBeenCalled()
    }
  )

  it('a code submitted after the host released the attempt offers retry, not success', async () => {
    await openAddSheetOAuth('darwin', {
      vendorAuthOauthCallback: vi.fn(async () => false)
    })
    fireEvent.change(screen.getByTestId('VendorOAuthFlow.code'), { target: { value: 'old' } })
    await act(async () => {
      fireEvent.click(screen.getByTestId('VendorOAuthFlow.submit'))
    })
    expect(screen.getByTestId('VendorOAuthFlow.error').textContent).toContain('Try again')
    expect(screen.getByTestId('VendorOAuthFlow.start')).toBeEnabled()
  })

  it('on web: the shared paste-back flow replaces the local instructions UI', async () => {
    await openAddSheetOAuth('web')
    const flow = screen.getByTestId('OAuthPasteBackFlow')
    expect(flow).toHaveAttribute('data-variant', 'url')
    expect(flow).toHaveAttribute('data-id', 'anthropic')
    // The desktop-only local UI is NOT also on screen.
    expect(screen.queryByPlaceholderText('Paste code here')).toBeNull()

    fireEvent.change(screen.getByTestId('OAuthPasteBackFlow.input'), { target: { value: 'k9' } })
    await act(async () => {
      fireEvent.click(screen.getByTestId('OAuthPasteBackFlow.submit'))
    })
    expect(window.api.vendorAuthOauthCallback).toHaveBeenCalledWith(
      'opencode',
      'anthropic',
      0,
      'k9'
    )
  })

  it('on desktop: the legacy instructions + code box, no shared flow (platform pin)', async () => {
    await openAddSheetOAuth('darwin')
    expect(screen.queryByTestId('OAuthPasteBackFlow')).toBeNull()
    expect(screen.getByPlaceholderText('Paste code here')).toBeTruthy()
    expect(window.open).toHaveBeenCalledWith(AUTHORIZE_URL, '_blank')

    fireEvent.change(screen.getByTestId('VendorOAuthFlow.code'), { target: { value: 'k9' } })
    await act(async () => {
      fireEvent.click(screen.getByTestId('VendorOAuthFlow.submit'))
    })
    expect(window.api.vendorAuthOauthCallback).toHaveBeenCalledWith(
      'opencode',
      'anthropic',
      0,
      'k9'
    )
  })

  it('on web: re-authing from the Manage sheet parks the same paste-back flow', async () => {
    await reauthFromSheet('web')
    // Inside the sheet, not on the list behind it.
    const sheet = screen.getByTestId('ProviderSheet')
    const flow = within(sheet).getByTestId('OAuthPasteBackFlow')
    expect(flow).toHaveAttribute('data-variant', 'url')
    expect(flow).toHaveAttribute('data-id', 'anthropic')

    fireEvent.change(within(sheet).getByTestId('OAuthPasteBackFlow.input'), {
      target: { value: 'k9' }
    })
    await act(async () => {
      fireEvent.click(within(sheet).getByTestId('OAuthPasteBackFlow.submit'))
    })
    expect(window.api.vendorAuthOauthCallback).toHaveBeenCalledWith(
      'opencode',
      'anthropic',
      0,
      'k9'
    )
  })

  it('on desktop: re-authing from the Manage sheet keeps the local code box', async () => {
    await reauthFromSheet('darwin')
    const sheet = screen.getByTestId('ProviderSheet')
    expect(within(sheet).queryByTestId('OAuthPasteBackFlow')).toBeNull()
    expect(within(sheet).getByPlaceholderText('Paste code here')).toBeTruthy()
  })
})
