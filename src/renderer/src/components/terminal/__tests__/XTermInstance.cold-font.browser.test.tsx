/**
 * Layer 2b: the first terminal of a page, opened before anything has used the
 * terminal's web font. Alone in its file on purpose: a file gets a page of its own,
 * and any earlier terminal would have loaded the font.
 */
import { expect, it } from 'vitest'
import { drawWith, mount, setupTerminalSpec, term } from './terminal-harness'

setupTerminalSpec()

it('fits the WebGL grid to the font it draws with, and loads the bold face too', async () => {
  const loaded = (): boolean[] =>
    ['12px', 'bold 12px'].map((font) => document.fonts.check(`${font} "JetBrains Mono"`))
  expect(loaded()).toEqual([false, false])

  drawWith('webgl')
  await mount(1)
  // The glyph atlas caches what it draws first, so both must be here by now.
  expect(loaded()).toEqual([true, true])

  // Cells measured in the fallback font made the grid taller than its box, and hid
  // the last rows: the prompt. (Heights, as FitAddon does not count the box's padding.)
  const screen = term.element!.querySelector('.xterm-screen')!.getBoundingClientRect().height
  const host = term.element!.parentElement!.getBoundingClientRect().height
  expect(screen).toBeLessThanOrEqual(host)
  // And it still fills the box, short of one more row.
  expect(host - screen).toBeLessThan(screen / term.rows)
})
