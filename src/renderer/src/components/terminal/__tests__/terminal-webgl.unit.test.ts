import { describe, expect, it, vi } from 'vitest'

// The addon needs a browser to load; the arithmetic does not.
vi.mock('@xterm/addon-webgl', () => ({ WebglAddon: class {} }))

import { roundingLetterSpacing } from '../terminal-webgl'

describe('roundingLetterSpacing', () => {
  // JetBrains Mono advances 0.6em; the renderer floors `width * dpr` and adds this.
  it.each([
    { size: 12, dpr: 1, cell: 7 }, // 7.2
    { size: 13.2, dpr: 1, cell: 8 }, // 7.92, was 7
    { size: 12, dpr: 1.5, cell: 11 }, // 10.8
    { size: 13.2, dpr: 2, cell: 16 }, // 15.84
    { size: 15, dpr: 1, cell: 9 } // 9 exactly
  ])('rounds the $size px cell to $cell device px at $dpr x', ({ size, dpr, cell }) => {
    const width = size * 0.6
    expect(Math.floor(width * dpr) + roundingLetterSpacing(width, dpr)).toBe(cell)
  })
})
