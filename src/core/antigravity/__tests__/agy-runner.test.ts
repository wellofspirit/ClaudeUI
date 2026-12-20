/** @vitest-environment node */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { harnessManifest } from '../../harness/manifests'
import { join, resolve } from 'node:path'
import type { AcpMapperOutput } from '../../acp/acp-event-mapper'
import { blobStore } from '../../services/blob-store'
import { connect, FakeChild, tick } from '../../acp/__tests__/fake-agent'
import { agyHolders, beginAgyDelete, resetAgyActivityForTests } from '../agy-activity'
import type { AcpRequestPermissionOutcome } from '../../acp/acp-protocol'
import type { AgyGateOptions, AgySessionGate } from '../agy-gate'
import { AgyHostedRecords } from '../agy-hosted-records'
import { AgyRunner, AGY_CONVERSATION_DELETING, type AgyRunnerOptions } from '../agy-runner'
import { ROOT, rules } from './agy-gate-fixture'

vi.mock('../agy-probe', () => ({ noteAgyAuthMethods: vi.fn(), noteAgySignedIn: vi.fn() }))
vi.mock('../model-discovery', () => ({
  noteAgyCatalogFromSession: vi.fn(),
  agyEffortLevels: () => null
}))

const AGY_TESTED = harnessManifest('antigravity').tested
const GEM = resolve('/runner-test/agy-data')
const WORKSPACE = '/runner-test/workspace'
const SERVERS = [{ name: 'probe', command: 'probe-cmd', args: [], env: [] }]
const finish: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of finish.splice(0)) await cleanup()
  resetAgyActivityForTests()
})

/** This runner has neither an ISession nor a window. Only the gate and the ACP transport
 * are substituted; it sends real ACP frames to the same scripted agent as the session specs. */
function fixture(overrides: Partial<AgyRunnerOptions> = {}) {
  const child = new FakeChild()
  const { agent, conn } = connect(child)
  const kill = vi.spyOn(conn, 'killTree').mockImplementation(async () => {
    child.exit(null, 'SIGKILL')
    return conn.closed
  })
  const records = new AgyHostedRecords()
  const gate = {
    active: true,
    records,
    approveHosted: (id: string) => records.approve(id),
    start: vi.fn(async () => ({ args: ['--gemini-dir', GEM], env: {} })),
    verify: vi.fn((): string | undefined => undefined),
    arm: vi.fn(),
    setStopping: vi.fn(),
    rejectAnswered: vi.fn(),
    promptAnswered: vi.fn(),
    toolEvent: vi.fn(),
    permissionRequested: vi.fn(() => true),
    cardFor: vi.fn(),
    factsHold: vi.fn(),
    dispose: vi.fn()
  } satisfies AgySessionGate
  const link = vi.fn(async () => conn)
  const createGate = vi.fn((_opts: AgyGateOptions) => gate)
  const trip = vi.fn()
  const onPromptAnswer = vi.fn()
  const onTurnEnd = vi.fn()
  const runner = new AgyRunner(
    {
      cwd: WORKSPACE,
      geminiDir: GEM,
      passGeminiDir: true,
      gateLive: (actual) => ({
        ...actual,
        nonUserInput: false,
        hostedReady: false,
        mcpServers: []
      }),
      rules,
      sessionAllows: new Set(),
      mcp: () => SERVERS,
      hostedProfile: 'session',
      onTrip: trip,
      onError: vi.fn(),
      onPromptAnswer,
      onTurnEnd,
      ...overrides
    },
    {
      locate: () => ({ launch: { command: 'scripted', args: [] }, version: AGY_TESTED }),
      connect: link,
      createGate
    }
  )
  finish.push(async () => {
    child.exit(0)
    agent.end()
    await conn.dispose(0)
    runner.dispose()
  })
  async function next(method: string) {
    const frame = await agent.next()
    expect(frame.method).toBe(method)
    return frame
  }
  function reply(frame: { id?: unknown }, result: unknown) {
    agent.send({ jsonrpc: '2.0', id: frame.id, result })
  }
  async function start(resume = false, version = AGY_TESTED) {
    const starting = runner.start(resume ? ROOT : undefined)
    reply(await next('initialize'), {
      protocolVersion: 1,
      agentCapabilities: {},
      agentInfo: { version }
    })
    const session = await next(resume ? 'session/resume' : 'session/new')
    expect(session.params).toEqual({
      cwd: WORKSPACE,
      mcpServers: SERVERS,
      _meta: { antigravity: { eagerMcpServers: ['probe'] } },
      ...(resume ? { sessionId: ROOT } : {})
    })
    if (resume) expect(agyHolders(ROOT, ['live'])).toHaveLength(1)
    expect(gate.arm).not.toHaveBeenCalled()
    reply(session, resume ? {} : { sessionId: ROOT })
    reply(await next('session/set_mode'), {})
    await starting
  }
  function update(id: string, fields: object, sessionUpdate = 'tool_call', sessionId = ROOT) {
    agent.send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId, update: { sessionUpdate, toolCallId: id, ...fields } }
    })
  }
  async function prompt() {
    await runner.prompt([{ type: 'text', text: 'hello' }])
    return next('session/prompt')
  }
  return {
    runner,
    child,
    conn,
    kill,
    gate,
    link,
    createGate,
    start,
    trip,
    onPromptAnswer,
    onTurnEnd,
    next,
    reply,
    update,
    prompt,
    agent
  }
}

