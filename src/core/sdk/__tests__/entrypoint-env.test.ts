import { describe, it, expect } from 'vitest'
import { buildEnv } from '../args'

describe('buildEnv entrypoint identification', () => {
  it('sets CLAUDE_CODE_ENTRYPOINT=claude-desktop on every spawn', () => {
    const env = buildEnv({})
    expect(env.CLAUDE_CODE_ENTRYPOINT).toBe('claude-desktop')
  })

  it('overrides an inherited CLAUDE_CODE_ENTRYPOINT from the parent process', () => {
    const env = buildEnv({ CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' })
    expect(env.CLAUDE_CODE_ENTRYPOINT).toBe('claude-desktop')
  })
})

describe('buildEnv account switching (2.1.345)', () => {
  it('lets every spawn continue a session another account started', () => {
    expect(buildEnv({}).CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG).toBe('1')
    // An inherited value cannot turn the dialog back on: multi-account relies on it.
    expect(
      buildEnv({ CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: '0' }).CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG
    ).toBe('1')
  })
})
