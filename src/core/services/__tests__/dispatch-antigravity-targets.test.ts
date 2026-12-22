/** @vitest-environment node */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { makeFakeDispatchLedger } from '../../../test/helpers/fake-dispatch-ledger'
import { makeFakeDispatchReports } from '../../../test/helpers/fake-dispatch-reports'
import type { SessionManager } from '../session-manager'
import { answerApproval } from '../../ipc/approval-response'
import { AgyHostedRecords, argsHash } from '../../antigravity/agy-hosted-records'
import type { AgyRunnerOptions } from '../../antigravity/agy-runner'
import { CrossEngineDispatcher, crossEngineDispatcher } from '../cross-engine-dispatcher'
import {
  DISPATCH_PROMPT_PREAMBLE,
  type AgyTargetRunner,
  type DispatchContext
} from '../dispatch-target-types'
import { getAgyConversationMeta } from '../db'

const catalog = vi.hoisted(() => ({ names: ['echo'] }))
vi.mock('../../antigravity/agy-mcp-bridge', () => ({
  collectClaudeMcpForAgy: () => ({
    servers: catalog.names.map((name) => ({ name, command: 'example', args: [], env: [] })),
    names: catalog.names,
    globalCollisions: [],
    skipped: []
  })
}))
vi.mock('../../antigravity/model-discovery', async (original) => ({
  ...(await original<typeof import('../../antigravity/model-discovery')>()),
  peekAgyModels: () => [],
  peekAgyTier: () => null
}))
vi.mock('../../harness/resolve', async (original) => ({
  ...(await original<typeof import('../../harness/resolve')>()),
  harnessAvailable: () => true
}))
vi.mock('../session-tools', async (original) => ({
  ...(await original<typeof import('../session-tools')>()),
  sessionToolsAvailable: () => true,
  runSessionTool: vi.fn(async () => ({ text: 'sent' }))
}))
const ROOT = 'dc27d284-21fd-4ae1-a7cc-f72ea514a326'
const MODEL = 'google/gemini-4-neon'
let home: string
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), 'agy-target-test-'))
  catalog.names = ['echo']
})
afterEach(() => {
  vi.restoreAllMocks()
  rmSync(home, { recursive: true, force: true })
})
function fixture(
  requireHandBack = false,
  {
    autonomyMode = 'full',
    autoAvailable = true
  }: { autonomyMode?: string; autoAvailable?: boolean } = {}
) {
  const ledger = makeFakeDispatchLedger(),
    recordUsageEvent = vi.fn(),
    records = new AgyHostedRecords()
  let options!: AgyRunnerOptions,
    actualId = ROOT,
    reported = MODEL,
    facts = true,
    steerAccepted = true,
    dropPrompt = false,
    exit: Promise<void> = Promise.resolve()
  const prompted = vi.fn(),
    dispose = vi.fn(),
    start = vi.fn(),
    allowHosted = vi.fn((id: string) => records.approve(id)),
    clears = vi.spyOn(records, 'clear')
  const ctx = {
    fromEngine: 'pi',
    fromRoutingId: 'origin',
    cwd: home,
    getAutonomyMode: () => autonomyMode,
    getMessages: () => [],
    emit: vi.fn(),
    toolUseId: 'outer',
    addDispatchedCost: vi.fn()
  } satisfies DispatchContext
  const dispatcher = new CrossEngineDispatcher({
    serverManager: {
      acquire: () => {
        throw Error()
      },
      releaseIfCurrent: vi.fn(),
      subscribeExit: vi.fn()
    },
    makeClient: () => {
      throw Error()
    },
    loadEngineConfig: () => ({
      dispatch: { defaultModel: MODEL, allowedModels: [MODEL], maxCostUsd: 20 }
    }),
    handBackSettleMs: 1,
    loadUserRules: () => ({
      allow: ['Bash'],
      deny: ['Read(secrets)'],
      ask: ['Edit'],
      additionalDirectories: [],
      defaultMode: undefined
    }),
    resolveMaxConcurrent: () => 4,
    ledger,
    reports: makeFakeDispatchReports(),
    requireHandBack,
    recordUsageEvent,
    agyTargetHome: home,
    makeAgyRunner: (o) => {
      options = o
      const runner = {
        sessionId: actualId,
        isDisposed: false,
        lastReportedModel: reported,
        autoAvailable,
        currentMode: o.mode!() === 'auto' && !autoAvailable ? 'default' : o.mode!(),
        exited: exit,
        start: async (id?: string) => {
          start(id, o.model!(), o.geminiDir)
          o.onConversationOpened?.(actualId)
        },
        processing: true,
        sessionGate: { active: true, records, factsHold: () => facts, approveHosted: allowHosted },
        setMode: vi.fn(),
        interrupt: vi.fn(async () => o.onTurnEnd?.('cancelled')),
        dispose() {
          runner.isDisposed = true
          dispose()
        },
        prompt: vi.fn(async (...args: unknown[]) => {
          if (runner.isDisposed || dropPrompt) return false
          prompted(args, ledger.rowFor('antigravity', actualId), runner)
          return (args[2] as { nonWake?: boolean } | undefined)?.nonWake ? steerAccepted : true
        })
      }
      return runner as unknown as AgyTargetRunner
    }
  })
  const launch = (sessionId?: string) =>
    dispatcher.dispatch(
      { engine: 'antigravity', prompt: 'Work', description: 'Do the work', sessionId },
      ctx
    )
  const ready = async (n = 1) => vi.waitFor(() => expect(prompted).toHaveBeenCalledTimes(n))
  const ask = (id = 'call_1', ours = false) =>
    options.onPermissionRequest!(
      {
        sessionId: ROOT,
        toolCall: {
          toolCallId: id,
          name: ours ? 'mcp_claudeui_session_message' : 'write_file',
          rawInput: { foo: 1 }
        },
        options: [
          { kind: 'allow_once', name: 'Allow', optionId: 'yes' },
          { kind: 'reject_once', name: 'Reject', optionId: 'no' }
        ]
      },
      { id: 1, signal: new AbortController().signal },
      {
        decision: 'force_ask',
        ours,
        facts: [],
        decisionReason: 'policy asks',
        suggestions: [],
        sessionAllowKey: 'unused'
      }
    )
  const card = () =>
    ctx.emit.mock.calls.filter(([e]) => e === 'session:approval-request').at(-1)?.[1]
  return {
    dispatcher,
    ctx,
    ledger,
    records,
    start,
    dispose,
    prompted,
    ready,
    recordUsageEvent,
    launch,
    ask,
    card,
    allowHosted,
    clears,
    opt: () => options,
    replace: (id: string) => (actualId = id),
    model: (value: string) => (reported = value),
    acceptSteer: (value: boolean) => (steerAccepted = value),
    dropPrompt: () => (dropPrompt = true),
    facts: (hold: boolean) => (facts = hold),
    exit: (p: Promise<void>) => (exit = p)
  }
}