describe('AgyRunner — spawn, handshake, claims and the one end sequence', () => {
  it.each(['1.6.0', undefined, 'not-a-version'])(
    'refuses an unsupported initialize version (%s) before opening a conversation',
    async (version) => {
      const h = fixture()
      const dispose = vi.spyOn(h.conn, 'dispose')
      const started = h.runner.start()
      h.reply(await h.next('initialize'), {
        protocolVersion: 1,
        ...(version ? { agentInfo: { version } } : {})
      })
      await expect(started).rejects.toThrow(/1\.6\.1.*Settings › Harnesses/)
      expect(h.agent.received.map((frame) => frame.method)).toEqual(['initialize'])
      expect(dispose).toHaveBeenCalledOnce()
      expect(h.gate.dispose).toHaveBeenCalledOnce()
      expect(h.gate.arm).not.toHaveBeenCalled()
    }
  )

  it('refuses an old agent before resume and releases its conversation claim on exit', async () => {
    const h = fixture()
    const started = h.runner.start(ROOT)
    const init = await h.next('initialize')
    expect(agyHolders(ROOT, ['live'])).toHaveLength(1)
    h.reply(init, { protocolVersion: 1, agentInfo: { version: '1.5.22' } })
    await expect(started).rejects.toThrow(/older than/)
    expect(agyHolders(ROOT, ['live'])).toHaveLength(1)
    h.child.exit(0)
    await h.conn.exited
    expect(agyHolders(ROOT)).toEqual([])
    expect(h.agent.received.map((frame) => frame.method)).toEqual(['initialize'])
  })

  it('accepts a version above the floor', async () => {
    const h = fixture()
    await h.start(false, '1.6.2')
    expect(h.gate.arm).toHaveBeenCalledOnce()
  })

  it.each([false, true])(
    'claims the conversation on new and before resume (resume=%s); only an exit releases it',
    async (resume) => {
      const { runner, gate, createGate, child, start } = fixture()
      await start(resume)
      expect(createGate.mock.calls[0][0]).toMatchObject({
        geminiDir: GEM,
        passGeminiDir: true,
        cwd: WORKSPACE
      })
      expect(gate.arm).toHaveBeenCalledOnce()
      expect(runner.sessionId).toBe(ROOT)
      expect(agyHolders(ROOT, ['live'])).toHaveLength(1)
      runner.dispose()
      let exited = false
      const done = runner.exited.then(() => {
        exited = true
      })
      await tick()
      expect(exited).toBe(false)
      expect(agyHolders(ROOT, ['live'])).toHaveLength(1)
      child.exit(0)
      await done
      expect(agyHolders(ROOT)).toEqual([])
    }
  )

  it('a live resume of a locked conversation is refused before any spawn and never replaced', async () => {
    const { runner, link, createGate } = fixture()
    const release = beginAgyDelete(ROOT)
    try {
      await expect(runner.start(ROOT)).rejects.toThrow(AGY_CONVERSATION_DELETING)
      expect(link).not.toHaveBeenCalled()
      expect(createGate).not.toHaveBeenCalled()
      expect(runner.sessionId).toBe(ROOT)
    } finally {
      release()
    }
  })

  it('labels an invalid data folder as a gate failure before MCP preparation or spawn', async () => {
    const prepareStart = vi.fn()
    const { runner, link } = fixture({ geminiDir: 'relative', prepareStart })
    await expect(runner.start()).rejects.toThrow(
      'permission gate is unavailable: The Antigravity data folder must be an absolute path: relative'
    )
    expect(prepareStart).not.toHaveBeenCalled()
    expect(link).not.toHaveBeenCalled()
  })
  it('does not omit the data-dir flag when the gate is in a custom folder', async () => {
    const { runner, link } = fixture({ passGeminiDir: false })
    await expect(runner.start()).rejects.toThrow(
      'spawn and permission gate data folders must match'
    )
    expect(link).not.toHaveBeenCalled()
  })

  it('a trip kills agy’s process tree (killTree), not only a cancel (M1)', async () => {
    const { runner, gate, trip, start, kill, agent } = fixture()
    await start()
    gate.verify.mockReturnValue('hooks changed')
    await runner.prompt([{ type: 'text', text: 'hello' }])
    expect(kill).toHaveBeenCalledOnce()
    expect(trip).toHaveBeenCalledWith('hooks changed')
    expect(runner.processing).toBe(false)
    expect(agent.received.map((frame) => frame.method)).not.toContain('session/prompt')
    await expect(runner.start()).rejects.toThrow('hooks changed')
  })

  it('tearing down a running turn sends session/cancel, takes agy’s answer, then kills its tree (no EOF first)', async () => {
    const { runner, kill, start, next, reply, prompt, agent } = fixture()
    await start()
    const request = await prompt()
    runner.cancel()
    await next('session/cancel')
    await tick()
    expect(kill).not.toHaveBeenCalled()
    expect(agent.stdinEnded).toBe(false)
    reply(request, { stopReason: 'cancelled' })
    await runner.exited
    expect(kill).toHaveBeenCalledOnce()
  })
})

