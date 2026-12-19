import { afterEach, describe, expect, it, vi } from 'vitest'
import { applyTheme, restoreCachedTheme } from '../theme'

const theme = (): string | undefined => document.documentElement.dataset.theme

afterEach(() => {
  vi.restoreAllMocks()
  localStorage.clear()
  delete document.documentElement.dataset.theme
})

describe('applyTheme', () => {
  it('sets data-theme and remembers the theme for the next fresh load', () => {
    applyTheme('monokai')
    expect(theme()).toBe('monokai')

    delete document.documentElement.dataset.theme
    restoreCachedTheme()
    expect(theme()).toBe('monokai')
  })

  it('clears data-theme for dark and remembers dark too', () => {
    applyTheme('light')
    applyTheme('dark')
    expect(theme()).toBeUndefined()

    document.documentElement.dataset.theme = 'light'
    restoreCachedTheme()
    expect(theme()).toBeUndefined()
  })

  it('still applies when storage throws', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    applyTheme('light')
    expect(theme()).toBe('light')
  })
})

describe('restoreCachedTheme', () => {
  it('leaves the default when nothing is cached', () => {
    restoreCachedTheme()
    expect(theme()).toBeUndefined()
  })

  it.each(['solarized', '', 'toString', '__proto__'])('ignores an unknown value %j', (v) => {
    localStorage.setItem('claudeui.theme', v)
    restoreCachedTheme()
    expect(theme()).toBeUndefined()
  })

  it('leaves the default when storage throws', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    expect(() => restoreCachedTheme()).not.toThrow()
    expect(theme()).toBeUndefined()
  })
})
