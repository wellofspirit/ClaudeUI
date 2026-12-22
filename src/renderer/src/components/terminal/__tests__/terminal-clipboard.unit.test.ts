// @vitest-environment jsdom
/**
 * Which Ctrl+C / Ctrl+V presses the terminal keeps and which it gives to the
 * clipboard. The round trip through a real xterm and a real clipboard is in
 * XTermInstance.browser.test.tsx.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { attachClipboardKeys } from '../terminal-clipboard'

let handler: ((e: KeyboardEvent) => boolean) | undefined
let selected: boolean
const execCommand = vi.fn(() => true)

const term = {
  hasSelection: () => selected,
  clearSelection: vi.fn(() => {
    selected = false
  }),
  attachCustomKeyEventHandler: (h: (e: KeyboardEvent) => boolean) => {
    handler = h
  }
}

function attachOn(platform: string): void {
  vi.spyOn(navigator, 'platform', 'get').mockReturnValue(platform)
  attachClipboardKeys(term)
}

/** Run one event through the handler: does xterm process it, is the browser's default kept? */
function press(
  key: 'c' | 'v',
  init: KeyboardEventInit = {},
  type = 'keydown'
): { xterm: boolean; browser: boolean } {
  const e = new KeyboardEvent(type, {
    key,
    keyCode: key === 'c' ? 67 : 86,
    ctrlKey: true,
    cancelable: true,
    ...init
  })
  const xterm = handler!(e)
  return { xterm, browser: !e.defaultPrevented }
}

beforeEach(() => {
  handler = undefined
  selected = false
  term.clearSelection.mockClear()
  execCommand.mockClear().mockReturnValue(true)
  // jsdom has no execCommand
  Object.defineProperty(document, 'execCommand', { value: execCommand, configurable: true })
})

afterEach(() => {
  vi.restoreAllMocks()
  Reflect.deleteProperty(document, 'execCommand')
})

describe('attachClipboardKeys', () => {
  it.each(['MacIntel', 'iPad', 'iPhone'])('leaves Ctrl alone on %s, which has Cmd', (platform) => {
    attachOn(platform)
    expect(handler).toBeUndefined()
  })

  it.each(['Win32', 'Linux x86_64'])('gives Ctrl+V to the browser on %s', (platform) => {
    attachOn(platform)
    expect(press('v')).toEqual({ xterm: false, browser: true })
  })

  it('matches the layout letter, not the character it types (Cyrillic)', () => {
    attachOn('Win32')
    expect(press('v', { key: 'м' })).toEqual({ xterm: false, browser: true })
  })

  it('keeps AltGr and the shifted chords for xterm', () => {
    attachOn('Win32')
    selected = true
    for (const extra of [{ altKey: true }, { shiftKey: true }, { metaKey: true }]) {
      expect(press('v', extra)).toEqual({ xterm: true, browser: true })
      expect(press('c', extra)).toEqual({ xterm: true, browser: true })
    }
    expect(execCommand).not.toHaveBeenCalled()
  })

  it('interrupts when nothing is selected', () => {
    attachOn('Win32')
    expect(press('c').xterm).toBe(true)
    expect(execCommand).not.toHaveBeenCalled()
  })

  it('copies a selection and clears it, so the next press interrupts', () => {
    attachOn('Win32')
    selected = true
    expect(press('c')).toEqual({ xterm: false, browser: false })
    expect(execCommand).toHaveBeenCalledWith('copy')
    expect(selected).toBe(false)

    press('c', {}, 'keyup')
    expect(press('c').xterm).toBe(true)
  })

  it('does not interrupt when the copying press is held down', () => {
    attachOn('Win32')
    selected = true
    press('c')
    expect(press('c', { repeat: true })).toEqual({ xterm: false, browser: false })
    expect(press('c', { repeat: true }).xterm).toBe(false)
    // A held interrupt still repeats, as before.
    expect(press('c').xterm).toBe(true)
    expect(press('c', { repeat: true }).xterm).toBe(true)
  })

  it('keeps the selection when the browser refuses the copy', () => {
    attachOn('Win32')
    selected = true
    execCommand.mockReturnValue(false)
    expect(press('c').xterm).toBe(false)
    expect(selected).toBe(true)
  })
})
