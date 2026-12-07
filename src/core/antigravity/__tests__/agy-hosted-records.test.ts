/** @vitest-environment node */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import {
  AgyHostedRecords,
  argsHash,
  AGY_STRIPPED_ARGS,
  type AgyAcpCallView
} from '../agy-hosted-records'
import { createAgyHostedToolsServer, type AgyHostedDeps } from '../agy-hosted-tools'

// Transcribed from capture 192 (the raw capture is gitignored): one echo call seen on all three
// transports. Only top-level toolSummary differs.
const hookArgs = { text: 'b1-echo', toolSummary: 'Call claudeui echo tool' }
const rawInput = { text: 'b1-echo', toolSummary: 'Call claudeui echo tool' }
const serverArgs = { text: 'b1-echo' }
const q = {
  conversationId: 'b4387cd8-c44c-4050-b7a3-668cab8d2460',
  stepIdx: 2,
  bare: 'echo',
  argsHash: argsHash(serverArgs)
}
const rec = {
  ...q,
  id: 'call_3219948574618622201',
  argsHash: argsHash(hookArgs),
  decision: 'auto_approve' as const
}
const frame = { name: 'mcp_claudeui_echo', rawInput, terminal: false }
const view: AgyAcpCallView = {
  get: (id) => (id === rec.id ? frame : undefined),
  waitFor: async () => {}
}

describe('the hosted execution record', () => {
  afterEach(() => vi.useRealTimers())
  it('hashes the real hook/ACP/server argument objects identically; array order and nested fields matter', () => {
    expect(argsHash(hookArgs)).toBe(argsHash(rawInput))
    expect(argsHash(rawInput)).toBe(argsHash(serverArgs))
    for (const key of AGY_STRIPPED_ARGS)
      expect(argsHash({ ...rawInput, [key]: 'stripped' })).toBe(q.argsHash)
    expect(argsHash({ b: 1, a: [{ z: 1, n: 2 }] })).toBe(argsHash({ a: [{ n: 2, z: 1 }], b: 1 }))
    expect(argsHash({ a: [1, 2] })).not.toBe(argsHash({ a: [2, 1] }))
    expect(argsHash({ a: { Content: 1 } })).not.toBe(argsHash({ a: {} }))
  })
  it('never overwrites a record or approves by step number, requires card allow on allow and force_ask', async () => {
    for (const decision of ['allow', 'force_ask', 'deny'] as const) {
      const records = new AgyHostedRecords()
      expect(records.note({ ...rec, decision })).toBe('ok')
      expect(records.note(rec)).toBe('duplicate')
      expect(records.approve(String(q.stepIdx))).toBe(false)
      expect(await records.consume(q, view)).toBeNull()
      expect(records.approve(rec.id)).toBe(decision !== 'deny')
      expect(await records.consume(q, view)).toEqual(
        decision === 'deny' ? null : { toolCallId: rec.id }
      )
      expect(await records.consume(q, view)).toBeNull()
    }
  })
  it('refuses ambiguous records and any mismatch at consumption (including terminal ACP)', async () => {
    const records = new AgyHostedRecords()
    records.note(rec)
    for (const query of [
      { ...q, bare: 'other' },
      { ...q, stepIdx: 7 },
      { ...q, conversationId: 'other' },
      { ...q, argsHash: argsHash({}) }
    ])
      expect(await records.consume(query, view)).toBeNull()
    for (const mismatch of [
      { ...frame, terminal: true },
      { ...frame, name: 'other' },
      { ...frame, rawInput: {} },
      { ...frame, rawInput: null }
    ])
      expect(await records.consume(q, { ...view, get: () => mismatch })).toBeNull()
    records.note({ ...rec, id: 'another' })
    expect(await records.consume(q, view)).toBeNull()
    records.revoke('another')
    expect(await records.consume(q, view)).toEqual({ toolCallId: rec.id })
    expect(records.note(rec)).toBe('duplicate') // consumption does not permit replacement before terminal
  })
  it.each(['late', 'racing consumers', 'revoked', 'cleared', 'timed out'])(
    'waits only for the missing live ACP frame: %s',
    async (situation) => {
      vi.useFakeTimers()
      const records = new AgyHostedRecords()
      records.note(rec)
      let visible = false
      const pending = Promise.withResolvers<void>()
      const waitFor = vi.fn(() => pending.promise)
      const acp = { get: () => (visible ? frame : undefined), waitFor }
      const result = records.consume(q, acp)
      const other = situation === 'racing consumers' ? records.consume(q, acp) : undefined
      expect(waitFor).toHaveBeenCalledWith(rec.id, 250)
      if (situation === 'cleared') records.clear()
      if (situation === 'revoked') records.revoke(rec.id)
      if (situation === 'timed out') await vi.advanceTimersByTimeAsync(250)
      else {
        visible = true
        pending.resolve()
      }
      expect(await result).toEqual(
        situation === 'late' || situation === 'racing consumers' ? { toolCallId: rec.id } : null
      )
      if (other) expect(await other).toBeNull()
    }
  )
  it('no registered hosted input uses a key excluded from the approval hash', async () => {
    const unused = vi.fn(() => {
      throw new Error('only list schemas')
    })
    const profiles: AgyHostedDeps[] = [
      { profile: 'target', active: unused, handBack: unused, message: unused },
      {
        profile: 'session',
        context: unused,
        cwd: '/workspace',
        sessionTools: unused,
        dispatch: unused,
        media: unused
      }
    ]
    for (const deps of profiles) {
      const server = createAgyHostedToolsServer(deps, {
          records: new AgyHostedRecords(),
          rootConversationId: () => q.conversationId,
          acp: view
        }),
        client = new Client({ name: 'schema-test', version: '1' })
      const [c, s] = InMemoryTransport.createLinkedPair()
      try {
        await server.connect(s)
        await client.connect(c)
        const { tools } = await client.listTools()
        expect(tools.length).toBeGreaterThan(1)
        for (const tool of tools)
          for (const key of ['toolSummary', ...AGY_STRIPPED_ARGS])
            expect(tool.inputSchema.properties, tool.name).not.toHaveProperty(key)
      } finally {
        await client.close()
        await server.close()
      }
    }
  })
})
