import { describe, it, expect } from 'vitest'
import { buildStartBrief, parseStartBrief, sessionRefsIn } from '../start-brief'

const input = {
  parentRef: 's-abc234',
  parentTitle: 'Triage',
  background: 'We split the audit.',
  prompt: 'Do not edit until GO.'
}

describe('buildStartBrief', () => {
  it('writes the exact text the session tools have always sent', () => {
    expect(buildStartBrief(input)).toBe(
      'Background (from session s-abc234 "Triage" that started this one):\nWe split the audit.\n\nTask:\nDo not edit until GO.'
    )
  })
})

describe('parseStartBrief', () => {
  it('reads the starter back out of what the builder wrote', () => {
    expect(parseStartBrief(buildStartBrief(input))).toEqual({ ref: 's-abc234' })
    expect(parseStartBrief(buildStartBrief({ ...input, background: '' }))).toEqual({
      ref: 's-abc234'
    })
  })

  it.each([
    ['plain text', 'please start'],
    ['a leading space', ` ${buildStartBrief(input)}`],
    ['a ref we never mint (contains i)', buildStartBrief({ ...input, parentRef: 's-abci34' })],
    ['an X-Agent ledger id', buildStartBrief({ ...input, parentRef: 'dispatch-1' })],
    ['a title with a quote', buildStartBrief({ ...input, parentTitle: 'a" b' })],
    ['no task section', 'Background (from session s-abc234 "T" that started this one):\nbg']
  ])('is null for %s', (_name, text) => {
    expect(parseStartBrief(text)).toBeNull()
  })
})

describe('sessionRefsIn', () => {
  it('lists each ref once, in order, and ignores lookalikes', () => {
    expect(
      sessionRefsIn('ask s-abc234 or s-xyz789, then s-abc234 again; not xs-abc234, s-abc2345, s-ab')
    ).toEqual(['s-abc234', 's-xyz789'])
  })
})
