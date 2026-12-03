import { describe, it, expect } from 'vitest'
import { parseCliContextWindow } from '../cli-context-window'

describe('parseCliContextWindow', () => {
  it('reads an enrolled session: the 400K window and its threshold', () => {
    expect(
      parseCliContextWindow({
        maxTokens: 400_000,
        autoCompactThreshold: 367_000,
        isAutoCompactEnabled: true
      })
    ).toEqual({ size: 400_000, compactAt: 367_000 })
  })

  it('reports compactAt null when auto-compact is off', () => {
    expect(parseCliContextWindow({ maxTokens: 1_000_000, isAutoCompactEnabled: false })).toEqual({
      size: 1_000_000,
      compactAt: null
    })
  })

  it.each([{}, { maxTokens: 0 }, { maxTokens: NaN }, { maxTokens: '1000000' }, { maxTokens: 1.5 }])(
    'returns null without a usable maxTokens (%j)',
    (raw) => {
      expect(parseCliContextWindow(raw)).toBeNull()
    }
  )

  it.each([null, undefined, 'x', 7])('returns null for a non-object (%j)', (raw) => {
    expect(parseCliContextWindow(raw)).toBeNull()
  })

  it.each([{ autoCompactThreshold: 500_000 }, { autoCompactThreshold: 'x' }, {}])(
    'leaves compactAt unknown for a threshold that is missing, junk or past the window (%j)',
    (extra) => {
      expect(
        parseCliContextWindow({ maxTokens: 400_000, isAutoCompactEnabled: true, ...extra })
      ).toEqual({ size: 400_000, compactAt: undefined })
    }
  )
})
