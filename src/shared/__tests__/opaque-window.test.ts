/**
 * @vitest-environment node
 *
 * The opaque window is macOS-only and follows "Reduce transparency": every other
 * launch keeps the transparent vibrancy window, and the preload only paints a
 * background when main forwarded the switch.
 */
import { describe, it, expect } from 'vitest'
import {
  OPAQUE_WINDOW_SWITCH,
  opaqueWindowRequested,
  shouldUseOpaqueWindow
} from '../opaque-window'

describe('shouldUseOpaqueWindow', () => {
  it('is true on macOS when the user reduces transparency', () => {
    expect(shouldUseOpaqueWindow('darwin', true)).toBe(true)
  })

  it('keeps the transparent window on macOS otherwise', () => {
    expect(shouldUseOpaqueWindow('darwin', false)).toBe(false)
  })

  it('never applies off macOS (Windows keeps acrylic, Linux its own frame)', () => {
    expect(shouldUseOpaqueWindow('win32', true)).toBe(false)
    expect(shouldUseOpaqueWindow('linux', true)).toBe(false)
  })
})

describe('opaqueWindowRequested', () => {
  it('is false without the switch', () => {
    expect(opaqueWindowRequested([])).toBe(false)
    expect(opaqueWindowRequested(['electron', '.'])).toBe(false)
  })

  it('is true when main forwarded the switch via additionalArguments', () => {
    expect(opaqueWindowRequested(['electron', '.', OPAQUE_WINDOW_SWITCH])).toBe(true)
  })
})
