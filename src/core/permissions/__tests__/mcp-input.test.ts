import { describe, expect, it } from 'vitest'
import { mcpInputMatches } from '../mcp-input'

describe('MCP input rules (ADR-085)', () => {
  it.each(['deny', 'ask', 'allow'] as const)('keeps whole-tool %s rules', (tier) => {
    expect(mcpInputMatches(undefined, undefined, tier)).toBe(true)
    expect(mcpInputMatches('*', {}, tier)).toBe(true)
  })

  it.each([
    ['text:red', 'red', true],
    ['text:red', 'red\n', false],
    ['text:r*', 'Red', false],
    ['text:r*', 'bread', false],
    ['text:r*', 'r', true],
    ['text:r**e*d', 'r\ne/d', true],
    ['text:*ed', 'red!', false],
    ['text:ab*bc', 'abc', false],
    ['text:*ab*bc', 'abc', false],
    ['text:https://a:443/[x]?.*', 'https://a:443/[x]?.json', true],
    ['text:a\\b', 'a/b', false],
    ['text:a/../b', 'b', false],
    ['text:*', '', true]
  ] as const)('%s against %j', (specifier, text, hit) => {
    for (const tier of ['deny', 'ask'] as const)
      expect(mcpInputMatches(specifier, { text }, tier)).toBe(hit)
    expect(mcpInputMatches(specifier, { text }, 'allow')).toBe(false)
  })

  it('restricts the whole tool on an unknown, inherited, non-string or unreadable field', () => {
    for (const input of [
      undefined,
      null,
      'blue',
      {},
      { text: 1 },
      { text: ['blue'] },
      { text: null },
      Object.create({ text: 'blue' }),
      Object.defineProperty({}, 'text', {
        get() {
          throw new Error('do not invoke')
        }
      })
    ]) {
      expect(mcpInputMatches('text:red', input, 'deny')).toBe(true)
      expect(mcpInputMatches('text:red', input, 'ask')).toBe(true)
      expect(mcpInputMatches('text:red', input, 'allow')).toBe(false)
    }
  })

  it.each(['text', ':red', 'text:', 'text.nested:red', 'text :red'])(
    'does not lift restrictions for malformed or unsupported %s',
    (specifier) => {
      const input = { text: 'blue', 'text.nested': 'blue' }
      expect(mcpInputMatches(specifier, input, 'ask')).toBe(true)
      expect(mcpInputMatches(specifier, input, 'deny')).toBe(true)
      expect(mcpInputMatches(specifier, input, 'allow')).toBe(false)
    }
  )

  it('does not backtrack on repeated wildcards', () => {
    expect(
      mcpInputMatches(`text:${'*a'.repeat(1000)}*b*`, { text: 'a'.repeat(10000) }, 'deny')
    ).toBe(false)
  })
})
