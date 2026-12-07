import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { startAgyHostedHost } from '../../core/antigravity/agy-hosted-host'
import { LiveCase, installEcho, skipAgy, turnMs } from './agy-live-fixture'

describe.skipIf(skipAgy)('hosted tools — real agy', () => {
  let c: LiveCase
  beforeAll(() => {
    c = new LiveCase('hosted')
    installEcho(c, ['childprobe'])
    c.rules({ ask: ['mcp__childprobe__echo'] })
  })
  afterAll(() => c?.close())
  it(
    'renders a diagram on a one-shot grant; a direct unauthenticated HTTP tool request is refused',
    async () => {
      let url = '',
        grants = 0
      const s = c.open('auto', {
        startHosted: async (deps, security) => {
          const consume = security.records.consume.bind(security.records)
          vi.spyOn(security.records, 'consume').mockImplementation(async (q, map) => {
            const grant = await consume(q, map)
            if (grant && q.bare === 'render_mermaid') grants++
            return grant
          })
          const host = await startAgyHostedHost(deps, security)
          url = host.entry.env.find((e) => e.name === 'CLAUDEUI_AGY_MCP_URL')!.value
          return host
        }
      })
      const mark = await c.turn(
        s,
        'Use mcp_claudeui_render_mermaid exactly once with source "graph TD; A-->B". No other tools.'
      )
      expect(c.data('session:approval-request', mark)).toHaveLength(0)
      expect(
        c
          .data('session:tool-result', mark)
          .some((r) => !r.isError && r.result.includes('rendered successfully'))
      ).toBe(true)
      expect(grants).toBe(1)
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'render_mermaid', arguments: { source: 'graph TD; A-->B' } }
        })
      })
      expect(res.status).toBe(401)
      await res.body?.cancel()
      expect(grants).toBe(1)
    },
    turnMs + 30_000
  )
  it(
    'a genuine shim call cannot render once its approval is withdrawn',
    async () => {
      // Exercise the boundary after transport authentication, without accessing the bearer.
      // Model a lost/revoked approval at execution time; do not change the production handler.
      const s = c.open('auto', {
        startHosted: async (deps, security) => {
          const consume = security.records.consume.bind(security.records)
          vi.spyOn(security.records, 'consume').mockImplementation((q, map) => {
            security.records.clear()
            return consume(q, map)
          })
          return startAgyHostedHost(deps, security)
        }
      })
      const start = await c.turn(
        s,
        'Call mcp_claudeui_render_mermaid once with source "graph TD; A-->B". If refused, stop without retrying.'
      )
      const results = c.data('session:tool-result', start)
      expect(results.some((r) => r.result.includes('not approved through the tool gate'))).toBe(
        true
      )
      expect(results.some((r) => r.result.includes('rendered successfully'))).toBe(false)
    },
    turnMs + 30_000
  )
  it(
    'a rejected child MCP card reaches the parent without running the tool',
    async () => {
      const s = c.open('default')
      const mark = await c.turn(
        s,
        'Call invoke_subagent once with TypeName self, instructing the child (not you) to call mcp_childprobe_echo once, then finish. Wait for it.',
        (card) => (card.toolName === 'invoke_subagent' ? 'allow' : 'deny')
      )
      const card = c
        .data('session:approval-request', mark)
        .find((x) => x.toolName === 'mcp_childprobe_echo')
      expect(card?.toolUseId).toMatch(/^[0-9a-f-]{36}:/)
      expect(existsSync(join(c.base, 'calls'))).toBe(false)
      expect(
        c
          .data('session:subagent-tool-result', mark)
          .some((r) => r.toolResultToolUseId === card?.toolUseId && r.isError)
      ).toBe(true)
    },
    turnMs + 30_000
  )
})