describe('Antigravity target — approval forwarding', () => {
  it('uses xeng: IPC, grants only at allow for verified records; no session allow or held block', async () => {
    const f = fixture(),
      run = f.launch()
    await f.ready()
    const usesSession = vi.fn()
    vi.spyOn(crossEngineDispatcher, 'resolveApproval').mockImplementation(
      f.dispatcher.resolveApproval.bind(f.dispatcher)
    )
    const answer = (d: 'deny' | 'allowForSession') =>
      answerApproval(
        { get: usesSession } as unknown as SessionManager,
        'origin',
        f.card().requestId,
        d
      )
    f.records.note({
      id: 'call_1',
      bare: 'session_message',
      decision: 'force_ask',
      conversationId: ROOT,
      stepIdx: 1,
      argsHash: argsHash({ foo: 1 })
    })
    const p = f.ask('call_1', true)
    expect(f.card()).toMatchObject({
      requestId: expect.stringMatching(/^xeng:/),
      toolUseId: `${ROOT}:call_1`,
      ours: true,
      agent: { agentId: ROOT, subagentType: 'dispatch:antigravity' },
      decisionReason: 'policy asks'
    })
    for (const key of ['suggestions', 'autoModeBlock']) expect(f.card()).not.toHaveProperty(key)
    expect(f.opt().cardsOpen!()).toBe(true)
    answer('allowForSession')
    // Synchronous, before ACP's promise handler can put allow_once on the wire.
    expect(f.allowHosted).toHaveBeenCalledWith('call_1')
    await expect(p).resolves.toEqual({ outcome: 'selected', optionId: 'yes' })
    expect(f.opt().cardsOpen!()).toBe(false)
    expect(f.opt().sessionAllows.size).toBe(0)
    const query = {
        conversationId: ROOT,
        stepIdx: 1,
        bare: 'session_message',
        argsHash: argsHash({ foo: 1 })
      },
      acp = {
        get: () => ({
          name: 'mcp_claudeui_session_message',
          rawInput: { foo: 1 },
          terminal: false
        }),
        waitFor: vi.fn()
      }
    await expect(f.records.consume(query, acp)).resolves.toEqual({ toolCallId: 'call_1' })
    await expect(f.records.consume(query, acp)).resolves.toBeNull()
    const denied = f.ask('call_2')
    answer('deny')
    expect(await denied).toMatchObject({ optionId: 'no' })
    f.facts(false)
    const stale = f.ask('call_3')
    answer('allowForSession')
    expect(await stale).toMatchObject({ optionId: 'no' })
    expect(usesSession).not.toHaveBeenCalled()
    expect(
      f.opt().gateLive({ mode: 'auto', agyMode: 'auto', agyAuto: true, rootConversationId: ROOT })
    ).toMatchObject({
      nonUserInput: false,
      mode: 'auto',
      target: { handBack: false, canMessage: true }
    })
    expect(f.prompted.mock.calls[0][0][0]).toEqual([
      { type: 'text', text: DISPATCH_PROMPT_PREAMBLE + 'Work' }
    ])
    expect(f.opt().rules()).toMatchObject({ allow: [], deny: ['Read(secrets)'], ask: ['Edit'] })
    f.opt().onTurnEnd!('end_turn')
    await run
  })
  it.each(['call', 'turn', 'trip', 'stop'] as const)(
    'withdraws the open card at %s end',
    async (boundary) => {
      const f = fixture(),
        run = f.launch()
      await f.ready()
      const pending = f.ask(),
        id = f.card().requestId
      if (boundary === 'call')
        f.opt().onOutputs!([
          { kind: 'tool_result', toolUseId: 'call_1', result: 'ended', isError: true }
        ])
      if (boundary === 'call')
        expect(f.ctx.emit).toHaveBeenCalledWith(
          'session:subagent-tool-result',
          expect.objectContaining({ toolResultToolUseId: `${ROOT}:call_1` })
        )
      if (boundary === 'turn' || boundary === 'call') f.opt().onTurnEnd!('end_turn')
      if (boundary === 'trip') f.opt().onTrip('gate tripped')
      if (boundary === 'stop') f.dispatcher.stopDispatch('outer', 'origin')
      expect(await pending).toMatchObject({ optionId: 'no' })
      expect(f.ctx.emit).toHaveBeenCalledWith('session:approval-dismiss', { requestId: id })
      expect(f.opt().cardsOpen!()).toBe(false)
      // A stale xeng: id is still consumed, but cannot issue a second response.
      expect(f.dispatcher.resolveApproval(id, 'allow')).toBe(true)
      const result = await run
      if (boundary === 'trip') {
        expect(result.isError).toBe(true)
        expect(result.text).toContain('gate tripped')
      }
      expect(f.dispose).toHaveBeenCalled()
      expect(existsSync(f.opt().geminiDir!)).toBe(true)
    }
  )
})

