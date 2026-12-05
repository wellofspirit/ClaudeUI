import { afterAll, describe, expect, it, vi } from 'vitest'
import { getAgyConversationMeta, getUsageEventsSince } from '../../core/services/db'
import { LiveCase, model, skipAgy, turnMs } from './agy-live-fixture'

describe.skipIf(skipAgy)('usage — real agy', () => {
  let c: LiveCase
  afterAll(() => c?.close())
  it(
    'records the native account and restores persisted totals in a fresh session object without another prompt',
    async () => {
      c = new LiveCase('usage')
      const s = c.open()
      await c.turn(s, 'Reply OK. No tools.')
      const id = s.getSessionId()!
      const rows = () => getUsageEventsSince(0, 'antigravity').filter((r) => r.sessionId === id)
      expect(rows()).toHaveLength(1)
      const row = rows()[0]
      expect(row).toMatchObject({
        accountKey: 'antigravity:google:native',
        modelId: model.split('/')[1],
        origin: 'session',
        source: 'live'
      })
      expect(row.outputTokens).toBeGreaterThan(0)
      const totals = s.tokenTotals
      expect(totals).toMatchObject({
        input: row.inputTokens,
        output: row.outputTokens,
        cacheRead: row.cacheReadTokens,
        cacheWrite: row.cacheWriteTokens
      })
      expect(getAgyConversationMeta(id)?.totals).toEqual(totals)
      await c.closeSession(s)
      const resumed = c.open('default', {}, id)
      await resumed.run(null)
      await vi.waitFor(() => expect(resumed.isEngineLive()).toBe(true), { timeout: 60_000 })
      expect(resumed.getSessionId()).toBe(id)
      expect(resumed.tokenTotals).toEqual(totals)
      expect(rows()).toHaveLength(1)
    },
    turnMs + 90_000
  )
})
