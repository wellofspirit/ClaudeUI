import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { DISPATCH_TARGETS } from '../../services/dispatch-targets'
import { AGY_HOSTED_TOOL_NAMES, agyHostedBareName } from '../agy-hosted-names'
import { AgyHostedRecords, argsHash, AGY_STRIPPED_ARGS } from '../agy-hosted-records'
import {
  agySessionToolsGuidance,
  createAgyHostedToolsServer,
  type AgyHostedDeps
} from '../agy-hosted-tools'

const session = () =>
  ({
    profile: 'session',
    context: () => ({
      cwd: '/project',
      fromRoutingId: 'routing',
      getAutonomyMode: () => 'default',
      getMessages: () => [],
      emit: vi.fn()
    }),
    cwd: '/project',
    dispatch: vi.fn(async () => ({ text: 'launched', sessionId: 'target' })),
    media: vi.fn(async () => ({ ok: false as const, error: 'demo' })),
    sessionTools: vi.fn(async () => ({ text: 'ok' }))
  }) satisfies AgyHostedDeps
const target = () =>
  ({
    profile: 'target',
    active: vi.fn(() => true),
    handBack: vi.fn(() => ({ text: 'ok' })),
    message: vi.fn(async () => ({ text: 'ok' }))
  }) satisfies AgyHostedDeps
const clients: Client[] = []
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()))
})
async function setup(deps: AgyHostedDeps) {
  const records = new AgyHostedRecords()
  const frames = new Map<string, { name: string; rawInput: unknown; terminal: boolean }>()
  const server = createAgyHostedToolsServer(deps, {
    rootConversationId: () => 'root',
    records,
    acp: { get: (id) => frames.get(id), waitFor: async () => {} }
  })
  const [a, b] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'agy-test', version: '1' })
  clients.push(client)
  await server.connect(a)
  await client.connect(b)
  const meta = { 'antigravity.google/conversation_id': 'root', progressToken: 'random:2' }
  const record = (bare: string, args: Record<string, unknown>, approved = true) => {
    const id = 'call_3'
    records.note({
      id,
      conversationId: 'root',
      stepIdx: 2,
      bare,
      argsHash: argsHash(args),
      decision: approved ? 'auto_approve' : 'force_ask'
    })
    frames.set(id, {
      name: 'mcp_claudeui_' + bare,
      rawInput: { toolSummary: 'ignored', ...args },
      terminal: false
    })
  }
  return {
    client,
    meta,
    record,
    records,
    frames,
    call: (name: string, args: Record<string, unknown>, m?: Record<string, unknown>) =>
      client.callTool({ name, arguments: args, _meta: m })
  }
}