it("mirrors an image read's image onto the parent's subagent card", async () => {
  const f = fixture(),
    run = f.launch()
  await f.ready()
  const image = { mediaType: 'image/png' as const, blobId: 'b', bytes: 1, fileName: 'red.png' }
  f.opt().onOutputs!([
    { kind: 'tool_result', toolUseId: 'call_1', result: 'shown', isError: false, images: [image] }
  ])
  expect(f.ctx.emit).toHaveBeenCalledWith(
    'session:subagent-tool-result',
    expect.objectContaining({ toolResultToolUseId: `${ROOT}:call_1`, images: [image] })
  )
  f.opt().onTurnEnd!('end_turn')
  await run
})

it('records before prompting, meters each answer once under its parent, releases and continues the same isolated folder, then ends for good', async () => {
  const f = fixture(true)
  let exit!: () => void
  f.exit(
    new Promise((r) => {
      exit = r
    })
  )
  const run = f.launch()
  await f.ready()
  const row = f.ledger.rowFor('antigravity', ROOT)!,
    dir = f.opt().geminiDir!
  expect(f.prompted.mock.calls[0][1]).toMatchObject({ id: row.id, agyMcpNames: ['echo'] })
  expect(path.basename(dir)).toBe(row.id)
  expect(
    f
      .opt()
      .mcp()
      .map((s) => s.name)
  ).toEqual(['echo'])
  const h = f.opt().hostedDeps!
  if (h.profile !== 'target') throw Error('wrong profile')
  expect(h.active()).toBe(true)
  expect(await h.message?.({ session: 'origin', message: 'ping' }, 'm')).toMatchObject({
    text: 'sent'
  })
  f.opt().onPromptAnswer!({ inputTokens: 5, outputTokens: 4, cachedReadTokens: 2, totalTokens: 11 })
  f.opt().onPromptAnswer!({ inputTokens: 7, outputTokens: 0, totalTokens: 7 })
  expect(f.recordUsageEvent).toHaveBeenCalledTimes(2)
  expect(f.recordUsageEvent).toHaveBeenCalledWith(
    expect.objectContaining({
      engineId: 'antigravity',
      accountKey: 'antigravity:google:native',
      sessionId: ROOT,
      parentRoutingId: 'origin',
      origin: 'dispatch',
      engineCostUsd: null,
      tokens: expect.objectContaining({ input: 5, output: 4, cacheRead: 2 })
    })
  )
  expect(f.clears).not.toHaveBeenCalled()
  expect(h.handBack('report', 'hand-1').isError).toBeFalsy()
  f.opt().onTurnEnd!('end_turn')
  expect((await run).text).toContain('report')
  expect(f.clears).toHaveBeenCalled()
  expect(h.active()).toBe(false)
  expect(h.handBack('late', 'hand-2').isError).toBe(true)
  expect(existsSync(dir)).toBe(true)
  catalog.names = ['later']
  f.exit(Promise.resolve())
  const next = f.launch(ROOT)
  expect(f.start).toHaveBeenCalledTimes(1)
  exit()
  await f.ready(2)
  expect(f.start.mock.calls[1]).toEqual([ROOT, MODEL, dir])
  expect(f.opt().mcp()).toEqual([])
  expect(
    f
      .opt()
      .gateLive({ mode: 'default', agyMode: 'default', agyAuto: false, rootConversationId: ROOT })
      .mcpServers
  ).toContainEqual({ name: 'echo', origin: 'stored' })
  expect(f.dispatcher.stopDispatch('outer', 'origin')).toBe(true)
  await next
  // The user's Stop keeps the conversation; deleting the parent removes it.
  expect(f.ledger.get(row.id)?.state).toBe('stopped')
  expect(existsSync(dir)).toBe(true)
  f.dispatcher.endParent('origin')
  await vi.waitFor(() => expect(f.ledger.get(row.id)?.state).toBe('ended'))
  expect(existsSync(dir)).toBe(false)
  expect(getAgyConversationMeta(ROOT)).toBeUndefined()
})

