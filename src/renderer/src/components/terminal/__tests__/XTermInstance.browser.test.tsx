/**
 * Layer 2b: the terminal's mouse geometry and clipboard keys in real Chromium
 * (docs/testing-strategy.md).
 *
 * xterm has no notion of CSS `zoom`, which SessionView puts on the whole app
 * (`uiFontScale`): it divided a zoomed mouse offset by an unzoomed cell, so at
 * 110% a drag selected rows below the pointer. jsdom has no layout and mocks
 * xterm, so only this can see it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, type RenderResult } from '@testing-library/react'
import { userEvent } from 'vitest/browser'
import { FONT_SCALES, settle } from '@test/helpers/mobile-layout'
import {
  App,
  drawWith,
  mount,
  setScale,
  setupTerminalSpec,
  term,
  untilDrawnBy,
  webglCanvases,
  written,
  type Renderer
} from './terminal-harness'

/** The clipboard modifier of the machine RUNNING the test (CI is Linux). */
const HOST_IS_MAC = /^Mac/.test(navigator.platform)

setupTerminalSpec()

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

describe.each<Renderer>(['dom', 'webgl'])('mouse selection under the app zoom (%s)', (renderer) => {
  beforeEach(() => drawWith(renderer))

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

  // Software WebGL is slow: there, one scale whose cells are rounded and the largest.
  for (const scale of renderer === 'webgl' ? [1.1, 1.5] : [...FONT_SCALES, 1.25]) {
    it(`selects the cells under the pointer at uiFontScale ${scale}`, async () => {
      await mount(scale)
      expectExactSelection()
    })
  }

  it.skipIf(renderer === 'webgl')(
    'draws the text at the app scale and fills the same box',
    async () => {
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
    }
  )

  /** Rerender at another scale, as a change in Settings does. */
  async function rescale(view: RenderResult, scale: number): Promise<void> {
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
  it.skipIf(renderer === 'webgl').each([1.5, 1])(
    'scrolls on from the same line after a change to %s',
    async (to) => {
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
    }
  )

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

describe('the WebGL renderer', () => {
  const cellWidth = (): number =>
    term.element!.querySelector('.xterm-screen')!.getBoundingClientRect().width / term.cols

  it.each([1.1, 1.25])('keeps the text as wide as the DOM renderer at %s', async (scale) => {
    drawWith('dom')
    await mount(scale)
    const dom = cellWidth()
    cleanup()
    drawWith('webgl')
    await mount(scale)
    // Floored cells (xterm's own) are up to a whole device pixel narrower.
    expect(Math.abs(cellWidth() - dom)).toBeLessThanOrEqual(0.55 / window.devicePixelRatio)
  })

  // A browser allows about 16 live contexts, and tabs are never unmounted.
  it('holds a context only while the tab is on screen', async () => {
    drawWith('webgl')
    const view = await mount(1.1)
    const cols = term.cols
    const first = webglCanvases()[0].getContext('webgl2')!
    expect(first.isContextLost()).toBe(false)

    view.rerender(<App scale={1.1} active={false} />)
    await settle()
    expect(webglCanvases()).toHaveLength(0)
    expect(first.isContextLost()).toBe(true)

    view.rerender(<App scale={1.1} />)
    await untilDrawnBy('webgl')
    expect(webglCanvases()).toHaveLength(1)
    expect(term.cols).toBe(cols)

    // Closing the tab: the terminal goes first and takes its canvas with it.
    const second = webglCanvases()[0].getContext('webgl2')!
    cleanup()
    expect(second.isContextLost()).toBe(true)
  })

  it('leaves software WebGL alone', async () => {
    drawWith('dom')
    await mount(1)
    expect(webglCanvases()).toHaveLength(0)
    expect(term.element!.querySelector('.xterm-rows')!.textContent).toContain('line101')
  })

  it('goes back to the DOM renderer when the context is lost for good', async () => {
    drawWith('webgl')
    await mount(1.1)
    webglCanvases()[0].getContext('webgl2')!.getExtension('WEBGL_lose_context')!.loseContext()
    // xterm waits three seconds for the browser to restore it.
    await untilDrawnBy('dom')
    expect(webglCanvases()).toHaveLength(0)
    expect(term.element!.querySelector('.xterm-rows')!.textContent).toContain('line101')
    expect(term.options.letterSpacing).toBe(0)
  })
})

describe('clipboard keys with real key presses', () => {
  // The bindings under test are the Windows and Linux ones, whatever runs this.
  beforeEach(() => vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Win32'))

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
    written.length = 0
    await userEvent.keyboard(HOST_IS_MAC ? '{Meta>}v{/Meta}' : '{Control>}v{/Control}')
    await vi.waitFor(() => expect(written).toEqual(['line102']))
  })
})
