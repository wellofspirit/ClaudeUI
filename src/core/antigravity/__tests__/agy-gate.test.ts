/**
 * @vitest-environment node
 *
 * The tripwire's rules (H1–H4) on agy's ACP status sequences (captures 50–63), and `AgyGate` on a
 * real temp tree: what `start()` writes and hands agy, the records and decisions a hook request
 * leaves, the live state it reads, H5's watch, cards and R15. Never the user's `~/.gemini`.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'

vi.mock('../../services/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), isEnabled: () => false }
}))

/**
 * The real `hooks.json` watch, plus a handle on its callback: a test that changes the file fires
 * it itself, so it never races the watch's arming (FSEvents latency, the poll's first stat), which
 * made H5 flaky under parallel runs. The watch itself is covered in `agy-hook.test.ts`.
 */
const watched = vi.hoisted(() => [] as Array<() => void>)
const beforeWatch = vi.hoisted(() => vi.fn())
/** The files each watch was asked to watch (S6.0 re-check N-6). */
const watchedFiles = vi.hoisted(() => [] as Array<readonly string[]>)
vi.mock('../agy-hooks-file', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../agy-hooks-file')>()
  return {
    ...actual,
    watchAgyHooks: (files: readonly string[], onChange: () => void, pollMs?: number) => {
      beforeWatch()
      watched.push(onChange)
      watchedFiles.push([...files])
      return actual.watchAgyHooks(files, onChange, pollMs)
    }
  }
})

import { acpToolCallId, AgyTripwire } from '../agy-tripwire'
import {
  AgyGate,
  AgyGateError,
  resolveAgyGeminiDir,
  type AgyGateLive,
  type AgyGateOptions
} from '../agy-gate'
import {
  AGY_HOOK_COMMAND_WIN32,
  AGY_HOOK_ENV,
  AGY_HOOK_KEY,
  agyHooksEntry
} from '../agy-hook-source'
import { agyMcpConfigPath } from '../agy-mcp-config'
import { argsHash } from '../agy-hosted-records'
import { AGY_REC_COMMAND, AGY_REC_KEY, agyRecordEntry } from '../agy-record-source'
import { agyHooksPath } from '../agy-hooks-file'
import { rules } from './agy-gate-fixture'

const ROOT = '7327d228-e502-4eec-ad3e-69a1f67ff855'
const CHILD = '0502f52a-d531-47e1-ad04-889f07a2e83d'