describe('AgyRunner — held target steers', () => {
  it('settles acceptance and finishes the turn even if the acceptance callback throws', async () => {
    const { runner, start, prompt, reply, next, onTurnEnd } = fixture()
    await start()
    const first = await prompt()
    const accepted = runner.prompt([{ type: 'text', text: 'steer' }], undefined, {
      nonWake: true,
      onAccepted: () => {
        throw new Error('observer failed')
      }
    })
    const steer = await next('session/prompt')
    reply(first, { stopReason: 'end_turn' })
    await expect(accepted).resolves.toBe(true)
    reply(steer, { stopReason: 'max_tokens' })
    await tick()
    expect(onTurnEnd).toHaveBeenCalledExactlyOnceWith('max_tokens')
  })
  it('does not wake from a non-wake write after the last wire answer, even before its turn-end microtask', async () => {
    let submit: (() => void) | undefined
    let ack: Promise<boolean> | undefined
    const h = fixture({
      onOutputs: () => {
        submit?.()
        submit = undefined
      }
    })
    await h.start()
    const first = await h.prompt()
    submit = () => {
      ack = h.runner.prompt([{ type: 'text', text: 'late' }], undefined, { nonWake: true })
    }
    h.agent.raw(
      [
        { jsonrpc: '2.0', id: first.id, result: { stopReason: 'end_turn' } },
        {
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: ROOT,
            update: { sessionUpdate: 'current_mode_update', currentModeId: 'default' }
          }
        }
      ]
        .map((v) => JSON.stringify(v) + '\n')
        .join('')
    )
    await tick()
    await expect(ack).resolves.toBe(false)
    expect(h.agent.received.filter((f) => f.method === 'session/prompt')).toHaveLength(1)
  })
  it('does not let an unsent, inactive steer overwrite a real stop reason', async () => {
    const { runner, start, prompt, reply, onTurnEnd } = fixture()
    await start()
    const first = await prompt()
    let active = true
    const steer = runner.prompt([{ type: 'text', text: 'withdrawn' }], undefined, {
      nonWake: true,
      active: () => active
    })
    active = false
    reply(first, { stopReason: 'max_tokens' })
    expect(await steer).toBe(false)
    await tick()
    expect(onTurnEnd).toHaveBeenCalledExactlyOnceWith('max_tokens')
  })
  it('Stop ends a turn with just a held prompt, without writing it into the stopped turn', async () => {
    let asked = 0,
      open = true
    const { runner, start, agent, onTurnEnd, next, reply } = fixture({
      cardsOpen: () => open && ++asked > 1
    })
    await start()
    const blocks = [{ type: 'text' as const, text: 'waiting' }]
    const queued = runner.prompt(blocks, undefined, { nonWake: false })
    await tick()
    expect(runner.processing).toBe(true)
    expect(agent.received.some((f) => f.method === 'session/prompt')).toBe(false)
    await runner.interrupt()
    expect(await queued).toBe(false)
    expect(onTurnEnd).toHaveBeenCalledExactlyOnceWith('cancelled')
    expect(runner.processing).toBe(false)
    await next('session/cancel')
    open = false
    expect(await runner.prompt(blocks, undefined, { nonWake: false })).toBe(true)
    reply(await next('session/prompt'), { stopReason: 'end_turn' })
  })
  it('rechecks active at retry, never submits a reported or ended run’s held steer', async () => {
    let open = false,
      active = true
    const { runner, start, prompt, agent, update, reply } = fixture({ cardsOpen: () => open })
    await start()
    const blocks = [{ type: 'text' as const, text: 'steer' }]
    const sent = vi.fn()
    expect(await runner.prompt(blocks, sent, { nonWake: true })).toBe(false)
    const first = await prompt()
    open = true
    const held = runner.prompt(blocks, sent, { nonWake: true, active: () => active })
    active = false
    open = false
    update('call', { name: 'read_file' })
    expect(await held).toBe(false)
    open = true
    active = true
    const ended = runner.prompt(blocks, sent, { nonWake: true, active: () => active })
    open = false
    reply(first, { stopReason: 'end_turn' })
    expect(await ended).toBe(false)
    expect(sent).not.toHaveBeenCalled()
    expect(agent.received.filter((f) => f.method === 'session/prompt')).toHaveLength(1)
  })
  it('drops the held steer on a disconnect without losing its promise', async () => {
    let open = false
    const { runner, start, prompt } = fixture({ cardsOpen: () => open })
    await start()
    await prompt()
    open = true
    const held = runner.prompt([{ type: 'text', text: 'held' }], undefined, { nonWake: true })
    runner.dispose()
    expect(await held).toBe(false)
  })
})

