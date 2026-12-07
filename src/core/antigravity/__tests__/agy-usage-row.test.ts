/** @vitest-environment node */
import { describe, expect, it, vi } from 'vitest'
import { agyUsageEvent } from '../agy-usage-row'
import { peekAgyTier } from '../model-discovery'
import { agyPromptTokens } from '../agy-status-line'
import { recordUsageEvent } from '../../services/usage-recorder'
import { closeDb } from '../../services/db'
import { BlockUsageService } from '../../services/block-usage'
import { buildUsageDashboard } from '../../services/usage-dashboard'
vi.mock('../../services/usage-provider', () => ({ readAccountLimits: async () => [] }))
vi.mock('../model-discovery', () => ({ peekAgyTier: vi.fn(() => null) }))

const usage = {
  inputTokens: 11861,
  outputTokens: 164,
  thoughtTokens: 98,
  cachedReadTokens: 7540,
  cachedWriteTokens: 0,
  totalTokens: 19565
}
const opts = { conversationId: 'conv', reportedModel: 'google/gemini-4-neon' }

describe('agy prompt usage', () => {
  it('records only reported parent tokens, with hook model in preference to the selected model', () => {
    vi.mocked(peekAgyTier).mockReturnValueOnce({ name: 'Google AI Pro' })
    expect(agyUsageEvent(usage, { ...opts, hookModelName: 'claude-opus-5-5' })).toEqual({
      engineId: 'antigravity',
      vendorId: 'anthropic',
      modelId: 'claude-opus-5-5',
      accountKey: 'antigravity:google:native',
      accountLabel: 'Google AI Pro',
      billingType: 'subscription',
      accountId: null,
      accountUuid: null,
      source: 'live',
      origin: 'session',
      parentRoutingId: null,
      sessionId: 'conv',
      messageId: expect.stringMatching(/^antigravity:conv:[a-f0-9-]{36}$/),
      engineCostUsd: null,
      engineCostIsEquivalent: true,
      tokens: { input: 11861, output: 164, cacheRead: 7540, cacheWrite: 0, cacheWrite1h: 0 }
    })
    expect(agyPromptTokens(usage)).toEqual({
      input: 11861,
      output: 164,
      cacheRead: 7540,
      cacheWrite: 0,
      thought: 98
    })
  })
  it('reads the tier per answer, never reuses a message id, falls back to reported model', () => {
    vi.mocked(peekAgyTier).mockReturnValueOnce({ name: 'Free' }).mockReturnValueOnce(null)
    const first = agyUsageEvent(usage, opts),
      second = agyUsageEvent(usage, opts)
    expect(first).toMatchObject({
      billingType: 'free',
      accountLabel: 'Free',
      vendorId: 'google',
      modelId: 'gemini-4-neon'
    })
    expect(second).toMatchObject({ billingType: 'unknown', accountLabel: null })
    expect(first?.messageId).not.toBe(second?.messageId)
  })
  it('groups two recorded Gemini answers into one native account on the usage dashboard', async () => {
    closeDb()
    try {
      for (let i = 0; i < 2; i++) {
        vi.mocked(peekAgyTier).mockReturnValueOnce({ name: 'Google AI Pro' })
        recordUsageEvent(agyUsageEvent(usage, opts)!)
      }
      const rollup = new BlockUsageService() as unknown as {
        rollupUsageBucketsFromDb(now: number): void
      }
      rollup.rollupUsageBucketsFromDb(Date.now())
      const { providers } = await buildUsageDashboard({ range: 'today' })
      expect(providers).toMatchObject([
        { providerId: 'antigravity', label: 'Google (Antigravity)' }
      ])
      expect(providers[0].accounts).toMatchObject([
        {
          accountKey: 'antigravity:google:native',
          label: 'Google AI Pro',
          totals: { requestCount: 2, tokens: { output: 328 } }
        }
      ])
    } finally {
      closeDb()
    }
  })

  it('writes nothing for an answer without usage (cancellation)', () => {
    expect(agyUsageEvent(null, opts)).toBeNull()
    expect(agyUsageEvent(undefined, opts)).toBeNull()
  })
})