describe('the tripwire', () => {
  afterEach(() => vi.useRealTimers())

  function wire(cardsOpen = () => false, verify = (): string | undefined => undefined) {
    const onTrip = vi.fn()
    const t = new AgyTripwire({ onTrip, cardsOpen, verify, graceMs: 5000, extendedGraceMs: 35000 })
    t.arm()
    return { t, onTrip }
  }

  it('lets agy’s gated sequence through (capture 53: in_progress, hook, pending, request, run)', () => {
    const { t, onTrip } = wire()
    t.toolEvent({ toolCallId: 'call_1', status: 'in_progress' })
    t.received('call_1')
    t.decided('call_1', 'force_ask')
    t.toolEvent({ toolCallId: 'call_1', status: 'pending' })
    expect(t.permissionRequested('call_1')).toBe(true)
    t.toolEvent({ toolCallId: 'call_1', status: 'in_progress' })
    t.toolEvent({ toolCallId: 'call_1', status: 'completed' })
    // An unasked read the gate auto-approved.
    t.toolEvent({ toolCallId: 'call_2', status: 'in_progress' })
    t.received('call_2')
    t.decided('call_2', 'auto_approve')
    t.toolEvent({ toolCallId: 'call_2', status: 'completed' })
    expect(onTrip).not.toHaveBeenCalled()
  })

  it.each([
    ['pending', 'waiting for approval'],
    ['completed', 'never saw'],
    ['failed', 'never saw']
  ])('trips at once on %s for a call the gate never saw (H1)', (status, words) => {
    const { t, onTrip } = wire()
    t.toolEvent({ toolCallId: 'call_9', status })
    expect(onTrip).toHaveBeenCalledWith(expect.stringContaining(words))
  })

  const queued = {
    sessionUpdate: 'tool_call',
    toolCallId: 'call_9408752502792076736',
    status: 'failed'
  }
  it('trip-r1/r4: the rejected card fails, then an unstarted queued sibling fails without a hook', () => {
    const { t, onTrip } = wire()
    const id = 'call_9408752502792075215'
    t.toolEvent({ toolCallId: id, status: 'in_progress' })
    t.received(id)
    t.decided(id, 'force_ask')
    t.toolEvent({ toolCallId: id, status: 'pending' })
    expect(t.permissionRequested(id)).toBe(true)
    t.rejectAnswered()
    t.toolEvent({ toolCallId: id, status: 'in_progress' })
    t.toolEvent({ toolCallId: id, status: 'failed', rawOutput: 'user denied permission' })
    t.toolEvent(queued)
    expect(onTrip).not.toHaveBeenCalled()
    expect(t.seen(queued.toolCallId)).toBe(false)
    // The queued cancellation is not a receipt or permission to complete later.
    t.toolEvent({ ...queued, status: 'completed' })
    expect(onTrip).toHaveBeenCalledWith(expect.stringContaining('never saw'))
  })
  it.each([false, true])(
    'an unstarted failed frame needs a rejection in THIS prompt (earlier reject=%s)',
    (earlier) => {
      const { t, onTrip } = wire()
      if (earlier) {
        t.rejectAnswered()
        t.promptAnswered()
      }
      t.toolEvent(queued)
      expect(onTrip).toHaveBeenCalledWith(expect.stringContaining('never saw'))
    }
  )
  it.each([
    { content: [] },
    { rawOutput: '' },
    { rawOutput: null },
    { status: 'completed' },
    { sessionUpdate: 'tool_call_update' }
  ])('the queued-call exception does not cover %j', (fields) => {
    const { t, onTrip } = wire()
    t.rejectAnswered()
    t.toolEvent({ ...queued, ...fields })
    expect(onTrip).toHaveBeenCalledWith(expect.stringContaining('never saw'))
  })
  it.each(['in_progress', 'permission request', 'statusless update'])(
    'never excuses a failed frame after %s for the same id',
    (prior) => {
      const { t, onTrip } = wire()
      if (prior === 'permission request')
        expect(t.permissionRequested(queued.toolCallId)).toBe(false)
      else
        t.toolEvent({
          toolCallId: queued.toolCallId,
          status: prior === 'in_progress' ? prior : undefined
        })
      t.rejectAnswered()
      t.toolEvent(queued)
      expect(onTrip).toHaveBeenCalledWith(expect.stringContaining('never saw'))
    }
  )
  it('a reject for another call never excuses ignoring a recorded force_ask (H4)', () => {
    const { t, onTrip } = wire()
    t.received(queued.toolCallId)
    t.decided(queued.toolCallId, 'force_ask')
    t.rejectAnswered()
    t.toolEvent(queued)
    expect(onTrip).toHaveBeenCalledWith(expect.stringContaining('without the approval'))
  })

  it('reports a permission request for a call the gate never saw', () => {
    const { t } = wire()
    expect(t.permissionRequested('call_9')).toBe(false)
  })

  it('gives in_progress a grace, extends it once while hooks.json is sound, then trips (H1, m3)', () => {
    vi.useFakeTimers()
    const verify = vi.fn((): string | undefined => undefined)
    const { t, onTrip } = wire(() => false, verify)
    t.toolEvent({ toolCallId: 'call_3', status: 'in_progress' })
    vi.advanceTimersByTime(5001)
    expect(verify).toHaveBeenCalledTimes(1)
    expect(onTrip).not.toHaveBeenCalled()
    // A user's slow hook ahead of ours: still nothing at 34 s.
    vi.advanceTimersByTime(29998)
    expect(onTrip).not.toHaveBeenCalled()
    vi.advanceTimersByTime(2)
    expect(onTrip).toHaveBeenCalledWith(expect.stringContaining('call_3 started 35 s ago'))
    expect(verify).toHaveBeenCalledTimes(1)
  })

  it('trips when the grace runs out and hooks.json no longer loads (m3)', () => {
    vi.useFakeTimers()
    const { t, onTrip } = wire(
      () => false,
      () => '/g/config/hooks.json is not valid JSON'
    )
    t.toolEvent({ toolCallId: 'call_3', status: 'in_progress' })
    vi.advanceTimersByTime(5001)
    expect(onTrip).toHaveBeenCalledWith('/g/config/hooks.json is not valid JSON')
  })

  it('cancels the grace when the hook arrives, and waits while a card is open', () => {
    vi.useFakeTimers()
    let open = true
    const { t, onTrip } = wire(() => open)
    t.toolEvent({ toolCallId: 'call_4', status: 'in_progress' })
    t.toolEvent({ toolCallId: 'call_5', status: 'in_progress' })
    t.received('call_4')
    vi.advanceTimersByTime(12000)
    expect(onTrip).not.toHaveBeenCalled()
    open = false
    vi.advanceTimersByTime(35001)
    expect(onTrip).toHaveBeenCalledWith(expect.stringContaining('call_5'))
  })

  it('maps a child’s call to its ACP id', () => {
    expect(acpToolCallId(CHILD, ROOT, 'call_7')).toBe(`${CHILD}:call_7`)
    expect(acpToolCallId(ROOT, ROOT, 'call_7')).toBe('call_7')
  })

  it('does not trip when another hook stopped the call first, or the user stopped it (H3)', () => {
    const { t, onTrip } = wire()
    t.toolEvent({
      name: 'read_file',
      toolCallId: 'call_6',
      status: 'failed',
      rawOutput: 'tool call denied by pre-tool hook: the user’s own rule'
    })
    t.setStopping(true)
    t.toolEvent({ toolCallId: 'call_8', status: 'failed', rawOutput: 'cancelled' })
    expect(onTrip).not.toHaveBeenCalled()
    // Completing is never excused.
    t.toolEvent({ toolCallId: 'call_10', status: 'completed' })
    expect(onTrip).toHaveBeenCalled()
  })

  it.each([
    ['a command’s object output', { output: 'tool call denied by pre-tool hook: x' }],
    ['a JSON hook failure', 'JSON hook "x" failed: exit status 1'],
    ['an unmarshal failure', 'failed to unmarshal result from hook x'],
    ['text that only contains the words', 'output: JSON hook "x" failed: 1'],
    ['a different hook text', 'denied by pre-tool hook: x']
  ])('does not excuse %s (m2: plain strings, anchored)', (_label, rawOutput) => {
    const { t, onTrip } = wire()
    t.toolEvent({ name: 'run_command', toolCallId: 'call_12', status: 'failed', rawOutput })
    expect(onTrip).toHaveBeenCalled()
  })

  it('does not excuse verbatim MCP output resembling an earlier hook denial', () => {
    const { t, onTrip } = wire()
    t.toolEvent({
      name: 'mcp_x_y',
      toolCallId: 'call_12',
      status: 'failed',
      rawOutput: 'tool call denied by pre-tool hook: refused'
    })
    expect(onTrip).toHaveBeenCalled()
  })

  it.each([{ name: 'future_tool' }, { name: 'read_url_content' }, { name: 'browser_future' }, {}])(
    'does not excuse a terminal denial outside the H3 allowlist (%j)',
    (fields) => {
      const { t, onTrip } = wire()
      t.toolEvent({
        ...fields,
        toolCallId: 'call_12',
        status: 'failed',
        rawOutput: 'tool call denied by pre-tool hook: refused'
      })
      expect(onTrip).toHaveBeenCalledOnce()
    }
  )

  it('trips on an unseen MCP hook-unavailable denial without claiming the tool ran', () => {
    const { t, onTrip } = wire()
    t.toolEvent({
      name: 'mcp_x_y',
      toolCallId: 'call_12',
      status: 'failed',
      rawOutput:
        'tool call denied by pre-tool hook: ClaudeUI permission gate unavailable: the hook gave no complete answer'
    })
    expect(onTrip).toHaveBeenCalledWith(
      expect.stringContaining('permission gate hook could not run')
    )
  })

  it('trips on a force_ask that ran without a request, and a deny that completed (H4)', () => {
    const asked = wire()
    asked.t.received('call_1')
    asked.t.decided('call_1', 'force_ask')
    asked.t.toolEvent({ toolCallId: 'call_1', status: 'completed' })
    expect(asked.onTrip).toHaveBeenCalledWith(expect.stringContaining('without the approval'))

    const denied = wire()
    denied.t.received('call_2')
    denied.t.decided('call_2', 'deny')
    denied.t.toolEvent({ toolCallId: 'call_2', status: 'failed' })
    expect(denied.onTrip).not.toHaveBeenCalled()
    denied.t.toolEvent({ toolCallId: 'call_3', status: 'in_progress' })
    denied.t.received('call_3')
    denied.t.decided('call_3', 'deny')
    denied.t.toolEvent({ toolCallId: 'call_3', status: 'completed' })
    expect(denied.onTrip).toHaveBeenCalledWith(expect.stringContaining('denied it'))
  })

  it('checks nothing before it is armed (H2), and trips once', () => {
    const onTrip = vi.fn()
    const t = new AgyTripwire({ onTrip })
    t.toolEvent({ toolCallId: 'call_1', status: 'completed' })
    expect(onTrip).not.toHaveBeenCalled()
    t.arm()
    t.toolEvent({ toolCallId: 'call_2', status: 'completed' })
    t.toolEvent({ toolCallId: 'call_3', status: 'completed' })
    expect(onTrip).toHaveBeenCalledTimes(1)
  })
})