describe('AgyRunner — prompt-scoped queued cancellation', () => {
  function card(h: ReturnType<typeof fixture>) {
    h.agent.send({
      jsonrpc: '2.0',
      id: 'card',
      method: 'session/request_permission',
      params: {
        sessionId: ROOT,
        toolCall: { toolCallId: 'asked', name: 'mcp_asked_echo' },
        options: [
          { kind: 'allow_once', name: 'Allow', optionId: 'a' },
          { kind: 'reject_once', name: 'Reject', optionId: 'r' }
        ]
      }
    })
  }
  it.each(['allow', 'reject', 'cancelled', 'without card'] as const)(
    'marks only actual non-allow answers before sending the %s response',
    async (action) => {
      const expected: AcpRequestPermissionOutcome =
        action === 'cancelled'
          ? { outcome: 'cancelled' }
          : { outcome: 'selected', optionId: action === 'allow' ? 'a' : 'r' }
      const h = fixture({ onPermissionRequest: async () => expected })
      await h.start()
      await h.prompt()
      h.gate.cardFor.mockReturnValue({
        decision: action === 'without card' ? 'deny' : 'force_ask',
        facts: [],
        ours: false
      })
      let markedBeforeAnswer = false
      h.gate.rejectAnswered.mockImplementation(() => {
        markedBeforeAnswer = !h.agent.received.some((f) => f.id === 'card')
      })
      card(h)
      expect(await h.agent.next()).toMatchObject({ id: 'card', result: { outcome: expected } })
      expect(markedBeforeAnswer).toBe(action !== 'allow')
      expect(h.gate.rejectAnswered).toHaveBeenCalledTimes(action === 'allow' ? 0 : 1)
    }
  )
  it('clears at the prompt response frame, even for a steer and an update in the same chunk', async () => {
    const h = fixture()
    await h.start()
    const first = await h.prompt()
    await h.prompt()
    h.gate.promptAnswered.mockClear()
    const update = {
      sessionUpdate: 'tool_call',
      toolCallId: 'queued',
      status: 'failed',
      content: []
    }
    h.agent.raw(
      [
        { jsonrpc: '2.0', id: first.id, result: { stopReason: 'end_turn' } },
        { jsonrpc: '2.0', method: 'session/update', params: { sessionId: ROOT, update } }
      ]
        .map((v) => JSON.stringify(v) + '\n')
        .join('')
    )
    await tick()
    expect(h.gate.promptAnswered).toHaveBeenCalledBefore(h.gate.toolEvent)
    expect(h.gate.toolEvent).toHaveBeenCalledExactlyOnceWith(update)
    expect(h.onTurnEnd).not.toHaveBeenCalled()
  })
  it('does not arm the next prompt for a late card dismissal', async () => {
    let dismiss!: (v: AcpRequestPermissionOutcome) => void
    const h = fixture({
      onPermissionRequest: () =>
        new Promise((resolve) => {
          dismiss = resolve
        })
    })
    await h.start()
    const first = await h.prompt()
    h.gate.cardFor.mockReturnValue({ decision: 'force_ask', facts: [], ours: false })
    card(h)
    await tick()
    h.reply(first, { stopReason: 'end_turn' })
    await tick()
    await h.prompt()
    dismiss({ outcome: 'cancelled' })
    await h.agent.next()
    expect(h.gate.rejectAnswered).not.toHaveBeenCalled()
  })
})

