import { describe, expect, it } from 'vitest'
import { providerIdForBucket, providerLabel } from '../provider-label'

describe('provider grouping and labels', () => {
  it.each([
    ['antigravity:google:native', 'anthropic', 'antigravity', 'Google (Antigravity)'],
    ['antigravity:google:native', 'google', 'antigravity', 'Google (Antigravity)'],
    ['antigravity:another-account', 'anthropic', 'antigravity', 'Google (Antigravity)'],
    ['anthropic:org:acct', 'other', 'anthropic', 'Anthropic'],
    ['chatgpt:workspace:user', 'other', 'openai', 'OpenAI'],
    ['openrouter:key:digest', 'openrouter', 'openrouter', 'openrouter'],
    ['pi:openai-codex:native', 'openai-codex', 'openai', 'OpenAI'],
    ['opencode:google:native', 'google', 'google', 'google'],
    ['unknown', 'anthropic', 'anthropic', 'Anthropic']
  ])('%s on %s groups under %s', (accountKey, vendorId, expectedId, expectedLabel) => {
    const id = providerIdForBucket(accountKey, vendorId)
    expect(id).toBe(expectedId)
    expect(providerLabel(id)).toBe(expectedLabel)
  })
})