it('never continues a replacement id or a row missing its fixed MCP list', async () => {
  const f = fixture()
  const run = f.launch()
  await f.ready()
  f.opt().onTurnEnd!('end_turn')
  await run
  const row = f.ledger.rowFor('antigravity', ROOT)!
  f.replace('new-agy-conversation')
  expect(await f.launch(ROOT)).toMatchObject({
    isError: true,
    text: expect.stringContaining('requested conversation')
  })
  expect(f.prompted).toHaveBeenCalledTimes(1)
  expect(f.ledger.get(row.id)?.harnessRef).toBe(ROOT)
  delete f.ledger.rows.get(row.id)!.agyMcpNames
  expect(await f.launch(ROOT)).toMatchObject({
    isError: true,
    text: expect.stringContaining('MCP names')
  })
  expect(f.start).toHaveBeenCalledTimes(2)
})

it('requeues a steer on a fresh runner when hand_back outlasts its settle window', async () => {
  const f = fixture(true)
  f.acceptSteer(false)
  const run = f.launch()
  await f.ready()
  const row = f.ledger.rowFor('antigravity', ROOT)!
  const dir = f.opt().geminiDir
  const message = 'unique follow-up that must reach the next run'
  expect(
    await f.dispatcher.messageXAgent({
      ledgerId: row.id,
      text: message,
      from: { routingId: 'origin', title: 'parent', engine: 'pi' }
    })
  ).toMatchObject({ kind: 'steered' })
  const host = f.opt().hostedDeps!
  if (host.profile !== 'target') throw Error('wrong profile')
  expect(host.handBack('first report', 'report-1').isError).toBeFalsy()
  // No onTurnEnd: agy is still finishing the tool. Let the settle timer dispose it.
  expect((await run).text).toContain('first report')
  await f.ready(3)
  const [[, , firstRunner], [, , steerRunner], [args, , nextRunner]] = f.prompted.mock.calls
  expect(firstRunner.isDisposed).toBe(true)
  expect(steerRunner).toBe(firstRunner)
  expect(nextRunner).not.toBe(firstRunner)
  expect(f.start.mock.calls[1]).toEqual([ROOT, MODEL, dir])
  expect((args[0] as { text: string }[])[0].text).toContain(message)
  const nextHost = f.opt().hostedDeps!
  if (nextHost.profile !== 'target') throw Error('wrong profile')
  expect(nextHost.handBack('follow-up completed', 'report-2').isError).toBeFalsy()
  f.opt().onTurnEnd!('end_turn')
  await vi.waitFor(() => expect(f.dispatcher.inFlightCount).toBe(0))
  expect(f.ledger.get(row.id)?.state).toBe('idle')
  expect(f.prompted).toHaveBeenCalledTimes(3)
})