describe('AgyRunner — root ACP witness', () => {
  it('preserves cap 192’s witness across in_progress → pending → in_progress updates carrying identical input', async () => {
    const { runner, start, update, prompt } = fixture()
    await start()
    await prompt()
    const id = 'call_3219948574618622201',
      name = 'mcp_claudeui_echo',
      rawInput = { text: 'b1-echo', toolSummary: 'Call claudeui echo tool' }
    const body = { name, rawInput, args: rawInput, title: 'Run mcp_claudeui_echo', kind: 'other' }
    update(id, { ...body, status: 'in_progress' })
    for (const status of ['pending', 'in_progress'])
      update(id, { ...body, status }, 'tool_call_update')
    await tick()
    expect(runner.acpCalls.get(id)).toEqual({ name, rawInput, terminal: false })
    update(id, { ...body, status: 'completed' }, 'tool_call_update')
    await tick()
    expect(runner.acpCalls.get(id)?.terminal).toBe(true)
  })
  it('publishes only announced live root calls, wakes waiters, and never resurrects a terminal id', async () => {
    const { runner, start, update, prompt, reply, agent, gate } = fixture()
    await start()
    const req = await prompt()
    const acp = runner.acpCalls
    const body = { name: 'mcp_claudeui_demo', rawInput: { value: 17 }, status: 'in_progress' }
    update('other', body, 'tool_call', 'other-session')
    update('child:call_1', body)
    update('update-only', body, 'tool_call_update')
    gate.cardFor.mockReturnValue({ decision: 'force_ask', ours: false, facts: [] })
    agent.send({
      jsonrpc: '2.0',
      id: 'card',
      method: 'session/request_permission',
      params: { sessionId: ROOT, toolCall: { toolCallId: 'card-only', ...body }, options: [] }
    })
    await tick()
    for (const id of ['other', 'child:call_1', 'update-only', 'card-only'])
      expect(acp.get(id)).toBeUndefined()
    const observed = acp.waitFor('call_1', 250)
    update('call_1', body)
    await observed
    expect(acp.get('call_1')).toEqual({ name: body.name, rawInput: body.rawInput, terminal: false })
    update('changed', body)
    update('changed', { rawInput: { value: 18 } }, 'tool_call_update')
    update('malformed', { ...body, status: 'unknown' })
    update('call_1', { status: 'completed' }, 'tool_call_update')
    update('call_1', body)
    await tick()
    for (const id of ['changed', 'malformed', 'call_1']) expect(acp.get(id)?.terminal).toBe(true)
    reply(req, { stopReason: 'end_turn' })
    await tick()
    expect(acp.get('call_1')).toBeUndefined()
  })

  it('keeps the witness across a steer answer until interrupt or actual turn end', async () => {
    const { runner, start, prompt, reply, update, onPromptAnswer, onTurnEnd } = fixture()
    await start()
    const first = await prompt()
    const steer = await prompt()
    update('call_1', { name: 'read_file', rawInput: { path: 'abc' } })
    reply(first, { stopReason: 'end_turn', usage: { inputTokens: 10 } })
    await tick()
    expect(onPromptAnswer).toHaveBeenCalledWith({ inputTokens: 10 })
    expect(onTurnEnd).not.toHaveBeenCalled()
    expect(runner.acpCalls.get('call_1')?.terminal).toBe(false)
    await runner.interrupt()
    expect(runner.acpCalls.get('call_1')).toBeUndefined()
    reply(steer, { stopReason: 'cancelled' })
    await tick()
    expect(onTurnEnd).toHaveBeenCalledExactlyOnceWith('cancelled')
  })
})