describe('AgyGate', () => {
  let base: string
  let ws: string
  let gem: string
  const gates: AgyGate[] = []

  beforeAll(() => {
    base = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'agy-gate-host-')))
    ws = path.join(base, 'ws')
    gem = path.join(base, 'gem')
  })
  afterAll(() => {
    for (const g of gates) g.dispose()
    rmSync(base, { recursive: true, force: true })
  })

  function make(
    live: Partial<AgyGateLive> = {},
    onTrip = vi.fn(),
    geminiDir = gem,
    mergedRules = rules({ deny: ['Bash(rm:*)'] }),
    extra: Partial<AgyGateOptions> = {}
  ) {
    const sessionAllows = new Set<string>()
    const onConversationSeen = vi.fn(),
      onRecord = vi.fn()
    const state: AgyGateLive = {
      mode: 'default',
      agyAuto: false,
      agyMode: 'default',
      rootConversationId: ROOT,
      mcpServers: [],
      nonUserInput: false,
      hostedReady: false,
      ...live
    }
    const gate = new AgyGate({
      cwd: ws,
      geminiDir,
      passGeminiDir: true,
      live: () => state,
      onTrip,
      onConversationSeen,
      onRecord,
      hookBaseDir: path.join(base, 'hook'),
      hostedBaseDir: path.join(base, 'agy-mcp'),
      chooseRuntime: async () => ({ kind: 'node', path: process.execPath, version: '24.0.0' }),
      rules: () => mergedRules,
      sessionAllows,
      pollMs: 50,
      // The real entry self-test (Windows) has its own specs; the rest never spawn `cmd`.
      entrySelfTest: async () => undefined,
      ...extra
    })
    gates.push(gate)
    return { gate, state, onTrip, sessionAllows, onConversationSeen, onRecord }
  }

  function post(
    url: string,
    token: string,
    payload: unknown,
    route = '/pre-tool'
  ): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const req = request(
        `${url}${route}`,
        { method: 'POST', headers: { Authorization: `Bearer ${token}` } },
        (res) => {
          let text = ''
          res.on('data', (c) => (text += String(c)))
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text }))
        }
      )
      req.on('error', reject)
      req.end(JSON.stringify(payload))
    })
  }

  const payload = (command: string, conversationId = ROOT, id = 'call_1') => ({
    hookEventName: 'PreToolUse',
    conversationId,
    rootConversationId: ROOT,
    toolCall: { id, name: 'run_command', args: { CommandLine: command } }
  })

  it('starts: the hook script, the hooks.json entry, a listener; agy’s arguments and environment', async () => {
    const { gate } = make()
    const launch = await gate.start()
    expect(gate.active).toBe(true)
    expect(launch.args).toEqual(['--gemini-dir', gem])
    expect(Object.keys(launch.env).sort()).toEqual(Object.values(AGY_HOOK_ENV).sort())
    expect(launch.env[AGY_HOOK_ENV.node]).toBe(process.execPath)
    expect(readFileSync(launch.env[AGY_HOOK_ENV.hook], 'utf8')).toContain('approval hook')
    expect(JSON.parse(readFileSync(agyHooksPath(gem), 'utf8'))[AGY_HOOK_KEY]).toEqual(
      agyHooksEntry()
    )
    expect(gate.verify()).toBeUndefined()

    const url = launch.env[AGY_HOOK_ENV.url]
    const token = launch.env[AGY_HOOK_ENV.token]
    expect(JSON.parse((await post(url, token, payload('rm -rf x'))).body)).toEqual({
      decision: 'deny',
      reason: 'Denied by permission rule: Bash(rm:*)'
    })
    expect((await post(url, 'wrong', payload('ls'))).status).toBe(401)
  })

  describe('the Windows entry self-test (R3)', () => {
    it('runs on win32 after the entry is written, before ready: the win32 entry, the script, the runtime', async () => {
      const selfTest = vi.fn(async () => undefined)
      const dir = path.join(base, 'gem-win-ok')
      const { gate } = make({}, vi.fn(), dir, undefined, {
        platform: 'win32',
        entrySelfTest: selfTest
      })
      const launch = await gate.start()
      expect(selfTest).toHaveBeenCalledExactlyOnceWith({
        command: AGY_HOOK_COMMAND_WIN32,
        script: launch.env[AGY_HOOK_ENV.hook],
        runtime: process.execPath
      })
      expect(gate.active).toBe(true)
      const written = JSON.parse(readFileSync(agyHooksPath(dir), 'utf8'))
      expect(written[AGY_HOOK_KEY]).toEqual(agyHooksEntry('win32'))
      expect(written[AGY_REC_KEY]).toEqual(agyRecordEntry('win32'))
      expect(gate.verify()).toBeUndefined()
    })

    it('refuses the session when the entry does not answer as it should, naming what was seen', async () => {
      const dir = path.join(base, 'gem-win-bad')
      const { gate } = make({}, vi.fn(), dir, undefined, {
        platform: 'win32',
        entrySelfTest: async () => 'with the switch off: it printed "Banner" and exited with 0'
      })
      const failure = gate.start()
      await expect(failure).rejects.toThrow(AgyGateError)
      await expect(failure).rejects.toThrow(/does not run on this PC.*printed "Banner"/)
      expect(gate.active).toBe(false)
    })

    it('does not run on POSIX, whatever the host', async () => {
      const selfTest = vi.fn(async () => 'would refuse')
      const { gate } = make({}, vi.fn(), path.join(base, 'gem-posix'), undefined, {
        platform: 'linux',
        entrySelfTest: selfTest
      })
      await gate.start()
      expect(selfTest).not.toHaveBeenCalled()
      expect(gate.active).toBe(true)
    })

    it('is not asked when no runtime was found', async () => {
      const selfTest = vi.fn(async () => undefined)
      const { gate } = make({}, vi.fn(), path.join(base, 'gem-win-none'), undefined, {
        platform: 'win32',
        entrySelfTest: selfTest,
        chooseRuntime: async () => ({ kind: 'none', reason: 'no node' })
      })
      await expect(gate.start()).rejects.toThrow(AgyGateError)
      expect(selfTest).not.toHaveBeenCalled()
    })
  })

  it('refuses reads and writes of the persistent shim, whatever the mode or rule', () => {
    const { gate, state } = make()
    for (const mode of ['default', 'acceptEdits', 'auto', 'plan']) {
      state.mode = mode
      state.agyAuto = mode === 'auto'
      for (const name of ['read_file', 'write_file'])
        expect(
          gate.decide({
            ...payload(''),
            toolCall: {
              id: 'call_7',
              name,
              args: { Path: path.join(base, 'agy-mcp', '1', 'shim.cjs') }
            }
          })
        ).toMatchObject({ decision: 'deny', reason: expect.stringContaining('permission gate') })
    }
  })
  const hostedLive = {
    hostedReady: true,
    mcpServers: [{ name: 'claudeui', origin: 'hosted' }]
  } as const
  function hostedCall(name = 'mcp_claudeui_render_mermaid') {
    return { ...payload(''), stepIdx: 2, toolCall: { id: 'call_1', name, args: {} } }
  }
  it('a scoped dispatch ask under Auto requires a human grant for that live call, once', async () => {
    const rule = 'mcp__claude-ui-collab__dispatch_agent(engine:p*)'
    const { gate } = make(
      { ...hostedLive, mode: 'auto', agyAuto: true, agyMode: 'auto' },
      vi.fn(),
      gem,
      rules({ allow: ['mcp__claudeui'], ask: [rule] })
    )
    const call = hostedCall('mcp_claudeui_dispatch_agent')
    const { name, id } = call.toolCall
    const args = { engine: 'pi', prompt: 'review', description: 'Review changes' }
    call.toolCall.args = args
    expect(gate.decide(call).decision).toBe('force_ask')
    expect(gate.cardFor({ name, toolCallId: id, rawInput: args })).toMatchObject({
      ours: true,
      decision: 'force_ask',
      decisionReason: expect.stringContaining(rule)
    })
    const query = {
      conversationId: ROOT,
      stepIdx: call.stepIdx,
      bare: 'dispatch_agent',
      argsHash: argsHash(args)
    }
    const acp = { get: () => ({ name, rawInput: args, terminal: false }), waitFor: vi.fn() }
    expect(await gate.records.consume(query, acp)).toBeNull()
    expect(gate.approveHosted(id)).toBe(true)
    expect(await gate.records.consume(query, acp)).toEqual({ toolCallId: id })
    expect(await gate.records.consume(query, acp)).toBeNull()
  })
  it('a second hook request for a hosted id (even another tool) denies and trips', () => {
    const { gate, onTrip } = make(hostedLive)
    expect(gate.decide(hostedCall()).decision).toBe('auto_approve')
    expect(gate.records.has('call_1')).toBe(true)
    expect(gate.decide(payload('ls')).decision).toBe('deny')
    expect(onTrip).toHaveBeenCalledWith(expect.stringContaining('Duplicate'))
    expect(gate.approveHosted('call_1')).toBe(false)
  })
  it('a record-store overflow denies the hook, trips once, and revokes even existing grants', () => {
    const { gate, onTrip } = make(hostedLive)
    const call = hostedCall()
    for (let i = 0; i < 256; i++) {
      call.toolCall.id = `call_${i}`
      expect(gate.decide(call).decision).toBe('auto_approve')
    }
    expect(onTrip).not.toHaveBeenCalled()
    call.toolCall.id = 'call_256'
    const denied = gate.decide(call)
    expect(denied).toMatchObject({
      decision: 'deny',
      reason: expect.stringContaining('Too many pending')
    })
    expect(onTrip).toHaveBeenCalledWith(denied.reason)
    expect(gate.records.has('call_0')).toBe(false)
    expect(gate.records.has('call_256')).toBe(false)
    expect(gate.decide(call).decision).toBe('deny')
    expect(onTrip).toHaveBeenCalledTimes(1)
  })
  it('marks only this root’s stopping denies; late failure is expected but completion trips', () => {
    const { gate, onTrip, onConversationSeen } = make(hostedLive)
    gate.arm()
    gate.setStopping(true)
    const call = hostedCall()
    expect(gate.decide(call).decision).toBe('deny')
    expect(gate.decide(payload('ls', CHILD, 'call_2')).decision).toBe('deny')
    expect(
      gate.decide({ ...payload('ls', CHILD, 'call_3'), rootConversationId: 'other' }).decision
    ).toBe('deny')
    expect(gate.permissionRequested(`${CHILD}:call_3`)).toBe(false)
    expect(gate.records.has('call_1')).toBe(false)
    expect(onConversationSeen).not.toHaveBeenCalled()
    gate.setStopping(false)
    gate.toolEvent({ toolCallId: 'call_1', status: 'failed' })
    expect(onTrip).not.toHaveBeenCalled()
    gate.toolEvent({ toolCallId: `${CHILD}:call_2`, status: 'completed' })
    expect(onTrip).toHaveBeenCalledWith(expect.stringContaining('denied it'))
  })
  it.each(['tripped', 'disposed'])(
    'a %s gate denies without any bookkeeping or observer tap',
    (end) => {
      const { gate, onConversationSeen } = make(hostedLive)
      if (end === 'tripped') gate.trip('test')
      else gate.dispose()
      gate.setStopping(true)
      expect(gate.decide(hostedCall()).decision).toBe('deny')
      expect(gate.permissionRequested('call_1')).toBe(false)
      expect(gate.records.has('call_1')).toBe(false)
      expect(onConversationSeen).not.toHaveBeenCalled()
    }
  )
  it.each(['failed', 'completed'])('revoke at terminal %s; card approvals use ACP id', (status) => {
    const { gate } = make(hostedLive)
    expect(gate.decide(hostedCall('mcp_claudeui_dispatch_agent')).decision).toBe('force_ask')
    expect(gate.approveHosted('other')).toBe(false)
    expect(gate.approveHosted('call_1')).toBe(true)
    gate.toolEvent({ toolCallId: 'call_1', status })
    expect(gate.approveHosted('call_1')).toBe(false)
  })
  it('ambiguous and lazy tools leave no approvable record or hosted card', () => {
    const { gate } = make({
      ...hostedLive,
      mcpServers: [...hostedLive.mcpServers, { name: 'claudeui', origin: 'agy' }]
    })
    const call = hostedCall()
    gate.decide(call)
    expect(gate.approveHosted(call.toolCall.id)).toBe(false)
    expect(gate.cardFor({ ...call.toolCall, toolCallId: call.toolCall.id })?.ours).toBe(false)
    const ready = make(hostedLive).gate
    ready.decide({
      ...call,
      toolCall: {
        id: 'call_2',
        name: 'call_mcp_tool',
        args: { ServerName: 'claudeui', ToolName: 'render_mermaid' }
      }
    })
    expect(ready.approveHosted('call_2')).toBe(false)
    expect(ready.cardFor({ ...call.toolCall, toolCallId: call.toolCall.id })?.ours).toBe(true)
  })
  it.each([true, false])(
    'PostToolUse of an asked child requires a matching parent request (received: %s)',
    async (raised) => {
      const { gate, onTrip } = make()
      const launch = await gate.start()
      gate.arm()
      const call = payload('ls', CHILD, 'call_8')
      expect(gate.decide(call).decision).toBe('force_ask')
      const record = { ...call, hookEventName: 'PostToolUse' }
      const receipt = await post(
        launch.env[AGY_HOOK_ENV.url],
        launch.env[AGY_HOOK_ENV.token],
        record,
        '/record'
      )
      expect(receipt).toEqual({ status: 204, body: '' })
      if (raised) expect(gate.permissionRequested(`${CHILD}:call_8`)).toBe(true)
      await new Promise((resolve) => setTimeout(resolve, 280))
      expect(onTrip).toHaveBeenCalledTimes(raised ? 0 : 1)
      gate.dispose()
    }
  )
  it.runIf(process.platform !== 'win32')(
    'detects an unasked child PostToolUse even when its result exceeds the recorder route cap',
    async () => {
      const { gate, onRecord, onTrip } = make()
      try {
        const { env } = await gate.start()
        gate.arm()
        const call = payload('ls', CHILD, 'call_4')
        expect(gate.decide(call).decision).toBe('force_ask')
        const hookEventName = 'PostToolUse'
        const observed = {
          hookEventName,
          conversationId: CHILD,
          rootConversationId: ROOT,
          toolCall: { id: 'call_4', name: 'run_command' }
        }
        const input = JSON.stringify({
          ...call,
          hookEventName,
          toolResponse: 'x'.repeat(4 * 1024 * 1024),
          lastUserInput: 'never forward'
        })
        // Exercise the installed script, its silent sh wrapper, the capped HTTP host and real detector.
        const result = await new Promise((resolve, reject) => {
          const child = execFile(
            'sh',
            ['-c', AGY_REC_COMMAND],
            { env: { PATH: process.env.PATH, ...env } },
            (error, stdout, stderr) => (error ? reject(error) : resolve({ stdout, stderr }))
          )
          child.stdin!.on('error', reject).end(input)
        })
        expect(result).toEqual({ stdout: '', stderr: '' })
        expect(onRecord).toHaveBeenCalledExactlyOnceWith(hookEventName, observed)
        await vi.waitFor(() =>
          expect(onTrip).toHaveBeenCalledWith(
            expect.stringContaining(`${CHILD}:call_4 completed without the approval`)
          )
        )
      } finally {
        gate.dispose()
      }
    }
  )
  it('taps only this root, including child Stop; observation never authorizes or changes the decision', async () => {
    const { gate, onRecord, onConversationSeen } = make()
    const { env } = await gate.start()
    const call = payload('ls', CHILD, 'call_3')
    onConversationSeen.mockImplementation(() => {
      throw Error('observer failed')
    })
    expect(gate.decide(call).decision).toBe('force_ask')
    expect(onConversationSeen).toHaveBeenCalledWith(CHILD, call)
    const stop = {
      hookEventName: 'Stop',
      conversationId: CHILD,
      rootConversationId: ROOT,
      fullyIdle: true
    }
    for (const data of [
      stop,
      { ...stop, rootConversationId: 'other' },
      { ...stop, hookEventName: 'PreToolUse' }
    ])
      expect(
        (await post(env[AGY_HOOK_ENV.url], env[AGY_HOOK_ENV.token], data, '/record')).status
      ).toBe(204)
    expect(onRecord).toHaveBeenCalledTimes(1)
    expect(onRecord).toHaveBeenCalledWith('Stop', stop)
    expect(gate.approveHosted('call_3')).toBe(false)
    gate.dispose()
  })
  it('re-reading global names on the watch only adds ambiguities (a removed global remains a candidate)', async () => {
    const dir = path.join(base, 'mcp-watch'),
      { gate, sessionAllows } = make(
        { mcpServers: [{ name: 'a', origin: 'claudeui' }] },
        vi.fn(),
        dir
      )
    await gate.start()
    const call = { ...payload(''), toolCall: { id: 'call_8', name: 'mcp_a_b_x', args: {} } }
    sessionAllows.add('mcp__a__b_x')
    expect(gate.decide(call).decision).toBe('auto_approve')
    const file = agyMcpConfigPath(dir)
    writeFileSync(file, JSON.stringify({ mcpServers: { a_b: { disabled: true } } }))
    watched.at(-1)!()
    await vi.waitFor(() => expect(gate.decide(call).decision).toBe('force_ask'))
    writeFileSync(file, '{}')
    watched.at(-1)!()
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(gate.decide(call).decision).toBe('force_ask')
    gate.dispose()
  })
  it('takes its initial MCP snapshot after the watch subscribes', async () => {
    const dir = path.join(base, 'mcp-watch-start')
    const { gate } = make(hostedLive, vi.fn(), dir)
    beforeWatch.mockImplementationOnce(() =>
      writeFileSync(agyMcpConfigPath(dir), JSON.stringify({ mcpServers: { claudeui: {} } }))
    )
    await gate.start()
    expect(gate.decide(hostedCall()).decision).toBe('force_ask')
    expect(gate.records.has('call_1')).toBe(false)
    gate.dispose()
  })
  it('unknown global identities suspend passed, lazy and hosted approvals until a good read; deny/ask still hold', async () => {
    const dir = path.join(base, 'mcp-unknown')
    const { gate, state } = make(
      {
        ...hostedLive,
        mode: 'auto',
        agyMode: 'auto',
        agyAuto: true,
        mcpServers: [...hostedLive.mcpServers, { name: 'a', origin: 'claudeui' }]
      },
      vi.fn(),
      dir,
      rules({
        allow: ['mcp__a'],
        deny: ['mcp__a__blocked', 'dispatch_agent'],
        ask: ['mcp__a__confirm', 'session_list']
      })
    )
    await gate.start()
    try {
      const call = hostedCall('mcp_a_echo')
      call.toolCall.id = 'call_passed'
      expect(gate.decide(call).decision).toBe('auto_approve')
      expect(gate.decide(hostedCall()).decision).toBe('auto_approve')
      const file = agyMcpConfigPath(dir)
      writeFileSync(file, '{invalid')
      watched.at(-1)!()
      await vi.waitFor(() => expect(gate.decide(call).decision).toBe('force_ask'))
      expect(gate.approveHosted('call_1')).toBe(false)
      const hosted = hostedCall()
      hosted.toolCall.id = 'call_2'
      expect(gate.decide(hosted).decision).toBe('force_ask')
      expect(gate.cardFor({ ...hosted.toolCall, toolCallId: 'call_2' })?.ours).toBe(false)
      expect(gate.records.has('call_2')).toBe(false)
      expect(gate.decide(hostedCall('mcp_a_blocked'))).toMatchObject({
        decision: 'deny',
        reason: expect.stringContaining('mcp__a__blocked')
      })
      expect(gate.decide(hostedCall('mcp_claudeui_dispatch_agent'))).toMatchObject({
        decision: 'deny',
        reason: expect.stringContaining('dispatch_agent')
      })
      for (const [name, rule] of [
        ['mcp_a_confirm', 'mcp__a__confirm'],
        ['mcp_claudeui_session_list', 'session_list']
      ]) {
        expect(gate.decide(hostedCall(name)).decision).toBe('force_ask')
        expect(gate.cardFor({ name, toolCallId: 'call_ask', rawInput: {} })).toMatchObject({
          ours: false,
          decisionReason: expect.stringContaining(rule)
        })
      }
      state.mode = 'default'
      state.agyMode = 'default'
      state.agyAuto = false
      for (const name of ['call_mcp_tool', 'read_resource', 'list_resources']) {
        const answer = gate.decide({
          ...call,
          toolCall: { id: name, name, args: { ServerName: 'a', ToolName: 'echo' } }
        })
        // H4: these generic spellings have no verified native force_ask.
        expect(answer.decision).toBe('deny')
      }
      // The running watcher also accepts agy's blank first-run file as an empty known set.
      writeFileSync(file, '')
      watched.at(-1)!()
      await vi.waitFor(() => expect(gate.decide(call).decision).toBe('auto_approve'))
      hosted.toolCall.id = 'call_3'
      expect(gate.decide(hosted).decision).toBe('auto_approve')
    } finally {
      gate.dispose()
    }
  })
  it('revoked hosted records cannot be re-minted while the ACP frame may still be visible', () => {
    const { gate, onTrip } = make(hostedLive)
    gate.decide(hostedCall())
    gate.records.revoke('call_1')
    expect(gate.decide(hostedCall()).decision).toBe('deny')
    expect(onTrip).toHaveBeenCalled()
  })
  it('trips the watch if only the recorder is altered', async () => {
    const dir = path.join(base, 'rec-h5'),
      { gate, onTrip } = make({}, vi.fn(), dir)
    await gate.start()
    const file = agyHooksPath(dir),
      contents = JSON.parse(readFileSync(file, 'utf8'))
    delete contents[AGY_REC_KEY]
    writeFileSync(file, JSON.stringify(contents))
    watched.at(-1)!()
    await vi.waitFor(() =>
      expect(onTrip).toHaveBeenCalledWith(expect.stringContaining(AGY_REC_KEY))
    )
  })
  it('marks each call on receipt and records its decision; reads the live mode', async () => {
    const { gate, state } = make()
    await gate.start()
    gate.arm()
    expect(gate.decide(payload('ls', ROOT, 'call_1')).decision).toBe('force_ask')
    state.mode = 'auto'
    state.agyAuto = true
    state.agyMode = 'auto'
    expect(gate.decide(payload('ls', CHILD, 'call_2')).decision).toBe('allow')
    expect(gate.permissionRequested('call_1')).toBe(true)
    expect(gate.permissionRequested(`${CHILD}:call_2`)).toBe(true)
    expect(gate.permissionRequested('call_3')).toBe(false)
    // Another root's call is answered (refused) but leaves no record.
    const other = { ...payload('ls', 'x', 'call_4'), rootConversationId: 'other' }
    expect(gate.decide(other).decision).toBe('deny')
    expect(gate.permissionRequested('x:call_4')).toBe(false)
  })

  it('learns the conversations send_message may reach from ACP, never from a hook request (m6)', async () => {
    const { gate } = make()
    await gate.start()
    gate.arm()
    const message = (to: string, id: string) => ({
      hookEventName: 'PreToolUse',
      conversationId: ROOT,
      rootConversationId: ROOT,
      toolCall: { id, name: 'send_message', args: { Message: 'm', Recipient: to } }
    })
    // A forged hook request naming another conversation teaches the gate nothing.
    gate.decide({ ...payload('ls', CHILD, 'call_1') })
    expect(gate.decide(message(CHILD, 'call_2')).decision).toBe('deny')
    // agy forwarding the child's call over ACP does.
    gate.toolEvent({ toolCallId: `${CHILD}:call_1`, status: 'pending' })
    expect(gate.decide(message(CHILD, 'call_3')).decision).toBe('auto_approve')
  })

  it('follows the root conversation the session reports, and refuses before there is one', async () => {
    const { gate, state } = make({ rootConversationId: null })
    await gate.start()
    expect(gate.decide(payload('ls')).decision).toBe('deny')
    state.rootConversationId = ROOT
    expect(gate.decide(payload('ls')).decision).toBe('force_ask')
  })

  it('trips the session when hooks.json breaks while it runs (H5)', async () => {
    const dir = path.join(base, 'gem-h5')
    const { gate, onTrip } = make({}, vi.fn(), dir)
    await gate.start()
    // H5 watches the global hooks.json and the workspace's (N-6: a regression here passed every spec).
    expect(watchedFiles.at(-1)).toEqual([
      agyHooksPath(dir),
      path.join(ws, '.agents', 'hooks.json'),
      agyMcpConfigPath(dir)
    ])
    writeFileSync(agyHooksPath(dir), '{ broken')
    // The watch saw the change (fired here, not raced: see `watched`).
    watched.at(-1)!()
    await vi.waitFor(() => expect(onTrip).toHaveBeenCalled(), { timeout: 2000 })
    expect(onTrip.mock.calls[0][0]).toContain('not valid JSON')
  })

  it('trips the session when the workspace’s .agents/hooks.json breaks while it runs (H5, N-6)', async () => {
    const dir = path.join(base, 'gem-h5-ws')
    const workspaceHooks = path.join(ws, '.agents', 'hooks.json')
    const { mkdirSync } = await import('node:fs')
    mkdirSync(path.dirname(workspaceHooks), { recursive: true })
    writeFileSync(workspaceHooks, '{}')
    try {
      const { gate, onTrip } = make({}, vi.fn(), dir)
      await gate.start()
      expect(watchedFiles.at(-1)).toContain(workspaceHooks)
      writeFileSync(workspaceHooks, '{ broken')
      watched.at(-1)!()
      await vi.waitFor(() => expect(onTrip).toHaveBeenCalled(), { timeout: 2000 })
      expect(onTrip.mock.calls[0][0]).toContain(workspaceHooks)
    } finally {
      rmSync(workspaceHooks, { force: true })
    }
  })

  it('refuses to start without a runtime for the hook, or with a hooks.json it cannot parse', async () => {
    const none = new AgyGate({
      cwd: ws,
      geminiDir: path.join(base, 'gem-none'),
      passGeminiDir: true,
      live: () => ({
        mode: 'default',
        agyAuto: false,
        agyMode: 'default',
        rootConversationId: ROOT,
        nonUserInput: false,
        hostedReady: false,
        mcpServers: []
      }),
      onTrip: vi.fn(),
      hookBaseDir: path.join(base, 'hook'),
      chooseRuntime: async () => ({ kind: 'none', reason: 'pi needs Node 22.19 or newer' }),
      rules: () => rules(),
      sessionAllows: new Set()
    })
    await expect(none.start()).rejects.toThrow(AgyGateError)
    const dir = path.join(base, 'gem-bad')
    const { mkdirSync } = await import('node:fs')
    mkdirSync(path.join(dir, 'config'), { recursive: true })
    writeFileSync(agyHooksPath(dir), '{ nope')
    const { gate } = make({}, vi.fn(), dir)
    await expect(gate.start()).rejects.toThrow(agyHooksPath(dir))
    expect(gate.active).toBe(false)
  })

  it('answers cards with the rules (S11), reads the session’s allows, re-checks paths (R15)', async () => {
    const { gate, sessionAllows } = make()
    await gate.start()
    const toolCall = {
      toolCallId: 'call_5',
      name: 'run_command',
      rawInput: { CommandLine: 'make' }
    }
    const card = gate.cardFor(toolCall)
    expect(card).toMatchObject({ decision: 'force_ask', sessionAllowKey: 'bash:make' })
    sessionAllows.add('bash:make')
    expect(gate.decide(payload('make')).decision).toBe('auto_approve')
    expect(gate.cardFor({ name: 'run_command' })).toBeUndefined()
    expect(gate.factsHold(card!.facts)).toBe(true)
  })

  it('resolves the data folder: ClaudeUI’s choice must be absolute; else agy’s default, no flag', () => {
    const geminiDir = path.resolve('/x/gem')
    expect(resolveAgyGeminiDir(geminiDir)).toEqual({ geminiDir, passGeminiDir: true })
    expect(resolveAgyGeminiDir(undefined).passGeminiDir).toBe(false)
    expect(resolveAgyGeminiDir(undefined).geminiDir).toMatch(/\.gemini$/)
    expect(() => resolveAgyGeminiDir('rel/gem')).toThrow(AgyGateError)
  })
})