it('finishes a dropped prompt without a callback or timeout', async () => {
  const f = fixture()
  f.dropPrompt()
  expect(await f.launch()).toMatchObject({
    isError: true,
    text: expect.stringContaining('did not accept the prompt')
  })
  expect(f.dispatcher.inFlightCount).toBe(0)
})

it('rejects a resume with a model mismatch and never prompts the replacement', async () => {
  const f = fixture(),
    run = f.launch()
  await f.ready()
  f.opt().onTurnEnd!('end_turn')
  await run
  f.model('some-other-model')
  expect(await f.launch(ROOT)).toMatchObject({
    isError: true,
    text: expect.stringContaining('did not confirm the requested model')
  })
  expect(f.prompted).toHaveBeenCalledTimes(1)
})

it.each(['auto', 'full'])(
  'rejects an unexpected %s mode report when parent is not in auto and disposes',
  async (mode) => {
    const f = fixture(false, { autonomyMode: 'default' }),
      run = f.launch()
    await f.ready()
    f.opt().onMode!(mode)
    expect(await run).toMatchObject({
      isError: true,
      text: expect.stringContaining('Unexpected auto mode')
    })
    expect(f.dispose).toHaveBeenCalled()
  }
)

it('degrades gracefully to default when parent is in auto/full but agy does not offer auto', async () => {
  const f = fixture(false, { autonomyMode: 'full', autoAvailable: false }),
    run = f.launch()
  await f.ready()
  expect(f.opt().mode!()).toBe('auto')
  f.opt().onTurnEnd!('end_turn')
  const out = await run
  expect(out.isError).toBeFalsy()
})

it('does not add DISPATCH_PROMPT_PREAMBLE on session_message continuations', async () => {
  const f = fixture(false, { autonomyMode: 'full' }),
    first = f.launch()
  await f.ready()
  f.opt().onTurnEnd!('end_turn')
  await first
  const msg = f.dispatcher.dispatch(
    { engine: 'antigravity', sessionId: ROOT, prompt: 'Follow up', message: { runIndex: 2 } },
    f.ctx
  )
  await f.ready(2)
  expect(f.prompted.mock.calls[1][0][0]).toEqual([{ type: 'text', text: 'Follow up' }])
  f.opt().onTurnEnd!('end_turn')
  expect((await msg).isError).toBeFalsy()
})