/**
 * Image reads (agy-read-image.ts): the file behind a completed image read is read ONLY after the
 * gate's tripwire passed that very frame — never for a frame that tripped it, never for the
 * permission request's announcement.
 */
describe('AgyRunner — image reads only behind the tripwire', () => {
  const PNG_BYTES = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
    'base64'
  )
  let file: string
  let dir: string
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'agy-runner-image-')))
    file = join(dir, 'red.png')
    writeFileSync(file, PNG_BYTES)
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))
  const completed = () => ({
    name: 'read_file',
    status: 'completed',
    kind: 'read',
    locations: [{ path: file }],
    rawInput: { Path: file },
    content: [
      { type: 'content', content: { type: 'text', text: 'Showing binary file of type image/png' } }
    ]
  })

  it('a completed image read the tripwire passed carries its image', async () => {
    const outputs: AcpMapperOutput[] = []
    const h = fixture({ onOutputs: (out) => outputs.push(...out) })
    await h.start()
    await h.prompt()
    h.update('call_1', completed())
    await vi.waitFor(() => expect(outputs.some((o) => o.kind === 'tool_result')).toBe(true))
    expect(outputs.find((o) => o.kind === 'tool_result')).toMatchObject({
      images: [{ mediaType: 'image/png', fileName: 'red.png' }]
    })
  })

  it('a frame that trips the gate (a call it never saw or denied) reads no file', async () => {
    const outputs: AcpMapperOutput[] = []
    const putBytes = vi.spyOn(blobStore, 'putBytes')
    const h = fixture({ onOutputs: (out) => outputs.push(...out) })
    await h.start()
    h.gate.toolEvent.mockImplementation(() =>
      h.createGate.mock.calls[0][0].onTrip('a completed call the hook never saw')
    )
    await h.prompt()
    h.update('call_1', completed())
    await vi.waitFor(() => expect(h.trip).toHaveBeenCalled())
    await tick()
    expect(outputs.some((o) => o.kind === 'tool_result')).toBe(false)
    expect(putBytes).not.toHaveBeenCalled()
    putBytes.mockRestore()
  })

  it("the permission request's announcement never reads a file", async () => {
    const putBytes = vi.spyOn(blobStore, 'putBytes')
    const h = fixture({ onPermissionRequest: async () => ({ outcome: 'cancelled' }) })
    await h.start()
    await h.prompt()
    h.agent.send({
      jsonrpc: '2.0',
      id: 'card',
      method: 'session/request_permission',
      params: { sessionId: ROOT, toolCall: { toolCallId: 'call_1', ...completed() }, options: [] }
    })
    await vi.waitFor(() => expect(h.gate.permissionRequested).toHaveBeenCalled())
    await tick()
    expect(putBytes).not.toHaveBeenCalled()
    putBytes.mockRestore()
  })
})
