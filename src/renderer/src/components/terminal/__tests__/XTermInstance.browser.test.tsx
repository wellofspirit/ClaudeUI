/**
 * Layer 2b: the terminal's mouse geometry and clipboard keys in real Chromium
 * (docs/testing-strategy.md).
 *
 * xterm has no notion of CSS `zoom`, which SessionView puts on the whole app
 * (`uiFontScale`): it divided a zoomed mouse offset by an unzoomed cell, so at
 * 110% a drag selected rows below the pointer. jsdom has no layout and mocks
 * xterm, so only this can see it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import { page, userEvent } from 'vitest/browser'
import { Terminal } from '@xterm/xterm'
import { DEFAULT_SETTINGS, useSessionStore } from '../../../stores/session-store'
import { FONT_SCALES, ZoomFrame, settle } from '@test/helpers/mobile-layout'
import { XTermInstance } from '../XTermInstance'

const WINDOW = { width: 1000, height: 700 }
/** The clipboard modifier of the machine RUNNING the test (CI is Linux). */
const HOST_IS_MAC = /^Mac/.test(navigator.platform)

const realApi = window.api
let written: string[]
let term: Terminal

function setScale(scale: number): void {
  useSessionStore.setState({ settings: { ...DEFAULT_SETTINGS, uiFontScale: scale } })
}

function App({ scale }: { scale: number }): React.JSX.Element {
  return (
    <ZoomFrame scale={scale}>
      <div style={{ height: 500 / scale }}>
        <XTermInstance terminalId="t1" isActive />
      </div>
    </ZoomFrame>
  )
}

/** Mount at `scale` over 300 numbered lines, scrolled back to line 100. */
async function mount(scale: number): Promise<ReturnType<typeof render>> {
  setScale(scale)
  const view = render(<App scale={scale} />)
  await settle()
  const lines = Array.from({ length: 300 }, (_, i) => `line${i} ${'abcdefghij'.repeat(5)}`)
  await new Promise<void>((done) => term.write(lines.join('\r\n'), done))
  term.scrollToLine(100)
  await settle()
  return view
}

/** Page-px centre of a cell, from the DOM xterm drew. */
function cell(row: number, col: number): { clientX: number; clientY: number } {
  const screen = term.element!.querySelector('.xterm-screen')!.getBoundingClientRect()
  return {
    clientX: screen.left + ((col + 0.1) * screen.width) / term.cols,
    clientY: screen.top + ((row + 0.5) * screen.height) / term.rows
  }
}

function drag(from: { row: number; col: number }, to: { row: number; col: number }): void {
  const fire = (type: string, at: { row: number; col: number }, buttons: number): void => {
    const { clientX, clientY } = cell(at.row, at.col)
    document.elementFromPoint(clientX, clientY)!.dispatchEvent(
      new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        detail: 1,
        clientX,
        clientY,
        buttons
      })
    )
  }
  fire('mousedown', from, 1)
  fire('mousemove', to, 1)
  fire('mouseup', to, 0)
}

beforeEach(async () => {
  await page.viewport(WINDOW.width, WINDOW.height)
  written = []
  const unsubscribe = (): void => {}
  Object.defineProperty(window, 'api', {
    configurable: true,
    writable: true,
    value: {
      onTerminalData: () => unsubscribe,
      onTerminalResized: () => unsubscribe,
      attachTerminal: async () => ({ ok: true, cols: 80, rows: 24 }),
      detachTerminal: async () => {},
      resizeTerminal: () => {},
      writeTerminal: (_id: string, data: string) => written.push(data)
    }
  })
  const open = Terminal.prototype.open
  vi.spyOn(Terminal.prototype, 'open').mockImplementation(function (this: Terminal, parent) {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    term = this
    open.call(this, parent)
  })
  // The bindings under test are the Windows and Linux ones, whatever runs this.
  vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Win32')
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  Object.defineProperty(window, 'api', { value: realApi, configurable: true, writable: true })
})

