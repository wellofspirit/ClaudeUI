import { describe, it, expect, vi, afterEach } from 'vitest'
import { installBackgroundMotionPause } from '../background-motion'

let uninstall: (() => void) | undefined
afterEach(() => {
  uninstall?.()
  uninstall = undefined
  vi.restoreAllMocks()
  vi.useRealTimers()
})

function stubWindow({ focused, visible }: { focused: boolean; visible: boolean }): {
  set: (next: { focused?: boolean; visible?: boolean }) => void
} {
  const state = { focused, visible }
  vi.spyOn(document, 'hasFocus').mockImplementation(() => state.focused)
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() =>
    state.visible ? 'visible' : 'hidden'
  )
  return { set: (next) => Object.assign(state, next) }
}

const motion = (): string | undefined => document.documentElement.dataset.motion

describe('installBackgroundMotionPause', () => {
  it('leaves motion running for a focused, visible window', () => {
    stubWindow({ focused: true, visible: true })
    uninstall = installBackgroundMotionPause()
    expect(motion()).toBeUndefined()
  })

  it('pauses at install when the window starts in the background', () => {
    stubWindow({ focused: false, visible: true })
    uninstall = installBackgroundMotionPause()
    expect(motion()).toBe('paused')
  })

  it('pauses after the window loses focus, once focus has settled', () => {
    vi.useFakeTimers()
    const win = stubWindow({ focused: true, visible: true })
    uninstall = installBackgroundMotionPause()
    win.set({ focused: false })
    window.dispatchEvent(new Event('blur'))
    expect(motion()).toBeUndefined()
    vi.runAllTimers()
    expect(motion()).toBe('paused')
  })

  it('keeps running when focus only moved into a nested frame (hasFocus stays true)', () => {
    vi.useFakeTimers()
    stubWindow({ focused: true, visible: true })
    uninstall = installBackgroundMotionPause()
    window.dispatchEvent(new Event('blur'))
    vi.runAllTimers()
    expect(motion()).toBeUndefined()
  })

  it('resumes on focus, and a focus inside the blur delay wins', () => {
    vi.useFakeTimers()
    const win = stubWindow({ focused: false, visible: true })
    uninstall = installBackgroundMotionPause()
    expect(motion()).toBe('paused')
    window.dispatchEvent(new Event('blur'))
    win.set({ focused: true })
    window.dispatchEvent(new Event('focus'))
    vi.runAllTimers()
    expect(motion()).toBeUndefined()
  })

  it('pauses when the page is hidden even while it reports focus', () => {
    vi.useFakeTimers()
    const win = stubWindow({ focused: true, visible: true })
    uninstall = installBackgroundMotionPause()
    win.set({ visible: false })
    document.dispatchEvent(new Event('visibilitychange'))
    vi.runAllTimers()
    expect(motion()).toBe('paused')
  })

  it('a restore checks focus after it settles, not while the page turns visible', () => {
    vi.useFakeTimers()
    const win = stubWindow({ focused: false, visible: false })
    uninstall = installBackgroundMotionPause()
    win.set({ visible: true })
    document.dispatchEvent(new Event('visibilitychange'))
    win.set({ focused: true })
    vi.runAllTimers()
    expect(motion()).toBeUndefined()
  })

  // Focus that comes back straight into a nested frame never fires the top window's `focus`.
  it('a press in the window re-checks and resumes', () => {
    const win = stubWindow({ focused: false, visible: true })
    uninstall = installBackgroundMotionPause()
    expect(motion()).toBe('paused')
    win.set({ focused: true })
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    expect(motion()).toBeUndefined()
  })

  it('uninstall stops tracking and clears the attribute', () => {
    const win = stubWindow({ focused: false, visible: true })
    const stop = installBackgroundMotionPause()
    expect(motion()).toBe('paused')
    stop()
    expect(motion()).toBeUndefined()
    win.set({ visible: false })
    document.dispatchEvent(new Event('pointerdown'))
    expect(motion()).toBeUndefined()
  })
})