it('permanently closes a row whose resume folder is missing', async () => {
  const f = fixture(),
    run = f.launch()
  await f.ready()
  f.opt().onTurnEnd!('end_turn')
  await run
  rmSync(f.opt().geminiDir!, { recursive: true })
  expect(await f.launch(ROOT)).toMatchObject({
    isError: true,
    text: expect.stringContaining('Start a new X-Agent')
  })
  expect(f.ledger.rowFor('antigravity', ROOT)?.state).toBe('ended')
  expect((await f.launch(ROOT)).isError).toBe(true)
  expect(f.start).toHaveBeenCalledTimes(1)
})

it('warns about a cost cap when the answer omits usage; does not write invented tokens', async () => {
  const f = fixture(),
    run = f.launch()
  await f.ready()
  f.opt().onPromptAnswer!(undefined)
  f.opt().onTurnEnd!('end_turn')
  expect((await run).text).toContain('cost cap cannot count this turn')
  expect(f.recordUsageEvent).not.toHaveBeenCalled()
})

it.each(['foreign', 'unreadable'])(
  'parent deletion retains an agy folder whose ownership is %s',
  async (owner) => {
    const f = fixture(),
      run = f.launch()
    await f.ready()
    f.opt().onTurnEnd!('end_turn')
    await run
    const row = f.ledger.rowFor('antigravity', ROOT)!,
      dir = f.opt().geminiDir!
    vi.spyOn(f.ledger, 'ownedByOtherLiveInstance').mockImplementation(() => {
      if (owner === 'foreign') return true
      throw Error('locked')
    })
    f.dispatcher.endParent('origin')
    await new Promise((resolve) => setTimeout(resolve, 20))
    // Not `ended`: the folder is still there, and the next start's sweep looks at it again.
    expect(f.ledger.get(row.id)?.state).toBe('stopped')
    expect(existsSync(dir)).toBe(true)
  }
)

it('keeps the folder past the exit deadline, then reclaims it on confirmed exit', async () => {
  const f = fixture()
  let signalExit!: () => void
  f.exit(
    new Promise((resolve) => {
      signalExit = resolve
    })
  )
  const run = f.launch()
  await f.ready()
  const dir = f.opt().geminiDir!
  vi.useFakeTimers()
  try {
    f.dispatcher.endParent('origin')
    await run
    await vi.advanceTimersByTimeAsync(10_001)
    expect(existsSync(dir)).toBe(true)
    expect(f.ledger.rowFor('antigravity', ROOT)?.state).toBe('stopped')
  } finally {
    vi.useRealTimers()
  }
  signalExit()
  await vi.waitFor(() => expect(existsSync(dir)).toBe(false))
  await vi.waitFor(() => expect(f.ledger.rowFor('antigravity', ROOT)?.state).toBe('ended'))
})

it('rolls a failed insert back after confirmed exit, never before', async () => {
  const f = fixture()
  let exit!: () => void
  f.exit(
    new Promise((r) => {
      exit = r
    })
  )
  vi.spyOn(f.ledger, 'create').mockImplementation(() => {
    throw Error('insert failed')
  })
  const run = f.launch()
  await vi.waitFor(() => expect(f.dispose).toHaveBeenCalled())
  const dir = f.opt().geminiDir!
  expect(existsSync(dir)).toBe(true)
  exit()
  expect(await run).toMatchObject({ isError: true, text: expect.stringContaining('insert failed') })
  expect(readdirSync(path.dirname(dir))).toEqual([])
  expect(f.prompted).not.toHaveBeenCalled()
})

it('asks the runner for a non-wake steer tied to this run; held frames cannot outlive the run', async () => {
  const f = fixture()
  const run = f.launch()
  await f.ready()
  const row = f.ledger.rowFor('antigravity', ROOT)!
  const pending = f.ask()
  expect(f.opt().cardsOpen!()).toBe(true)
  const steer = await f.dispatcher.messageXAgent({
    ledgerId: row.id,
    text: 'followup',
    from: { routingId: 'origin', engine: 'pi', title: 'parent' }
  })
  expect(steer.kind).toBe('steered')
  const opts = f.prompted.mock.calls[1][0][2]
  expect(opts.nonWake).toBe(true)
  expect(opts.active()).toBe(true)
  f.dispatcher.resolveApproval(f.card().requestId, 'deny')
  await pending
  f.opt().onTurnEnd!('end_turn')
  await run
  expect(opts.active()).toBe(false)
})