describe('mouse selection under the app zoom', () => {
  /** Drags at the top, the middle and the last row must select what was dragged over. */
  function expectExactSelection(): void {
    for (const row of [1, Math.floor(term.rows / 2), term.rows - 1]) {
      drag({ row, col: 10 }, { row, col: 30 })
      expect(term.buffer.active.viewportY, `row ${row} scrolled the view`).toBe(100)
      expect(term.getSelectionPosition(), `row ${row}`).toEqual({
        start: { x: 10, y: 100 + row },
        end: { x: 30, y: 100 + row }
      })
      term.clearSelection()
    }
  }

  for (const scale of [...FONT_SCALES, 1.25]) {
    it(`selects the cells under the pointer at uiFontScale ${scale}`, async () => {
      await mount(scale)
      expectExactSelection()
    })
  }

  it('draws the text at the app scale and fills the same box', async () => {
    await mount(1)
    const at1 = { rows: term.rows, box: term.element!.parentElement!.getBoundingClientRect() }
    cleanup()
    await mount(1.5)
    const box = term.element!.parentElement!.getBoundingClientRect()
    expect(box.width).toBeCloseTo(at1.box.width, 0)
    expect(box.height).toBeCloseTo(at1.box.height, 0)
    expect(term.options.fontSize).toBe(18)
    // Same box, 1.5x the cell: two thirds of the rows, give or take rounding.
    expect(Math.abs(term.rows - at1.rows / 1.5)).toBeLessThanOrEqual(1)
  })

  /** Rerender at another scale, as a change in Settings does. */
  async function rescale(view: ReturnType<typeof render>, scale: number): Promise<void> {
    await act(async () => {
      setScale(scale)
      view.rerender(<App scale={scale} />)
    })
    await settle()
  }

  it('follows a scale change without remounting', async () => {
    const view = await mount(1)
    const before = term
    await rescale(view, 1.25)
    expect(term).toBe(before)
    expect(term.options.fontSize).toBe(15)
    term.scrollToLine(100)
    expectExactSelection()
  })

  // xterm holds its scroll offset in px, so new cell heights leave it on another line.
  it.each([1.5, 1])('scrolls on from the same line after a change to %s', async (to) => {
    const view = await mount(to === 1 ? 1.5 : 1)
    await rescale(view, to)
    const line = term.buffer.active.viewportY
    term.scrollLines(1)
    expect(term.buffer.active.viewportY).toBe(line + 1)

    term.scrollToBottom()
    await rescale(view, 1.25)
    expect(term.buffer.active.viewportY).toBe(term.buffer.active.baseY)
    term.scrollLines(-1)
    expect(term.buffer.active.viewportY).toBe(term.buffer.active.baseY - 1)
  })

  it('catches up when the scale changed while the panel was closed', async () => {
    const view = await mount(1)
    view.container.style.display = 'none'
    await rescale(view, 1.5)
    view.container.style.display = ''
    await settle()
    const line = term.buffer.active.viewportY
    term.scrollLines(1)
    expect(term.buffer.active.viewportY).toBe(line + 1)
    term.scrollToLine(100)
    expectExactSelection()
  })
})

describe('clipboard keys with real key presses', () => {
  it('Ctrl+C copies a selection, then interrupts; the paste key types the copied text', async () => {
    await mount(1.1)
    drag({ row: 2, col: 0 }, { row: 2, col: 7 })
    expect(term.getSelection()).toBe('line102')
    term.focus()

    await userEvent.keyboard('{Control>}c{/Control}')
    expect(written).toEqual([])
    expect(term.hasSelection()).toBe(false)

    await userEvent.keyboard('{Control>}c{/Control}')
    expect(written).toEqual(['\x03'])

    // On Linux and Windows this press is the binding under test; a mac browser
    // pastes on Cmd+V only, so there it just reads the clipboard back.
    written = []
    await userEvent.keyboard(HOST_IS_MAC ? '{Meta>}v{/Meta}' : '{Control>}v{/Control}')
    await vi.waitFor(() => expect(written).toEqual(['line102']))
  })
})