describe('agy hosted MCP tools', () => {
  it.each(['session', 'target'] as const)(
    'offers exactly the %s profile, with no stripped/ambiguous schema fields',
    async (profile) => {
      const deps = profile === 'session' ? session() : target()
      const { client } = await setup(deps)
      const { tools } = await client.listTools()
      expect(tools.map((t) => t.name).sort()).toEqual([...AGY_HOSTED_TOOL_NAMES[profile]].sort())
      for (const t of tools) {
        expect(agyHostedBareName('mcp_claudeui_' + t.name)).toBe(t.name)
        for (const k of [...AGY_STRIPPED_ARGS, 'toolSummary'])
          expect(t.inputSchema.properties).not.toHaveProperty(k)
      }
      expect(agyHostedBareName('mcp_claudeui_constructor')).toBeNull()
      expect(agyHostedBareName('mcp_other_hand_back')).toBeNull()
      expect(client.getInstructions()).toBeUndefined()
      if (profile === 'session')
        expect(agySessionToolsGuidance(deps)).toContain('`mcp_claudeui_session_start`')
      else expect(agySessionToolsGuidance(deps)).toBe('')
    }
  )
  it('derives dispatch eligibility and its engine schema from the real agy row and the session binding', async () => {
    const targets = DISPATCH_TARGETS.antigravity.filter((e) => e !== 'antigravity')
    const offered = async (deps: AgyHostedDeps) =>
      (await (await setup(deps)).client.listTools()).tools.find((t) => t.name === 'dispatch_agent')
    const tool = await offered(session())
    if (targets.length)
      expect(tool?.inputSchema.properties?.engine).toMatchObject({ enum: targets })
    else expect(tool).toBeUndefined()
    expect(await offered({ ...session(), dispatch: undefined })).toBeUndefined()
  })
  it('does not advertise session tools or guidance if disabled, or message for a silenced target', async () => {
    const deps = { ...session(), sessionTools: undefined }
    expect(agySessionToolsGuidance(deps)).toBe('')
    expect(
      (await (await setup(deps)).client.listTools()).tools.every(
        (t) => !t.name.startsWith('session_')
      )
    ).toBe(true)
    const { tools } = await (await setup({ ...target(), message: undefined })).client.listTools()
    expect(tools.map((t) => t.name)).toEqual(['hand_back'])
  })
  it('never executes without root metadata, exact arguments, an approved record AND a live ACP call; consumed once', async () => {
    const deps = target(),
      { call, record, records, frames, meta } = await setup(deps)
    const args = { report: 'summary' }
    const name = 'hand_back'
    expect(await call(name, args, meta)).toMatchObject({ isError: true })
    record(name, args, false)
    expect(await call(name, args, meta)).toMatchObject({ isError: true })
    records.approve('call_3')
    for (const m of [
      undefined,
      {},
      { ...meta, progressToken: undefined },
      { ...meta, progressToken: '2' },
      { ...meta, progressToken: 'abc:-2' },
      { ...meta, 'antigravity.google/conversation_id': 'child' },
      { ...meta, progressToken: 'abc:3' }
    ])
      expect(await call(name, args, m)).toMatchObject({ isError: true })
    expect(await call(name, { report: 'different' }, meta)).toMatchObject({ isError: true })
    expect(await call(name, { ...args, extra: 'not in schema' }, meta)).toMatchObject({
      isError: true
    })
    const frame = frames.get('call_3')!
    frames.clear()
    expect(await call(name, args, meta)).toMatchObject({ isError: true })
    frames.set('call_3', frame)
    expect(deps.handBack).not.toHaveBeenCalled()
    expect((await call(name, args, meta)).isError).toBeFalsy()
    expect(await call(name, args, meta)).toMatchObject({ isError: true })
    expect(deps.handBack).toHaveBeenCalledExactlyOnceWith('summary', 'call_3')
  })
  it('every registered tool refuses without approval, including rendering-only tools', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agy-hosted-refusal-'))
    try {
      const callers = { session: await setup({ ...session(), cwd }), target: await setup(target()) }
      const examples: Record<string, Record<string, unknown>> = {
        render_mermaid: { source: 'graph LR; A-->B' },
        create_mockup: { html: '<p>A</p>' },
        show_mockup: { directory: 'abcdef12' },
        generate_image: { prompt: 'image' },
        generate_video: { prompt: 'video' },
        dispatch_agent: { engine: 'pi', prompt: 'test', description: 'test' },
        session_list: {},
        session_read: { session: 'self' },
        session_get: { session: 'self' },
        session_usage: {},
        session_start: { mode: 'propose' },
        session_message: { session: 'origin', message: 'test' },
        session_stop: { session: 'origin' },
        session_hand_off: { title: 'test', handoff: 'test' },
        session_dismiss_proposal: { proposal_id: 'p-test' },
        hand_back: { report: 'test' }
      }
      for (const profile of ['session', 'target'] as const) {
        const { call, meta } = callers[profile]
        for (const name of AGY_HOSTED_TOOL_NAMES[profile])
          expect(await call(name, examples[name], meta), name).toMatchObject({
            isError: true,
            content: [{ text: expect.stringContaining('not approved') }]
          })
      }
      expect(await readdir(cwd)).toEqual([])
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })
  it('does not reopen a completed target run', async () => {
    const deps = target(),
      { call, record, meta } = await setup(deps)
    record('hand_back', { report: 'x' })
    deps.active.mockReturnValue(false)
    expect(await call('hand_back', { report: 'x' }, meta)).toMatchObject({ isError: true })
    expect(deps.handBack).not.toHaveBeenCalled()
  })
  it('forces foreground dispatch to background in the HANDLER with the verified call id', async () => {
    const deps = session(),
      { call, record, meta } = await setup(deps)
    const args = {
      engine: 'pi',
      description: 'Look at tests',
      prompt: 'review tests',
      run_in_background: false
    }
    record('dispatch_agent', args)
    expect(await call('dispatch_agent', args, meta)).toMatchObject({
      content: [{ text: 'launched' }]
    })
    expect(deps.dispatch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ engine: 'pi', runInBackground: true }),
      expect.objectContaining({
        fromEngine: 'antigravity',
        fromRoutingId: 'routing',
        toolUseId: 'call_3'
      })
    )
  })
  it('passes an asked-for effort through and refuses one that is not a level (ADR-116)', async () => {
    const deps = session(),
      { call, record, meta } = await setup(deps)
    const args = { engine: 'pi', description: 'Look', prompt: 'review', effort: 'High' }
    record('dispatch_agent', args)
    await call('dispatch_agent', args, meta)
    expect(deps.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ engine: 'pi', effort: 'high' }),
      expect.anything()
    )
    const bad = { ...args, effort: 'turbo' }
    const b = await setup(deps)
    b.record('dispatch_agent', bad)
    expect(await b.call('dispatch_agent', bad, b.meta)).toMatchObject({ isError: true })
    expect(deps.dispatch).toHaveBeenCalledTimes(1)
  })
  it('media never waits for generation, session calls are attributed to the host-bound root', async () => {
    const deps = session()
    const a = await setup(deps)
    a.record('generate_video', { prompt: 'clip' })
    await a.call('generate_video', { prompt: 'clip' }, a.meta)
    expect(deps.media).toHaveBeenCalledWith(
      expect.objectContaining({ foreground: false, toolUseId: 'call_3', routingId: 'routing' })
    )
    const b = await setup(deps)
    b.record('session_list', {})
    await b.call('session_list', {}, b.meta)
    expect(deps.sessionTools).toHaveBeenCalledWith(
      expect.objectContaining({ routingId: 'routing', toolUseId: 'call_3', engine: 'antigravity' }),
      'session_list',
      {}
    )
  })
})
