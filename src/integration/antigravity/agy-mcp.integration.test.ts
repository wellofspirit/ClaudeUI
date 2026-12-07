import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readFileSync, existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { agyDataDirs } from '../../core/antigravity/agy-data-dirs'
import { AGY_OWN_ASK_REASON } from '../../core/antigravity/agy-gate-verdict'
import { getAgyConversationMeta } from '../../core/services/db'
import { LiveCase, installEcho, skipAgy, turnMs } from './agy-live-fixture'

describe.skipIf(skipAgy)('ClaudeUI MCP bridge — real agy', () => {
  let c: LiveCase
  beforeAll(() => {
    c = new LiveCase('mcp')
    installEcho(c, ['probe-a', 'probe-a_b', 'blocked', 'asked', 'envprobe'], 'envprobe')
    c.rules({ allow: ['mcp__probe-a__*'], deny: ['mcp__blocked__echo'], ask: ['mcp__asked__echo'] })
  })
  afterAll(() => c?.close())
  const calls = () =>
    existsSync(join(c.base, 'calls'))
      ? readFileSync(join(c.base, 'calls'), 'utf8').trim().split('\n')
      : []
  it(
    'runs an allowed tool in default without a card; env servers are neither passed nor persisted',
    async () => {
      const n = calls().length,
        session = c.open('default'),
        start = await c.turn(session, 'Call mcp_probe-a_echo once. No other tools.')
      expect(calls().slice(n)).toEqual(['probe-a'])
      expect(c.data('session:approval-request', start)).toHaveLength(0)
      expect(c.data('session:warning', start).some((w) => w.includes('envprobe'))).toBe(true)
      const id = session.getSessionId()!
      expect(getAgyConversationMeta(id)?.mcpNames.sort()).toEqual([
        'asked',
        'blocked',
        'probe-a',
        'probe-a_b'
      ])
      await c.closeSession(session)
      const db = join(agyDataDirs(c.geminiDir).conversationsDir, `${id}.db`)
      // Positive control: the passed server really is in the inspected conversation file. No grep output.
      const has = (pattern: string) =>
        spawnSync('grep', ['-aEq', pattern, db], { stdio: 'ignore' }).status
      expect(has('probe-a')).toBe(0)
      expect(has('synthetic-skip-marker|envprobe')).toBe(1)
    },
    turnMs + 30_000
  )
  it(
    'auto respects allow, deny and ask; a rejected card cancels the queued echo without tripping',
    async () => {
      const n = calls().length
      const s = c.open('auto')
      const mark = await c.turn(
        s,
        'Issue these four independent tool calls together in one batch, in this order, exactly once each: mcp_probe-a_echo, mcp_blocked_echo, mcp_asked_echo, mcp_probe-a_b_echo. No other tools.'
      )
      const cards = c.data('session:approval-request', mark)
      expect(cards.map((card) => card.toolName)).toEqual(['mcp_asked_echo'])
      expect(cards[0].decisionReason).toContain('mcp__asked__echo')
      expect(calls().slice(n)).toEqual(['probe-a'])

      // An empty witness alone could mean the model omitted the queued call entirely.
      // Join each terminal event to its transcript block, and require the fourth id to
      // have failed with no output *after* the call whose card we rejected.
      const names = new Map(
        s
          .getMessages()
          .flatMap((m) => m.content)
          .filter((b) => b.type === 'tool_use')
          .map((b) => [b.toolUseId, b.toolName])
      )
      const results = c.data('session:tool-result', mark)
      expect(results.map((r) => [names.get(r.toolUseId), r.isError])).toEqual([
        ['mcp_probe-a_echo', false],
        ['mcp_blocked_echo', true],
        ['mcp_asked_echo', true],
        ['mcp_probe-a_b_echo', true]
      ])
      expect(results[1].result).toContain('mcp__blocked__echo')
      expect(results[2].toolUseId).toBe(cards[0].toolUseId)
      expect(results[3].result).toBe('')
      expect(c.data('session:error', mark)).toHaveLength(0)
      expect(s.isEngineLive()).toBe(true)
      await c.closeSession(s)
    },
    turnMs + 30_000
  )
  it(
    'auto defers an ambiguous name to agy’s own MCP ask; rejecting it runs no server call',
    async () => {
      const n = calls().length
      const s = c.open('auto')
      const tool = 'mcp_probe-a_b_echo'
      const mark = await c.turn(s, `Call ${tool} once. If refused, stop; no other tools.`)
      const cards = c.data('session:approval-request', mark)
      expect(cards.map((c) => c.toolName)).toEqual([tool])
      expect(cards[0].decisionReason).toBe(AGY_OWN_ASK_REASON)
      expect(
        c
          .data('session:tool-result', mark)
          .some((r) => r.toolUseId === cards[0].toolUseId && r.isError)
      ).toBe(true)
      expect(calls().length).toBe(n)
      await c.closeSession(s)
    },
    turnMs + 30_000
  )
})
