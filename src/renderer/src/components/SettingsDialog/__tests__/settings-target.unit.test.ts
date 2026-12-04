import { describe, it, expect, vi } from 'vitest'
import {
  SETTINGS_PAGE_IDS,
  credentialSettingsName,
  openCredentialSettings,
  settingsTargetFromEvent
} from '../settings-target'
import { PAGES } from '../settings-pages'

const openSettings = (detail?: unknown): Event => new CustomEvent('open-settings', { detail })

describe('settingsTargetFromEvent', () => {
  it('passes a known page and its group through', () => {
    expect(settingsTargetFromEvent(openSettings({ page: 'models', group: 'providers' }))).toEqual({
      page: 'models',
      group: 'providers'
    })
  })

  it('reads the bare form as "just open Settings"', () => {
    expect(settingsTargetFromEvent(openSettings())).toBeUndefined()
    expect(settingsTargetFromEvent(openSettings({ group: 'providers' }))).toBeUndefined()
  })

  it('an UNKNOWN page is no target — the page lookup throws from inside render', () => {
    // `general` is not a page. As a target it reached `pageById`, which throws,
    // and the top-level error boundary replaced the whole window.
    expect(settingsTargetFromEvent(openSettings({ page: 'general' }))).toBeUndefined()
    expect(settingsTargetFromEvent(openSettings({ page: 42 }))).toBeUndefined()
  })

  // ADR-074 §7: Models & providers › Accounts became Subscriptions. A link
  // written before that (a notification, another pane, an older client) must
  // still land where the accounts are now.
  it('lands an old `accounts` link on Subscriptions, and only on the models page', () => {
    expect(settingsTargetFromEvent(openSettings({ page: 'models', group: 'accounts' }))).toEqual({
      page: 'models',
      group: 'subscriptions'
    })
    // The alias is page-scoped: another page's `accounts` group is not this one.
    expect(settingsTargetFromEvent(openSettings({ page: 'remote', group: 'accounts' }))).toEqual({
      page: 'remote',
      group: 'accounts'
    })
    // Every alias names a group that exists.
    const models = PAGES.find((page) => page.id === 'models')!
    expect(models.groups.map((group) => group.id)).toContain('subscriptions')
    expect(models.groups.map((group) => group.id)).not.toContain('accounts')
  })

  it('drops a group that is not a string rather than navigating with it', () => {
    expect(settingsTargetFromEvent(openSettings({ page: 'models', group: 7 }))).toEqual({
      page: 'models',
      group: undefined
    })
  })
})

describe('SETTINGS_PAGE_IDS', () => {
  it('is exactly the pages that exist — the guard above is only as good as this list', () => {
    expect([...SETTINGS_PAGE_IDS].sort()).toEqual(PAGES.map((page) => page.id).sort())
  })
})

describe('openCredentialSettings', () => {
  const opened = (providerId: string): unknown => {
    const listener = vi.fn()
    window.addEventListener('open-settings', listener)
    openCredentialSettings(providerId)
    window.removeEventListener('open-settings', listener)
    return (listener.mock.calls[0][0] as CustomEvent).detail
  }

  it("sends Antigravity's sign-in to its Subscriptions block, every other credential to Models & providers", () => {
    expect(opened('antigravity:google')).toEqual({ page: 'models', group: 'subscriptions' })
    expect(opened('pi:anthropic')).toEqual({ page: 'models', group: 'providers' })
    expect(opened('opencode:openrouter')).toEqual({ page: 'models', group: 'providers' })
    expect(credentialSettingsName('antigravity:google')).toBe('Subscriptions')
    expect(credentialSettingsName('pi:anthropic')).toBe('provider settings')
  })
})
