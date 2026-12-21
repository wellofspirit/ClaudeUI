/**
 * @vitest-environment node
 *
 * The Antigravity session over a scripted `agy acp` (S1's in-memory fake agent, no process):
 * the new and resume handshakes, mode / model / effort (auto only when agy offers it), a full
 * turn, stop with an open approval card, the approval answers, queue forwarding at a tool
 * boundary (agy's early `end_turn` is not a turn end), a lost process, a sign-in agy needs, a
 * session agy no longer has, and the fence after dispose. Frame shapes follow agy 1.5.22
 * captures with synthetic values.
 */
import { AGY_HOOK_ENV, AGY_NO_CWD_IN_PATH_ENV } from '../agy-hook-source'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { join, resolve } from 'node:path'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { harnessManifest } from '../../harness/manifests'

const emitEvent = vi.hoisted(() => vi.fn())
const logger = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  isEnabled: vi.fn(() => false)
}))
vi.mock('../../services/sync-host', () => ({
  emitEvent,
  addExtraSink: vi.fn(),
  removeExtraSink: vi.fn(),
  extraSinks: () => new Set()
}))
const s8 = vi.hoisted(() => ({
  globals: vi.fn<() => string[]>(() => []),
  collect: vi.fn<typeof import('../agy-mcp-bridge').collectClaudeMcpForAgy>(() => ({
    names: [],
    servers: [],
    skipped: [],
    globalCollisions: []
  })),
  meta: vi.fn<typeof import('../../services/db').getAgyConversationMeta>(() => undefined),
  union: vi.fn(),
  increment: vi.fn(),
  record: vi.fn(),
  rehold: vi.fn(),
  captureHost:
    vi.fn<
      (
        deps: import('../agy-hosted-tools').AgyHostedDeps,
        security: import('../agy-hosted-tools').AgyHostedSecurity
      ) => void
    >(),
  entry: { name: 'claudeui', command: 'fake', args: [], env: [] },
  close: vi.fn(async () => {}),
  hostStarting: vi.fn(async () => {}),
  ready: false,
  dispatchAvailable: false,
  skills: vi.fn<typeof import('../../services/claude-skill-catalog').resolveClaudeSkillCatalog>(
    () => ({ entries: [], skipped: [] })
  ),
  sessionsEnabled: false,
  gate: vi.fn(() => ({ behavior: 'ask' })),
  readInvoke: vi.fn(async () => 'call_spawn')
}))
vi.mock('../../services/db', () => ({
  dispatchedCostsByRouting: () => [],
  getAgyConversationMeta: s8.meta,
  unionAgyMcpNames: s8.union,
  incrementAgyTokenTotals: s8.increment
}))
vi.mock('../agy-brain', () => ({ readAgyChildInvokeId: s8.readInvoke }))
vi.mock('../agy-mcp-config', async (original) => ({
  ...(await original<typeof import('../agy-mcp-config')>()),
  readAgyGlobalMcpNames: s8.globals
}))
vi.mock('../agy-mcp-bridge', () => ({ collectClaudeMcpForAgy: s8.collect }))
vi.mock('../agy-hosted-host', () => ({
  startAgyHostedHost: async (...args: Parameters<typeof s8.captureHost>) => {
    s8.captureHost(...args)
    await s8.hostStarting()
    return {
      entry: s8.entry,
      get ready() {
        return s8.ready
      },
      close: s8.close
    }
  }
}))
vi.mock('../../services/session-delivery', () => ({
  reholdNonUserItem: s8.rehold,
  HELD_INBOX_CAP: 100
}))
vi.mock('../../services/usage-recorder', () => ({ recordUsageEvent: s8.record }))
vi.mock('../../services/claude-skill-catalog', async (original) => ({
  ...(await original<typeof import('../../services/claude-skill-catalog')>()),
  resolveClaudeSkillCatalog: s8.skills
}))
vi.mock('../../services/cross-engine-dispatcher', () => ({
  crossEngineDispatchAvailable: () => s8.dispatchAvailable,
  crossEngineDispatcher: { dispatch: vi.fn() }
}))
vi.mock('../../services/session-tools', () => ({
  sessionToolsAvailable: () => s8.sessionsEnabled,
  sessionToolsGate: s8.gate,
  runSessionTool: vi.fn()
}))
import { voicePackPlatformKey } from '../../../shared/voice-pack'
vi.mock('../../services/logger', () => ({ logger }))
vi.mock('../../harness/resolve', async (original) => ({
  ...(await original<typeof import('../../harness/resolve')>()),
  harnessUnavailableMessage: () => 'Antigravity was not found',
  resolveHarness: vi.fn(),
  harnessAvailable: vi.fn(() => false)
}))
/**
 * The model catalog (S6 Part E) and the account state (Part D) the session feeds and reads: cold
 * unless a spec fills `catalog.levels` (agy model id → its thinking levels).
 */
const catalog = vi.hoisted(() => ({
  levels: new Map<string, string[]>(),
  noteAgyCatalogFromSession: vi.fn(),
  resolveAgySpawnModel: vi.fn(async (model?: string) => model)
}))
vi.mock('../model-discovery', () => ({
  peekAgyTier: () => null,
  peekAgyModels: () => [{ models: [{ value: 'anthropic/claude-sonnet-5-5' }] }],
  agyEffortLevels: (modelId: string) => catalog.levels.get(modelId) ?? null,
  noteAgyCatalogFromSession: catalog.noteAgyCatalogFromSession,
  resolveAgySpawnModel: catalog.resolveAgySpawnModel
}))
const account = vi.hoisted(() => ({
  noteAgySignedIn: vi.fn(),
  noteAgySignedOut: vi.fn(),
  noteAgyAuthMethods: vi.fn()
}))
vi.mock('../agy-probe', () => account)
/** The level each session records for a reopen (`session_meta.effort`), by routing id. */
const recordEffort = vi.hoisted(() => vi.fn<(routingId: string, effort: string | null) => void>())

import {
  AGY_AUTO_UNAVAILABLE,
  AGY_CONVERSATION_GONE,
  agyTripMessage,
  AntigravitySession
} from '../AntigravitySession'
import { antigravitySpawnPrep } from '../antigravity-spawn-prep'
import {
  agyModeFor,
  agyModelId,
  agyModelValue,
  agyVendorFor,
  permissionModeForAgyMode,
  stricterPermissionMode
} from '../agy-session-config'
import {
  connect as connectFake,
  FakeChild,
  tick,
  type FakeAgent
} from '../../acp/__tests__/fake-agent'
import type { AcpConnection } from '../../acp/AcpConnection'
import { argsHash, AgyHostedRecords } from '../agy-hosted-records'
import type { AgyGateOptions, AgySessionGate } from '../agy-gate'
import { decideAgyPreTool, type AgyCardInfo } from '../agy-gate-verdict'
import { PLAN_MODE_DENY_REASON_NO_EXIT_TOOL } from '../../pi/permission-engine'
import { ANTIGRAVITY_DEFAULT_MODEL } from '../../../shared/engine-meta'
import type { EngineSpawnOptions } from '../../providers/ISession'

const AGY_TESTED = harnessManifest('antigravity').tested
const WS = '/workspace/demo'
const SID = '2bcc376d-0000-4000-8000-000000000001'

const INIT = {
  protocolVersion: 1,
  agentCapabilities: {
    loadSession: true,
    promptCapabilities: { image: true, audio: false, embeddedContext: true },
    sessionCapabilities: { resume: {}, close: {}, load: {}, list: {} }
  },
  agentInfo: { name: 'Antigravity ACP Server', version: AGY_TESTED },
  authMethods: [{ id: 'oauth-personal', name: 'Log in with Google' }]
}

const ALL_MODES = ['default', 'accept-edits', 'auto', 'plan']
const NO_AUTO = ['default', 'accept-edits', 'plan']

function configOptions(model: string, effort: string): object[] {
  return [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: model,
      options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }]
    },
    {
      id: 'thought_level',
      name: 'Thinking',
      category: 'thought_level',
      type: 'select',
      currentValue: effort,
      options: [{ value: 'low', name: 'Low' }]
    }
  ]
}

const AGY_OPTIONS = [
  { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
  { optionId: 'deny', name: 'Deny', kind: 'reject_once' }
]

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

/**
 * A gate that has seen every call and lets every card through as an ordinary ask: these specs are
 * about the session's ACP handling; the gate's own wiring has its block below.
 */
class FakeGate implements AgySessionGate {
  readonly records = new AgyHostedRecords()
  approveHosted(id: string) {
    return this.records.approve(id)
  }
  active = false
  started = 0
  disposed = 0
  stopping = false
  armed = false
  seen = (_id: string) => true
  card: (toolCall: unknown) => AgyCardInfo | undefined = () => ({
    decision: 'force_ask',
    ours: false,
    facts: []
  })
  holds = true
  problem: string | undefined = undefined
  /** The session's "allow for this session" set, as the gate reads it. */
  get allows(): string[] {
    return [...this.opts.sessionAllows]
  }
  readonly events: unknown[] = []
  constructor(readonly opts: AgyGateOptions) {}
  async start() {
    this.started++
    this.active = true
    return { args: [], env: { [AGY_HOOK_ENV.hook]: '/hook.cjs' } }
  }
  verify() {
    return this.problem
  }
  arm() {
    this.armed = true
  }
  setStopping(stopping: boolean) {
    this.stopping = stopping
  }
  toolEvent(event: unknown) {
    this.events.push(event)
  }
  permissionRequested(id: string) {
    return this.seen(id)
  }
  cardFor(toolCall: unknown) {
    return this.card(toolCall)
  }
  factsHold() {
    return this.holds
  }
  dispose() {
    this.disposed++
    this.active = false
  }
}

interface Harness {
  session: AntigravitySession
  /** The gates the session created, one per spawn. */
  gates: FakeGate[]
  /** The agent of the `index`-th spawn, once the session has spawned (connected) it. */
  agent: (index?: number) => Promise<FakeAgent>
  child: FakeChild | null
}

const live: Array<{ conn: AcpConnection; agent: FakeAgent }> = []

function makeSession(
  opts: EngineSpawnOptions = {},
  { child = null, locate = true }: { child?: FakeChild | null; locate?: boolean } = {}
): Harness {
  const agents: FakeAgent[] = []
  const waiters: Array<() => void> = []
  const gates: FakeGate[] = []
  const session = new AntigravitySession('rid', null, WS, opts, {
    recordEffort,
    locate: () =>
      locate ? { launch: { command: '/opt/agy', args: [] }, version: AGY_TESTED } : null,
    createGate: (gateOpts) => {
      const gate = new FakeGate(gateOpts)
      gates.push(gate)
      return gate
    },
    connect: async (launch, spawnOpts) => {
      expect(launch.command).toBe('/opt/agy')
      expect(spawnOpts).toEqual({
        args: ['acp', '--disable-telemetry'],
        cwd: WS,
        env: {
          [AGY_HOOK_ENV.hook]: '/hook.cjs',
          // Every agy spawn on Windows (R1).
          ...(process.platform === 'win32' ? { [AGY_NO_CWD_IN_PATH_ENV]: '1' } : {})
        },
        detached: true
      })
      const made = connectFake(agents.length === 0 ? (child ?? undefined) : undefined)
      live.push(made)
      agents.push(made.agent)
      for (const wake of waiters.splice(0)) wake()
      return made.conn
    }
  })
  return {
    session,
    gates,
    agent: async (index = 0) => {
      while (agents.length <= index) await new Promise<void>((resolve) => waiters.push(resolve))
      return agents[index]
    },
    child
  }
}

afterEach(async () => {
  for (const { conn, agent } of live.splice(0)) {
    agent.end()
    await conn.dispose(0)
  }
})

beforeEach(() => {
  emitEvent.mockClear()
  s8.close.mockClear()
  s8.captureHost.mockClear()
  s8.meta.mockReset()
  s8.collect.mockClear()
  s8.union.mockClear()
  s8.increment.mockClear()
  s8.record.mockClear()
  s8.dispatchAvailable = false
  s8.sessionsEnabled = false
  s8.ready = false
  recordEffort.mockReset()
  for (const fn of Object.values(logger)) fn.mockClear()
  catalog.levels.clear()
  catalog.noteAgyCatalogFromSession.mockClear()
  catalog.resolveAgySpawnModel.mockClear()
  for (const fn of Object.values(account)) fn.mockClear()
})

/** Let stream deliveries and promise chains run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 6; i++) await tick()
}

async function expectRequest(agent: FakeAgent, method: string): Promise<Record<string, any>> {
  const frame = await agent.next()
  expect(frame.method).toBe(method)
  return frame
}

function reply(agent: FakeAgent, frame: Record<string, any>, result: unknown): void {
  agent.send({ jsonrpc: '2.0', id: frame.id, result })
}

function replyError(
  agent: FakeAgent,
  frame: Record<string, any>,
  code: number,
  message: string
): void {
  agent.send({ jsonrpc: '2.0', id: frame.id, error: { code, message } })
}

function update(agent: FakeAgent, body: object, sessionId = SID): void {
  agent.send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: body } })
}

/**
 * Answer the handshake: initialize, session/new (or resume), set_mode, then each
 * set_config_option the session sends (it sends one per selected option).
 */
async function handshake(
  agent: FakeAgent,
  {
    resume = false,
    modes = ALL_MODES,
    configs = 0,
    reported = { model: 'gemini-4-neon', effort: 'high' }
  }: {
    resume?: boolean
    modes?: string[]
    configs?: number
    reported?: { model: string; effort: string }
  } = {}
): Promise<Record<string, any>[]> {
  const frames: Record<string, any>[] = []
  const init = await expectRequest(agent, 'initialize')
  reply(agent, init, INIT)
  const start = await expectRequest(agent, resume ? 'session/resume' : 'session/new')
  frames.push(start)
  reply(agent, start, {
    ...(resume ? {} : { sessionId: SID }),
    modes: { currentModeId: 'default', availableModes: modes.map((id) => ({ id, name: id })) },
    configOptions: configOptions(reported.model, reported.effort)
  })
  const setMode = await expectRequest(agent, 'session/set_mode')
  frames.push(setMode)
  reply(agent, setMode, {})
  let current = { ...reported }
  for (let i = 0; i < configs; i++) {
    const set = await expectRequest(agent, 'session/set_config_option')
    frames.push(set)
    current =
      set.params.configId === 'model'
        ? { ...current, model: set.params.value }
        : { ...current, effort: set.params.value }
    reply(agent, set, { configOptions: configOptions(current.model, current.effort) })
  }
  return frames
}

/** Start a turn and answer the handshake; resolves with the turn's session/prompt frame. */
async function startTurn(
  h: Harness,
  text = 'hello',
  shake: Parameters<typeof handshake>[1] = {}
): Promise<{ agent: FakeAgent; prompt: Record<string, any>; frames: Record<string, any>[] }> {
  const running = h.session.run(text)
  const agent = await h.agent()
  const frames = await handshake(agent, shake)
  await running
  const prompt = await expectRequest(agent, 'session/prompt')
  return { agent, prompt, frames }
}

/** The `[channel, payload]` pairs the session sent, routing id checked. */
function sent(): [string, any][] {
  return emitEvent.mock.calls.map(([channel, args]) => {
    expect((args as unknown[])[0]).toBe('rid')
    return [channel as string, (args as unknown[])[1]]
  })
}

const channels = (): string[] => sent().map(([channel]) => channel)
const of = (channel: string): any[] =>
  sent()
    .filter(([c]) => c === channel)
    .map(([, payload]) => payload)
const states = (): string[] => of('session:status').map((s) => s.state)

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('agy session config', () => {
  it('maps ClaudeUI modes onto agy’s, and auto only when agy offers it (ADR-125)', () => {
    expect(agyModeFor('default', ALL_MODES)).toEqual({
      modeId: 'default',
      permissionMode: 'default',
      degraded: false
    })
    // acceptEdits runs agy in its default mode; the gate supplies the accept-edits semantics.
    expect(agyModeFor('acceptEdits', NO_AUTO)).toEqual({
      modeId: 'default',
      permissionMode: 'acceptEdits',
      degraded: false
    })
    expect(agyModeFor('plan', NO_AUTO).modeId).toBe('plan')
    expect(agyModeFor('auto', ALL_MODES)).toEqual({
      modeId: 'auto',
      permissionMode: 'auto',
      degraded: false
    })
    expect(agyModeFor('auto', NO_AUTO)).toEqual({
      modeId: 'default',
      permissionMode: 'default',
      degraded: true
    })
    expect(agyModeFor('bypassPermissions', ALL_MODES).modeId).toBe('default')
    expect(permissionModeForAgyMode('default')).toBe('default')
    expect(permissionModeForAgyMode('accept-edits')).toBeNull()
    expect(permissionModeForAgyMode('yolo')).toBeNull()
  })

  it('orders modes by strictness for the gate: plan, Ask, acceptEdits, auto (R1)', () => {
    expect(stricterPermissionMode('acceptEdits', 'plan')).toBe('plan')
    expect(stricterPermissionMode('acceptEdits', 'default')).toBe('default')
    expect(stricterPermissionMode('default', 'auto')).toBe('default')
    expect(stricterPermissionMode('auto', 'auto')).toBe('auto')
    expect(stricterPermissionMode('auto', 'acceptEdits')).toBe('acceptEdits')
    // Anything unknown counts as Ask.
    expect(stricterPermissionMode('acceptEdits', 'yolo')).toBe('yolo')
    expect(stricterPermissionMode('plan', 'yolo')).toBe('plan')
  })

  it('names vendors and model values from agy’s model ids', () => {
    expect(agyVendorFor('gemini-4-neon')).toBe('google')
    expect(agyVendorFor('gemini-pro-orchestrator')).toBe('google')
    expect(agyVendorFor('claude-sonnet-5-5')).toBe('anthropic')
    expect(agyModelValue('claude-opus-5-5')).toBe('anthropic/claude-opus-5-5')
    expect(agyModelId('google/gemini-4-carbon')).toBe('gemini-4-carbon')
    expect(agyModelId('gemini-4-carbon')).toBe('gemini-4-carbon')
  })
})

describe('AntigravitySession — identity', () => {
  it('claims approvals, queue/steer, plan and three autonomy modes; full only with agy’s auto', () => {
    const { session } = makeSession()
    expect(session.engineId).toBe('antigravity')
    const caps = session.capabilities
    expect(caps).toMatchObject({
      interactiveApprovals: true,
      queue: true,
      steer: true,
      plan: true,
      voice: voicePackPlatformKey() !== null,
      hostedMcp: true,
      subagents: true,
      fork: false,
      slashCommands: true,
      skills: true,
      crossEngineDispatch: false
    })
    expect(caps.autonomyModes).toEqual(['plan', 'ask', 'autoEdit'])
    expect(caps.reasoning.effort?.levels).toEqual(['low', 'medium', 'high', 'xhigh'])
    expect(session.willQueue).toBe(false)
    expect(session.isEngineLive()).toBe(false)
    expect(session.status).toMatchObject({
      state: 'idle',
      sessionId: null,
      engineId: 'antigravity'
    })
    expect(session.status.model).toEqual({
      engineId: 'antigravity',
      vendorId: 'google',
      modelId: ANTIGRAVITY_DEFAULT_MODEL.slice('google/'.length)
    })
  })

  it('takes a model change before the spawn without a word', async () => {
    const { session } = makeSession()
    await session.applyConfig({ model: 'anthropic/claude-sonnet-5-5', effort: 'high' })
    expect(session.status.model).toMatchObject({
      vendorId: 'anthropic',
      modelId: 'claude-sonnet-5-5'
    })
    expect(emitEvent).not.toHaveBeenCalled()
  })
})

describe('AntigravitySession — S8 live bindings', () => {
  const child = 'bbcc376d-0000-4000-8000-000000000002'
  const busy = `Can't add this prompt to session ${SID}: the running prompt is waiting for a permission or question answer; answer it or send session/cancel, then send this prompt again`
  const item = {
    origin: 'dispatch-result' as const,
    from: { key: 'agent', title: 'Agent' },
    text: 'report',
    wake: false
  }
  function ask(agent: FakeAgent, id = 'call_4') {
    agent.send({
      jsonrpc: '2.0',
      id: 'approval',
      method: 'session/request_permission',
      params: {
        sessionId: SID,
        toolCall: { toolCallId: id, name: 'mcp_claudeui_render_mermaid', rawInput: {} },
        options: AGY_OPTIONS
      }
    })
  }
  it.each([true, false])(
    'passes the exact catalog and hosted entry and records only passed names (resume=%s)',
    async (resume) => {
      s8.dispatchAvailable = true
      s8.sessionsEnabled = true
      const server = { name: 'passed', command: 'cmd', args: [], env: [] }
      s8.collect.mockReturnValueOnce({
        servers: [server],
        names: ['passed'],
        skipped: [{ name: 'collision', reason: 'global name' }],
        globalCollisions: ['collision']
      })
      s8.globals.mockReturnValueOnce(['collision', 'global'])
      s8.meta.mockReturnValue({
        mcpNames: ['old'],
        totals: { input: 9, output: 0, thought: 0, cacheRead: 0, cacheWrite: 0 }
      })
      s8.skills.mockReturnValueOnce({
        skipped: [],
        entries: [
          {
            name: 'sketch',
            file: '/skills/sketch/SKILL.md',
            source: 'user',
            kind: 'skill',
            claudeOnly: [],
            body: 'DRAW $ARGUMENTS',
            argumentNames: [],
            description: 'draw a diagram',
            modelInvocable: true,
            userInvocable: true
          }
        ]
      })
      const h = makeSession(resume ? { resumeSessionId: SID } : {})
      const { frames, prompt } = await startTurn(h, '/sketch a', { resume })
      expect(frames[0].params.mcpServers).toEqual([server, s8.entry])
      expect(prompt.params.prompt[0].text).toContain('DRAW a')
      expect(of('session:slash-commands').flat()).toContainEqual(
        expect.objectContaining({ name: '/sketch' })
      )
      expect(frames[0].params._meta.antigravity.eagerMcpServers).toEqual([server.name, 'claudeui'])
      if (resume) expect(frames[0].params._meta.antigravity.systemPrompt).toBeUndefined()
      else {
        const append = frames[0].params._meta.antigravity.systemPrompt.append
        expect(append).toContain('/skills/sketch/SKILL.md')
        expect(append).toContain('mcp_claudeui_session_')
      }
      expect(h.session.capabilities.crossEngineDispatch).toBe(true)
      const [deps, security] = s8.captureHost.mock.calls.at(-1)!
      expect(deps).toMatchObject({
        profile: 'session',
        dispatch: expect.any(Function),
        sessionTools: expect.any(Function)
      })
      expect(security.records).toBe(h.gates[0].records)
      expect(security.rootConversationId()).toBe(SID)
      expect(s8.collect).toHaveBeenCalledWith(WS, { globalNames: ['collision', 'global'] })
      expect(s8.union).toHaveBeenCalledWith(SID, ['passed'])
      expect(h.session.tokenTotals.input).toBe(9)
      const live = h.gates[0].opts.live
      expect(live().mcpServers).toEqual([
        { name: 'collision', origin: 'agy' },
        { name: 'global', origin: 'agy' },
        { name: 'passed', origin: 'claudeui' },
        { name: 'collision', origin: 'claudeui' },
        { name: 'old', origin: 'stored' },
        { name: 'claudeui', origin: 'hosted' }
      ])
      expect(live().hostedReady).toBe(false)
      s8.ready = true
      expect(live().hostedReady).toBe(true)
      live().sessionToolsGate!('session_list', {})
      expect(s8.gate).toHaveBeenCalledWith(
        { routingId: 'rid', engine: 'antigravity', cwd: WS, permissionMode: 'default' },
        'session_list',
        {},
        {}
      )
      expect(of('session:warning').join(' ')).toContain('collision: global name')
      h.session.cancel()
      expect(s8.close).toHaveBeenCalled()
    }
  )
  it.each(['trip', 'crash'] as const)(
    'closes the hosted server at %s and nulls the grant root',
    async (reason) => {
      const proc = new FakeChild(),
        h = makeSession({}, { child: proc })
      const { agent } = await startTurn(h)
      const security = s8.captureHost.mock.calls.at(-1)![1]
      expect(security.rootConversationId()).toBe(SID)
      if (reason === 'trip') h.gates[0].opts.onTrip('test trip')
      else {
        agent.end()
        proc.exit(1)
      }
      await vi.waitFor(() => expect(s8.close).toHaveBeenCalledOnce())
      expect(security.rootConversationId()).toBeNull()
    }
  )
  it('never binds an idle, stopping or old host to the next process', async () => {
    const h = makeSession()
    const { agent, prompt } = await startTurn(h)
    const root = s8.captureHost.mock.calls.at(-1)![1].rootConversationId
    await h.session.interrupt()
    expect(root()).toBeNull()
    reply(agent, prompt, { stopReason: 'cancelled' })
    await settle()
    expect(root()).toBeNull()
    h.session.cancel()
    const run = h.session.run('again')
    const next = await h.agent(1)
    await handshake(next, { resume: true })
    await run
    expect(root()).toBeNull()
    expect(s8.captureHost.mock.calls.at(-1)![1].rootConversationId()).toBe(SID)
  })
  it('closes a hosted server whose async start was superseded', async () => {
    let release!: () => void
    s8.hostStarting.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve
        })
    )
    const h = makeSession()
    const run = h.session.run('go')
    await settle()
    expect(s8.captureHost).toHaveBeenCalledOnce()
    h.session.cancel()
    release()
    await run
    await settle()
    expect(s8.close).toHaveBeenCalledOnce()
    expect(s8.captureHost.mock.calls[0][1].rootConversationId()).toBeNull()
  })
  it('closes the hosted server on handshake failure', async () => {
    const h = makeSession()
    const run = h.session.run('go')
    const agent = await h.agent()
    replyError(agent, await expectRequest(agent, 'initialize'), -32603, 'handshake failed')
    await run
    await settle()
    expect(s8.close).toHaveBeenCalledOnce()
  })
  it('does not prompt or arm the gate if stored MCP names cannot be loaded', async () => {
    s8.meta.mockImplementationOnce(() => {
      throw new Error('bad metadata')
    })
    const h = makeSession({ resumeSessionId: SID })
    await h.session.run('x')
    expect(h.gates).toHaveLength(0)
    expect(of('session:error').at(-1)).toContain('bad metadata')
    expect(s8.union).not.toHaveBeenCalled()
  })
  it('approves a live hosted card, revokes a rejected one; steer answers do not clear turn grants', async () => {
    const h = makeSession(),
      { agent, prompt } = await startTurn(h)
    const gate = h.gates[0]
    gate.card = () => ({ facts: [], ours: true, decision: 'force_ask' })
    const approve = vi.spyOn(gate, 'approveHosted')
    const rec = (id: string) =>
      gate.records.note({
        id,
        conversationId: SID,
        bare: 'render_mermaid',
        argsHash: argsHash({}),
        decision: 'force_ask',
        stepIdx: 1
      })
    rec('call_4')
    update(agent, {
      sessionUpdate: 'tool_call',
      toolCallId: 'call_4',
      name: 'mcp_claudeui_render_mermaid',
      rawInput: {},
      status: 'pending'
    })
    ask(agent)
    await settle()
    const card = of('session:approval-request').at(-1)
    expect(card.ours).toBe(true)
    h.session.resolveApproval(card.requestId, 'allow')
    // The grant is already usable by the handler as soon as ACP receives allow_once.
    expect(approve).toHaveBeenCalledWith('call_4')
    await agent.next()
    const { records, acp } = s8.captureHost.mock.calls.at(-1)![1]
    await expect(
      records.consume(
        { conversationId: SID, stepIdx: 1, bare: 'render_mermaid', argsHash: argsHash({}) },
        acp
      )
    ).resolves.toEqual({ toolCallId: 'call_4' })
    rec('call_5')
    ask(agent, 'call_5')
    await settle()
    h.session.resolveApproval(of('session:approval-request').at(-1).requestId, 'deny')
    await agent.next()
    expect(gate.records.has('call_5')).toBe(false)
    await h.session.run('steer')
    const steer = await expectRequest(agent, 'session/prompt')
    reply(agent, prompt, { stopReason: 'end_turn' })
    await settle()
    expect(gate.records.has('call_4')).toBe(true)
    reply(agent, steer, { stopReason: 'end_turn' })
    await settle()
    expect(gate.records.has('call_4')).toBe(false)
  })
  it('holds a delivery for a card, retries only after an update on question refusal, and renders a note', async () => {
    const h = makeSession(),
      { agent, prompt } = await startTurn(h)
    const live = h.gates[0].opts.live
    ask(agent)
    await settle()
    await expect(h.session.deliverNonUser(item)).resolves.toBe('queued')
    await settle()
    expect(live().nonUserInput).toBe(false)
    expect(agent.received.filter((f) => f.method === 'session/prompt')).toHaveLength(1)
    h.session.resolveApproval(of('session:approval-request').at(-1).requestId, 'deny')
    await agent.next()
    const first = await expectRequest(agent, 'session/prompt')
    expect(live().nonUserInput).toBe(true)
    replyError(agent, first, -32603, busy)
    await settle()
    expect(agent.received.filter((f) => f.method === 'session/prompt')).toHaveLength(2)
    update(agent, { sessionUpdate: 'current_mode_update', currentModeId: 'default' })
    const retry = await expectRequest(agent, 'session/prompt')
    expect(retry.params.prompt).toEqual(first.params.prompt)
    reply(agent, prompt, { stopReason: 'end_turn' })
    reply(agent, retry, { stopReason: 'end_turn' })
    await settle()
    expect(of('session:error')).toEqual([])
    expect(of('session:message').at(-1)).toMatchObject({
      role: 'system',
      content: [{ type: 'context_note' }]
    })
    expect(live().nonUserInput).toBe(true)
    await h.session.run('real user')
    await expectRequest(agent, 'session/prompt')
    expect(live().nonUserInput).toBe(false)
  })
  it('paints the delivery note at steer acceptance before the text it caused, even in the same stdout chunk', async () => {
    const h = makeSession(),
      { agent, prompt } = await startTurn(h)
    const text = (s: string) => ({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: s }
    })
    update(agent, text('earlier'))
    await settle()
    await h.session.deliverNonUser(item)
    await expectRequest(agent, 'session/prompt')
    emitEvent.mockClear()
    agent.raw(
      [
        { jsonrpc: '2.0', id: prompt.id, result: { stopReason: 'end_turn' } },
        {
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: SID, update: text('later') }
        }
      ]
        .map((v) => JSON.stringify(v) + '\n')
        .join('')
    )
    await settle()
    expect(h.session.getMessages().map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'system',
      'assistant'
    ])
    expect(channels().indexOf('session:message')).toBeLessThan(
      channels().indexOf('session:item-open')
    )
  })
  it('preserves every streamed text chunk exactly once across an accepted delivery note', async () => {
    const h = makeSession()
    const { agent, prompt } = await startTurn(h)
    const chunk = (text: string) =>
      update(agent, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
    chunk('one ')
    await h.session.deliverNonUser(item)
    const delivery = await expectRequest(agent, 'session/prompt')
    chunk('two')
    reply(agent, prompt, { stopReason: 'end_turn' })
    chunk('three ')
    chunk('four')
    reply(agent, delivery, { stopReason: 'end_turn' })
    await settle()
    const rows = h.session.getMessages().slice(1)
    expect(rows.map((row) => row.role)).toEqual(['assistant', 'system', 'assistant'])
    expect(rows.filter((row) => row.role === 'assistant').map((row) => row.content)).toEqual([
      [{ type: 'text', text: 'one two' }],
      [{ type: 'text', text: 'three four' }]
    ])
  })
  it('a queued real user prompt resets the delivery ledger on its fresh write, not at the end of its answer', async () => {
    const h = makeSession(),
      { agent, prompt } = await startTurn(h)
    await h.session.deliverNonUser(item)
    const d = await expectRequest(agent, 'session/prompt')
    reply(agent, prompt, { stopReason: 'end_turn' })
    await settle()
    expect(h.session.originLedger.userOriginClean).toBe(false)
    h.session.enqueuePrompt('real user')
    reply(agent, d, { stopReason: 'end_turn' })
    await expectRequest(agent, 'session/prompt')
    expect(h.session.originLedger.userOriginClean).toBe(true)
    expect(h.session.queuedItems).toEqual([])
    expect(h.gates[0].opts.live().nonUserInput).toBe(false)
  })
  it.each(['host-instruction', 'agent-brief'] as const)(
    'sets the no-judge window for a queued %s and updates its ledger on acceptance',
    async (origin) => {
      const h = makeSession(),
        { agent, prompt } = await startTurn(h)
      h.session.originLedger.markAgentCreated()
      h.session.enqueuePrompt('from host', undefined, undefined, origin)
      update(agent, {
        sessionUpdate: 'tool_call',
        toolCallId: 'root',
        name: 'read_file',
        status: 'completed'
      })
      await expectRequest(agent, 'session/prompt')
      expect(h.gates[0].opts.live().nonUserInput).toBe(true)
      reply(agent, prompt, { stopReason: 'end_turn' })
      await settle()
      expect(h.gates[0].opts.live().nonUserInput).toBe(true)
      expect(h.session.originLedger.agentCreated).toBe(true)
      expect(h.session.originLedger.hostInstructionTurn).toBe(origin === 'host-instruction')
      expect(h.session.queuedItems).toEqual([])
    }
  )
  it('does not treat a direct agent-created brief as user consent', async () => {
    const h = makeSession()
    h.session.originLedger.markAgentCreated()
    await startTurn(h)
    expect(h.gates[0].opts.live().nonUserInput).toBe(true)
  })
  it('keeps the restrictive policy for a held user steer after a delivery, clearing it on the actual user send', async () => {
    const h = makeSession(),
      { agent, prompt } = await startTurn(h)
    await h.session.deliverNonUser(item)
    const d = await expectRequest(agent, 'session/prompt')
    reply(agent, prompt, { stopReason: 'end_turn' })
    await settle()
    const sent = h.session.run('real prompt')
    await settle()
    expect(agent.received.filter((f) => f.method === 'session/prompt')).toHaveLength(2)
    expect(h.gates[0].opts.live().nonUserInput).toBe(true)
    reply(agent, d, { stopReason: 'end_turn' })
    await sent
    const actual = await expectRequest(agent, 'session/prompt')
    expect(actual.params.prompt[0].text).toBe('real prompt')
    expect(h.gates[0].opts.live().nonUserInput).toBe(false)
  })
  it.each([false, true])(
    'quietly reholds a non-wake delivery at turn end (open card: %s)',
    async (openCard) => {
      const h = makeSession(),
        { agent, prompt } = await startTurn(h)
      if (openCard) {
        ask(agent)
        await settle()
      }
      const delivered = h.session.deliverNonUser(item)
      if (!openCard) {
        const frame = await expectRequest(agent, 'session/prompt')
        replyError(agent, frame, -32603, busy)
        await settle()
      }
      reply(agent, prompt, { stopReason: 'end_turn' })
      await expect(delivered).resolves.toBe('queued')
      await settle()
      expect(s8.rehold).toHaveBeenCalledWith(h.session, item)
      expect(of('session:warning')).toEqual([])
      expect(agent.received.filter((f) => f.method === 'session/prompt')).toHaveLength(
        openCard ? 1 : 2
      )
    }
  )
  it.each([busy, 'Session is waiting for a permission or question answer. Try later.'])(
    'holds a busy steer despite changed wording and retries it on the next ACP update (%s)',
    async (message) => {
      const h = makeSession(),
        { agent, prompt } = await startTurn(h)
      h.session.enqueuePrompt('go')
      update(agent, {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_x',
        name: 'read_file',
        status: 'completed'
      })
      const frame = await expectRequest(agent, 'session/prompt')
      replyError(agent, frame, -32603, message)
      await settle()
      expect(h.session.queuedItems).toHaveLength(1)
      expect(agent.received.filter((f) => f.method === 'session/prompt')).toHaveLength(2)
      update(agent, { sessionUpdate: 'current_mode_update', currentModeId: 'default' })
      const retry = await expectRequest(agent, 'session/prompt')
      expect(retry.params.prompt).toEqual(frame.params.prompt)
      reply(agent, prompt, { stopReason: 'end_turn' })
      reply(agent, retry, { stopReason: 'end_turn' })
      await settle()
      expect(h.session.queuedItems).toHaveLength(0)
      expect(of('session:error')).toEqual([])
    }
  )
  it('only falls back to the root hook when ACP reported no model and the catalog knows the id', async () => {
    const h = makeSession(),
      { agent, prompt } = await startTurn(h, 'hi', { reported: { model: '', effort: 'low' } })
    h.gates[0].opts.onConversationSeen!(SID, { modelName: 'claude-sonnet-5-5' })
    reply(agent, prompt, { stopReason: 'end_turn', usage: { inputTokens: 1 } })
    await settle()
    expect(s8.record.mock.calls.at(-1)![0].modelId).toBe('claude-sonnet-5-5')
    await h.session.run('again')
    const next = await expectRequest(agent, 'session/prompt')
    h.gates[0].opts.onConversationSeen!(SID, { modelName: 'invented-model' })
    reply(agent, next, { stopReason: 'end_turn', usage: { inputTokens: 1 } })
    await settle()
    expect(s8.record.mock.calls.at(-1)![0].modelId).toBe(h.session.status.model?.modelId)
  })
  it('prefers ACP over even a known root hook model, including every steer answer, not children or empty answers', async () => {
    const h = makeSession(),
      { agent, prompt } = await startTurn(h)
    const tap = h.gates[0].opts.onConversationSeen!
    tap(SID, { modelName: 'claude-sonnet-5-5' })
    tap(child, { modelName: 'wrong' })
    await h.session.run('more')
    const steer = await expectRequest(agent, 'session/prompt')
    const usage = { inputTokens: 5, thoughtTokens: 2, outputTokens: 3 }
    reply(agent, prompt, { stopReason: 'end_turn', usage })
    reply(agent, steer, { stopReason: 'end_turn', usage })
    await settle()
    await h.session.run('cancel')
    reply(agent, await expectRequest(agent, 'session/prompt'), { stopReason: 'cancelled' })
    await settle()
    expect(s8.increment.mock.calls).toEqual(
      Array(2).fill([SID, { input: 5, output: 3, thought: 2, cacheRead: 0, cacheWrite: 0 }])
    )
    expect(s8.record.mock.calls.map(([r]) => r.modelId)).toEqual(Array(2).fill('gemini-4-neon'))
  })
  it('routes buffered child ACP output to its completed root invoke; no child blocks leak into later root snapshots', async () => {
    const h = makeSession(),
      { agent, prompt } = await startTurn(h)
    const gate = h.gates[0].opts
    const childCall = {
      sessionUpdate: 'tool_call',
      toolCallId: child + ':call_1',
      name: 'read_file',
      rawInput: {},
      status: 'completed'
    }
    update(agent, childCall)
    gate.onConversationSeen!(child, {
      conversationId: child,
      rootConversationId: SID,
      toolCall: { name: 'read_file' }
    })
    await settle()
    expect(of('session:subagent-message')).toEqual([])
    update(agent, {
      sessionUpdate: 'tool_call',
      toolCallId: 'call_spawn',
      name: 'invoke_subagent',
      rawInput: { TypeName: 'research' },
      status: 'completed'
    })
    await settle()
    expect(of('session:task-started').at(-1)).toMatchObject({
      taskId: child,
      toolUseId: 'call_spawn'
    })
    expect(of('session:subagent-message')[0]).toMatchObject({
      toolUseId: 'call_spawn',
      message: { content: [{ toolUseId: childCall.toolCallId }] }
    })
    expect(of('session:subagent-tool-result')[0]).toMatchObject({
      toolUseId: 'call_spawn',
      toolResultToolUseId: childCall.toolCallId
    })
    gate.onRecord!('Stop', { rootConversationId: SID, conversationId: child, fullyIdle: true })
    expect(of('session:task-notification').at(-1)).toMatchObject({
      status: 'completed',
      taskId: child
    })
    reply(agent, prompt, { stopReason: 'end_turn' })
    await settle()
    expect(JSON.stringify(h.session.getMessages())).not.toContain(childCall.toolCallId)
  })
})

describe('AntigravitySession — handshake', () => {
  it('a new session: initialize, session/new in the cwd with the hosted entry, then mode, model and effort', async () => {
    const h = makeSession({
      model: 'google/gemini-4-hydrogen',
      effort: 'low',
      permissionMode: 'acceptEdits'
    })
    const { frames, prompt } = await startTurn(h, 'hello', { configs: 2 })
    expect(frames[0].params).toEqual({
      cwd: WS,
      mcpServers: [s8.entry],
      _meta: { antigravity: { eagerMcpServers: ['claudeui'] } }
    })
    expect(s8.captureHost.mock.calls.at(-1)![0]).not.toHaveProperty('dispatch')
    expect(frames[1].params).toEqual({ sessionId: SID, modeId: 'default' })
    expect(frames[2].params).toEqual({
      sessionId: SID,
      configId: 'model',
      value: 'gemini-4-hydrogen'
    })
    expect(frames[3].params).toEqual({ sessionId: SID, configId: 'thought_level', value: 'low' })
    expect(prompt.params).toEqual({ sessionId: SID, prompt: [{ type: 'text', text: 'hello' }] })
    expect(h.session.getSessionId()).toBe(SID)
    expect(h.session.isEngineLive()).toBe(true)
    expect(h.session.status).toMatchObject({ state: 'running', sessionId: SID })
    expect(h.session.status.model).toMatchObject({
      vendorId: 'google',
      modelId: 'gemini-4-hydrogen'
    })
    expect(of('session:permission-mode')).toEqual(['acceptEdits'])
    // agy started at `high`; the selected `low` is what the session reports.
    expect(of('session:config-changed')).toEqual([])
    expect(h.session.agentInfo.authMethods).toEqual(INIT.authMethods)
  })

  it('reports agy’s own model and effort when nothing was selected', async () => {
    const h = makeSession()
    await startTurn(h, 'hi', { reported: { model: 'claude-sonnet-5-5', effort: 'medium' } })
    expect(h.session.status.model).toEqual({
      engineId: 'antigravity',
      vendorId: 'anthropic',
      modelId: 'claude-sonnet-5-5'
    })
    expect(h.session.status.account).toMatchObject({
      engineId: 'antigravity',
      vendorId: 'google',
      authState: 'authenticated'
    })
    expect(of('session:config-changed')).toEqual([{ effort: 'medium' }])
  })

  it('a resumed session: session/resume with its id, then the selection is sent again', async () => {
    const h = makeSession({ resumeSessionId: SID, model: 'google/gemini-4-hydrogen' })
    expect(h.session.getSessionId()).toBe(SID)
    const { frames } = await startTurn(h, 'again', { resume: true, configs: 1 })
    expect(frames[0].params).toEqual({
      sessionId: SID,
      cwd: WS,
      mcpServers: [s8.entry],
      _meta: { antigravity: { eagerMcpServers: ['claudeui'] } }
    })
    expect(frames[2].params).toEqual({
      sessionId: SID,
      configId: 'model',
      value: 'gemini-4-hydrogen'
    })
  })

  it('auto runs as agy’s auto when offered, and the session reports full autonomy', async () => {
    const h = makeSession({ permissionMode: 'auto' })
    const { frames } = await startTurn(h, 'go', { modes: ALL_MODES })
    expect(frames[1].params.modeId).toBe('auto')
    expect(of('session:permission-mode')).toEqual(['auto'])
    expect(h.session.capabilities.autonomyModes).toEqual(['plan', 'ask', 'autoEdit', 'full'])
    expect(of('session:status').at(-1).capabilities.autonomyModes).toContain('full')
  })

  it('auto that agy does not offer runs in default and reports Ask, never ClaudeUI’s judge', async () => {
    const h = makeSession({ permissionMode: 'auto' })
    const { frames } = await startTurn(h, 'go', { modes: NO_AUTO })
    expect(frames[1].params.modeId).toBe('default')
    expect(of('session:permission-mode')).toEqual(['default'])
    expect(of('session:warning')).toEqual([AGY_AUTO_UNAVAILABLE])
    expect(h.session.getAutonomyMode()).toBe('default')
    expect(h.session.capabilities.autonomyModes).not.toContain('full')
  })

  it('logs a later report that disagrees with the selected model (agy’s known bug)', async () => {
    const h = makeSession({ model: 'google/gemini-4-hydrogen' })
    const { agent } = await startTurn(h, 'x', { configs: 1 })
    update(agent, {
      sessionUpdate: 'config_option_update',
      configOptions: configOptions('gemini-4-neon', 'high')
    })
    await settle()
    expect(logger.warn).toHaveBeenCalledWith(
      'AntigravitySession',
      'agy reports model gemini-4-neon, but gemini-4-hydrogen was selected'
    )
    // What agy reports is what the session reports.
    expect(h.session.status.model?.modelId).toBe('gemini-4-neon')
  })

  it('a mode change that lands while agy starts is applied once it has', async () => {
    const h = makeSession({ permissionMode: 'default' })
    const running = h.session.run('hello')
    const agent = await h.agent()
    reply(agent, await expectRequest(agent, 'initialize'), INIT)
    const changed = h.session.applyConfig({ permissionMode: 'acceptEdits' })
    const start = await expectRequest(agent, 'session/new')
    reply(agent, start, {
      sessionId: SID,
      modes: {
        currentModeId: 'default',
        availableModes: ALL_MODES.map((id) => ({ id, name: id }))
      },
      configOptions: configOptions('gemini-4-neon', 'high')
    })
    // The handshake already carries the new mode, and it is sent again once agy is up.
    const first = await expectRequest(agent, 'session/set_mode')
    expect(first.params.modeId).toBe('default')
    reply(agent, first, {})
    await running
    const next = [await agent.next(), await agent.next()]
    expect(next.map((f) => f.method).sort()).toEqual(['session/prompt', 'session/set_mode'])
    const again = next.find((f) => f.method === 'session/set_mode')!
    expect(again.params.modeId).toBe('default')
    reply(agent, again, {})
    await changed
    expect(h.session.getAutonomyMode()).toBe('acceptEdits')
  })

  it('a refused model change leaves the session on what agy runs', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] })
    try {
      const h = makeSession()
      const { agent } = await startTurn(h, 'x', {
        reported: { model: 'gemini-4-neon', effort: 'high' }
      })
      emitEvent.mockClear()
      const applied = h.session.applyConfig({ model: 'anthropic/claude-opus-5-5' })
      replyError(
        agent,
        await expectRequest(agent, 'session/set_config_option'),
        -32602,
        'no such model'
      )
      await applied
      expect(of('session:error')).toEqual([
        'Antigravity did not take model "claude-opus-5-5": no such model'
      ])
      expect(h.session.status.model).toMatchObject({ vendorId: 'google', modelId: 'gemini-4-neon' })
      expect(of('session:status').at(-1).model.modelId).toBe('gemini-4-neon')
      // The correction goes out after the caller's own announcement of the request.
      expect(of('session:config-changed')).toEqual([])
      vi.runAllTimers()
      expect(of('session:config-changed')).toEqual([{ model: 'google/gemini-4-neon' }])
    } finally {
      vi.useRealTimers()
    }
  })

  it('a refused model change does not undo a newer one in flight', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] })
    try {
      const h = makeSession()
      const { agent } = await startTurn(h, 'x', {
        reported: { model: 'gemini-4-neon', effort: 'high' }
      })
      emitEvent.mockClear()
      const first = h.session.applyConfig({ model: 'anthropic/claude-opus-5-5' })
      const second = h.session.applyConfig({ model: 'google/gemini-4-carbon' })
      const [a, b] = [await agent.next(), await agent.next()]
      expect([a.params.value, b.params.value]).toEqual(['claude-opus-5-5', 'gemini-4-carbon'])
      replyError(agent, a, -32602, 'no such model')
      await first
      expect(h.session.status.model?.modelId).toBe('gemini-4-carbon')
      reply(agent, b, { configOptions: configOptions('gemini-4-carbon', 'high') })
      await second
      vi.runAllTimers()
      expect(h.session.status.model?.modelId).toBe('gemini-4-carbon')
      // No correction back to the old model for the refused one: the newer change stands.
      expect(of('session:config-changed')).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it('a refused effort change does not undo a newer one in flight', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] })
    try {
      const h = makeSession()
      const { agent } = await startTurn(h, 'x', {
        reported: { model: 'gemini-4-neon', effort: 'high' }
      })
      emitEvent.mockClear()
      const first = h.session.applyConfig({ effort: 'xhigh' })
      const second = h.session.applyConfig({ effort: 'low' })
      const [a, b] = [await agent.next(), await agent.next()]
      expect([a.params.value, b.params.value]).toEqual(['xhigh', 'low'])
      replyError(agent, a, -32602, 'not offered')
      await first
      reply(agent, b, { configOptions: configOptions('gemini-4-neon', 'low') })
      await second
      vi.runAllTimers()
      expect(of('session:config-changed')).toEqual([])
      // The newer selection is still the one a respawn sends.
      h.session.cancel()
      const again = h.session.run('more')
      const agent2 = await h.agent(1)
      const frames = await handshake(agent2, { resume: true, configs: 1 })
      await again
      expect(frames[2].params).toEqual({ sessionId: SID, configId: 'thought_level', value: 'low' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('a model change sends the selected thought level again', async () => {
    const h = makeSession({ effort: 'low' })
    const { agent } = await startTurn(h, 'x', { configs: 1 })
    const applied = h.session.applyConfig({ model: 'google/gemini-4-carbon' })
    const model = await expectRequest(agent, 'session/set_config_option')
    expect(model.params.configId).toBe('model')
    reply(agent, model, { configOptions: configOptions('gemini-4-carbon', 'high') })
    const effort = await expectRequest(agent, 'session/set_config_option')
    expect(effort.params).toEqual({ sessionId: SID, configId: 'thought_level', value: 'low' })
    reply(agent, effort, { configOptions: configOptions('gemini-4-carbon', 'low') })
    await applied
  })

  it('applies a live mode, model and effort change to the running session', async () => {
    const h = makeSession({ permissionMode: 'default' })
    const { agent } = await startTurn(h)
    const applied = h.session.applyConfig({
      model: 'anthropic/claude-opus-5-5',
      permissionMode: 'plan',
      effort: 'xhigh'
    })
    const model = await expectRequest(agent, 'session/set_config_option')
    expect(model.params).toEqual({ sessionId: SID, configId: 'model', value: 'claude-opus-5-5' })
    reply(agent, model, { configOptions: configOptions('claude-opus-5-5', 'high') })
    const mode = await expectRequest(agent, 'session/set_mode')
    expect(mode.params).toEqual({ sessionId: SID, modeId: 'plan' })
    reply(agent, mode, {})
    const effort = await expectRequest(agent, 'session/set_config_option')
    expect(effort.params).toEqual({ sessionId: SID, configId: 'thought_level', value: 'xhigh' })
    reply(agent, effort, { configOptions: configOptions('claude-opus-5-5', 'xhigh') })
    await applied
    expect(h.session.status.model).toMatchObject({
      vendorId: 'anthropic',
      modelId: 'claude-opus-5-5'
    })
    expect(of('session:permission-mode').at(-1)).toBe('plan')
    expect(h.session.getAutonomyMode()).toBe('plan')
  })
})

describe('AntigravitySession — the level recorded for a reopen', () => {
  it('records the level agy runs once the selection is applied, not agy’s default before it', async () => {
    const h = makeSession({ effort: 'low' })
    await startTurn(h, 'x', { configs: 1, reported: { model: 'gemini-4-neon', effort: 'high' } })
    expect(recordEffort.mock.calls).toEqual([['rid', 'low']])
  })

  it('records agy’s own level when nothing was selected', async () => {
    const h = makeSession()
    await startTurn(h, 'x', { reported: { model: 'gemini-4-neon', effort: 'medium' } })
    expect(recordEffort.mock.calls).toEqual([['rid', 'medium']])
  })

  it('a live change is recorded under the routing id the session has now (after a rekey)', async () => {
    const h = makeSession()
    const { agent } = await startTurn(h)
    ;(h.session as { routingId: string }).routingId = SID
    const applied = h.session.applyConfig({ effort: 'xhigh' })
    const effort = await expectRequest(agent, 'session/set_config_option')
    reply(agent, effort, { configOptions: configOptions('gemini-4-neon', 'xhigh') })
    await applied
    expect(recordEffort.mock.calls).toEqual([
      ['rid', 'high'],
      [SID, 'xhigh']
    ])
  })

  it('a model that takes no level records none', async () => {
    const h = makeSession()
    const { agent } = await startTurn(h)
    const applied = h.session.applyConfig({ model: 'google/gemini-pro-orchestrator' })
    const model = await expectRequest(agent, 'session/set_config_option')
    reply(agent, model, {
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: 'gemini-pro-orchestrator',
          options: [{ value: 'gemini-pro-orchestrator', name: 'Orchestrator' }]
        }
      ]
    })
    await applied
    expect(recordEffort.mock.calls).toEqual([
      ['rid', 'high'],
      ['rid', null]
    ])
  })

  it('a failing record is logged and the session goes on', async () => {
    recordEffort.mockImplementation(() => {
      throw new Error('disk full')
    })
    const h = makeSession()
    const { prompt } = await startTurn(h)
    expect(prompt.params.sessionId).toBe(SID)
    expect(logger.warn).toHaveBeenCalledWith(
      'AntigravitySession',
      expect.stringContaining('disk full')
    )
  })
})

describe('AntigravitySession — a turn', () => {
  it("carries the image of an image read on the call's tool result (agy-read-image.ts)", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agy-session-image-')))
    try {
      const file = join(dir, 'red.png')
      writeFileSync(
        file,
        Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
          'base64'
        )
      )
      const h = makeSession()
      const { agent } = await startTurn(h)
      const call = {
        toolCallId: 'call_img',
        name: 'read_file',
        kind: 'read',
        rawInput: { Path: file },
        locations: [{ path: file }]
      }
      update(agent, { sessionUpdate: 'tool_call', ...call, status: 'in_progress' })
      update(agent, {
        sessionUpdate: 'tool_call_update',
        ...call,
        status: 'completed',
        content: [
          {
            type: 'content',
            content: { type: 'text', text: 'Showing binary file of type image/png' }
          }
        ]
      })
      await settle()
      expect(of('session:tool-result').at(-1)).toMatchObject({
        toolUseId: 'call_img',
        images: [{ mediaType: 'image/png', fileName: 'red.png' }]
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('streams text, a tool call and its result, then ends on the prompt’s answer', async () => {
    const h = makeSession()
    const { agent, prompt } = await startTurn(h)
    emitEvent.mockClear()
    update(agent, { sessionUpdate: 'usage_update', used: 10190, size: 1048576 })
    update(agent, {
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'Plan.' }
    })
    update(agent, {
      sessionUpdate: 'tool_call',
      toolCallId: 'call_1',
      name: 'run_command',
      rawInput: { CommandLine: 'ls', toolSummary: 'List' },
      status: 'in_progress',
      kind: 'execute',
      title: 'ls'
    })
    update(agent, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call_1',
      name: 'run_command',
      status: 'completed',
      rawOutput: { output: 'a.txt\n', exit_code: 0 }
    })
    update(agent, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done' } })
    reply(agent, prompt, {
      stopReason: 'end_turn',
      usage: {
        inputTokens: 100,
        outputTokens: 20,
        cachedReadTokens: 50,
        cachedWriteTokens: 0,
        thoughtTokens: 5,
        totalTokens: 170
      }
    })
    await settle()
    expect(channels()).toEqual([
      'session:status-line',
      'session:item-open',
      'session:item-delta',
      'session:item-seal',
      'session:message',
      'session:tool-result',
      'session:item-open',
      'session:item-delta',
      'session:item-seal',
      'session:status-line',
      'session:result',
      'session:status'
    ])
    expect(of('session:tool-result')).toEqual([
      { toolUseId: 'call_1', result: 'a.txt\n', isError: false }
    ])
    expect(of('session:result')[0]).toMatchObject({
      totalCostUsd: null,
      result: '',
      sessionId: SID
    })
    expect(of('session:status-line').at(-1)).toMatchObject({
      totalInputTokens: 100,
      totalOutputTokens: 20,
      cachedTokens: 50,
      totalTokens: 170,
      contextWindow: { used: 10190, size: 1048576 },
      usedPercentage: 1,
      totalCostUsd: null,
      turnStartedAtMs: null
    })
    expect(h.session.tokenTotals.thought).toBe(5)
    expect(states().at(-1)).toBe('idle')
    expect(h.session.willQueue).toBe(false)
    // The session's own record: the user's prompt and both assistant messages.
    expect(h.session.getMessages().map((m) => m.role)).toEqual(['user', 'assistant', 'assistant'])
  })

  it('emits nothing before the caller has emitted the user’s message', () => {
    const { session } = makeSession({}, { locate: false })
    void session.run('hello')
    expect(emitEvent).not.toHaveBeenCalled()
  })

  it('sends images and names the attachments it cannot send', async () => {
    const h = makeSession()
    const running = h.session.run('look', [
      { mediaType: 'image/png', base64Data: 'iVBOR', fileName: 'a.png' },
      { mediaType: 'application/pdf', base64Data: 'JVBER', fileName: 'spec.pdf' }
    ])
    const agent = await h.agent()
    await handshake(agent)
    await running
    const prompt = await expectRequest(agent, 'session/prompt')
    expect(prompt.params.prompt).toEqual([
      { type: 'text', text: 'look' },
      { type: 'image', data: 'iVBOR', mimeType: 'image/png' },
      {
        type: 'text',
        text: '[The user attached "spec.pdf"; Antigravity sessions take image attachments only, so it was not sent.]'
      }
    ])
    expect(of('session:warning')).toEqual([
      'Antigravity takes image attachments only: "spec.pdf" not sent.'
    ])
  })

  it('sends a repeated command list once', async () => {
    const h = makeSession()
    const { agent } = await startTurn(h)
    const commands = {
      sessionUpdate: 'available_commands_update',
      availableCommands: [{ name: 'goal', description: 'Run until done.' }]
    }
    update(agent, commands)
    update(agent, commands)
    update(agent, commands)
    await settle()
    expect(of('session:slash-commands')).toEqual([
      [{ name: '/goal', description: 'Run until done.' }]
    ])
  })

  it('drops updates for another session', async () => {
    const h = makeSession()
    const { agent } = await startTurn(h)
    emitEvent.mockClear()
    update(
      agent,
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'x' } },
      'other'
    )
    await settle()
    expect(emitEvent).not.toHaveBeenCalled()
  })

  it('reports a failed prompt and ends the turn', async () => {
    const h = makeSession()
    const { agent, prompt } = await startTurn(h)
    replyError(agent, prompt, -32603, 'model overloaded')
    await settle()
    expect(of('session:error')).toEqual(['model overloaded'])
    expect(of('session:result')).toHaveLength(1)
    expect(states().at(-1)).toBe('idle')
  })

  it('says why a turn stopped short', async () => {
    const h = makeSession()
    const { agent, prompt } = await startTurn(h)
    reply(agent, prompt, { stopReason: 'max_tokens' })
    await settle()
    expect(of('session:warning')).toEqual([
      'Antigravity stopped: the model reached its output limit.'
    ])
  })
})

describe('AntigravitySession — approvals', () => {
  const toolCall = {
    sessionUpdate: 'tool_call',
    toolCallId: 'call_5',
    name: 'run_command',
    args: { CommandLine: 'echo hi', toolSummary: 'Echo' },
    rawInput: { CommandLine: 'echo hi', toolSummary: 'Echo' },
    status: 'pending',
    kind: 'execute',
    title: 'echo hi'
  }

  async function ask(agent: FakeAgent, id = '1'): Promise<any> {
    agent.send({
      jsonrpc: '2.0',
      id,
      method: 'session/request_permission',
      params: { sessionId: SID, toolCall, options: AGY_OPTIONS }
    })
    await settle()
    return of('session:approval-request').at(-1)
  }

  it('shows agy’s request as a card bound to its tool call', async () => {
    const h = makeSession()
    const { agent } = await startTurn(h)
    const card = await ask(agent)
    expect(card).toEqual({
      requestId: expect.any(String),
      ours: false,
      toolUseId: 'call_5',
      toolName: 'run_command',
      input: { CommandLine: 'echo hi', toolSummary: 'Echo' }
    })
    // The request alone announced the call: its tool_use exists for the card.
    expect(of('session:message').at(-1).content).toEqual([
      {
        type: 'tool_use',
        toolUseId: 'call_5',
        toolName: 'run_command',
        toolInput: { CommandLine: 'echo hi', toolSummary: 'Echo' }
      }
    ])
  })

  it('gives an edit’s card the diff its request carries', async () => {
    const h = makeSession()
    const { agent } = await startTurn(h)
    agent.send({
      jsonrpc: '2.0',
      id: '6',
      method: 'session/request_permission',
      params: {
        sessionId: SID,
        toolCall: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call_6',
          name: 'edit_file',
          rawInput: { Path: '/workspace/demo/notes.md', Target: 'x', Replacement: 'y' },
          status: 'pending',
          kind: 'edit',
          title: 'File notes.md',
          content: [{ type: 'diff', path: '/workspace/demo/notes.md', oldText: 'x', newText: 'y' }]
        },
        options: AGY_OPTIONS
      }
    })
    await settle()
    const card = of('session:approval-request').at(-1)
    expect(card.fileDiffs).toHaveLength(1)
    expect(card.fileDiffs[0]).toMatchObject({
      path: '/workspace/demo/notes.md',
      changeType: 'update',
      additions: 1,
      deletions: 1
    })
  })

  it.each([
    ['allow', 'allow'],
    ['allowForSession', 'allow'],
    ['deny', 'deny']
  ] as const)('answers %s with agy’s %s option', async (decision, optionId) => {
    const h = makeSession()
    const { agent } = await startTurn(h)
    const card = await ask(agent, '7')
    h.session.resolveApproval(card.requestId, decision)
    const answer = await agent.next()
    expect(answer).toEqual({
      jsonrpc: '2.0',
      id: '7',
      result: { outcome: { outcome: 'selected', optionId } }
    })
  })

  it('ignores an answer for a card it does not hold', () => {
    const { session } = makeSession()
    expect(() => session.resolveApproval('nope', 'allow')).not.toThrow()
    expect(logger.warn).toHaveBeenCalled()
  })

  it('withdraws a card when its call ends', async () => {
    const h = makeSession()
    const { agent } = await startTurn(h)
    const card = await ask(agent, '3')
    update(agent, {
      ...toolCall,
      sessionUpdate: 'tool_call_update',
      status: 'failed',
      rawOutput: 'x'
    })
    await settle()
    expect(of('session:approval-dismiss')).toEqual([{ requestId: card.requestId }])
    expect(await agent.next()).toEqual({
      jsonrpc: '2.0',
      id: '3',
      result: { outcome: { outcome: 'cancelled' } }
    })
  })

  it('stop: opens the user-stop window, withdraws the card, cancels; a cancelled turn is no error', async () => {
    const h = makeSession()
    const { agent, prompt } = await startTurn(h)
    const card = await ask(agent, '4')
    const stopping = h.session.interrupt()
    expect(of('session:approval-dismiss')).toEqual([{ requestId: card.requestId }])
    // ACP's order (capture 04): the cancel first, then the open request answered `cancelled`.
    expect([await agent.next(), await agent.next()]).toEqual([
      { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: SID } },
      { jsonrpc: '2.0', id: '4', result: { outcome: { outcome: 'cancelled' } } }
    ])
    await stopping
    // agy fails the pending call, then answers the prompt `cancelled`.
    update(agent, {
      ...toolCall,
      sessionUpdate: 'tool_call_update',
      status: 'failed',
      rawOutput: { output: '' }
    })
    reply(agent, prompt, { stopReason: 'cancelled' })
    await settle()
    expect(of('session:error')).toEqual([])
    expect(of('session:warning')).toEqual([])
    expect(of('session:result')).toHaveLength(1)
    expect(states().at(-1)).toBe('idle')
  })

  it('withdraws open cards when the turn ends', async () => {
    const h = makeSession()
    const { agent, prompt } = await startTurn(h)
    const card = await ask(agent, '9')
    reply(agent, prompt, { stopReason: 'end_turn' })
    await settle()
    expect(of('session:approval-dismiss')).toEqual([{ requestId: card.requestId }])
  })
})

describe('AntigravitySession — the permission gate (ADR-126)', () => {
  const toolCall = {
    sessionUpdate: 'tool_call',
    toolCallId: 'call_5',
    name: 'run_command',
    rawInput: { CommandLine: 'make test' },
    status: 'pending',
    kind: 'execute',
    title: 'make test'
  }

  function ask(agent: FakeAgent, id = '1', call: object = toolCall): void {
    agent.send({
      jsonrpc: '2.0',
      id,
      method: 'session/request_permission',
      params: { sessionId: SID, toolCall: call, options: AGY_OPTIONS }
    })
  }

  it('starts the gate before agy and spawns agy with its arguments and environment', async () => {
    const h = makeSession()
    await startTurn(h)
    expect(h.gates).toHaveLength(1)
    const gate = h.gates[0]
    expect(gate.started).toBe(1)
    expect(gate.armed).toBe(true)
    expect(gate.opts).toMatchObject({ cwd: WS, passGeminiDir: false })
    expect(gate.opts.geminiDir).toMatch(/\.gemini$/)
  })

  it('takes the data folder from the session’s dependency, then CLAUDEUI_AGY_GEMINI_DIR', async () => {
    // A dependency wins.
    const geminiDir = resolve('/isolated/gem')
    const envDir = resolve('/from/env')
    const gates: FakeGate[] = []
    const session = new AntigravitySession(
      'rid',
      null,
      WS,
      {},
      {
        geminiDir,
        locate: () => ({ launch: { command: '/opt/agy', args: [] }, version: AGY_TESTED }),
        createGate: (o) => {
          const g = new FakeGate(o)
          gates.push(g)
          return g
        },
        connect: async () => {
          throw new Error('stop here')
        }
      }
    )
    await session.run('x')
    expect(gates[0].opts).toMatchObject({ geminiDir, passGeminiDir: true })
    vi.stubEnv('CLAUDEUI_AGY_GEMINI_DIR', envDir)
    try {
      const envGates: FakeGate[] = []
      const fromEnv = new AntigravitySession(
        'rid',
        null,
        WS,
        {},
        {
          locate: () => ({ launch: { command: '/opt/agy', args: [] }, version: AGY_TESTED }),
          createGate: (o) => {
            const g = new FakeGate(o)
            envGates.push(g)
            return g
          },
          connect: async () => {
            throw new Error('stop here')
          }
        }
      )
      await fromEnv.run('x')
      expect(envGates[0].opts).toMatchObject({ geminiDir: envDir, passGeminiDir: true })
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('does not start agy when the gate cannot start, and says why', async () => {
    const connect = vi.fn()
    const session = new AntigravitySession(
      'rid',
      null,
      WS,
      {},
      {
        locate: () => ({ launch: { command: '/opt/agy', args: [] }, version: AGY_TESTED }),
        createGate: (o) => {
          const g = new FakeGate(o)
          g.start = async () => {
            throw new Error('/home/u/.gemini/config/hooks.json is not valid JSON')
          }
          return g
        },
        connect
      }
    )
    await session.run('x')
    expect(connect).not.toHaveBeenCalled()
    expect(of('session:error').at(-1)).toContain(
      '/home/u/.gemini/config/hooks.json is not valid JSON'
    )
    expect(states().at(-1)).toBe('disconnected')
  })

  it('reads the live mode, agy’s auto and the root conversation on every call', async () => {
    const h = makeSession({ permissionMode: 'auto' })
    await startTurn(h)
    expect(h.gates[0].opts.live()).toEqual({
      mode: 'auto',
      agyAuto: true,
      agyMode: 'auto',
      rootConversationId: SID,
      hostedReady: false,
      nonUserInput: false,
      sessionToolsGate: expect.any(Function),
      mcpServers: [{ name: 'claudeui', origin: 'hosted' }]
    })
  })

  it('offers full only while the gate runs', async () => {
    const h = makeSession()
    expect(h.session.capabilities.autonomyModes).not.toContain('full')
    const { prompt, agent } = await startTurn(h)
    expect(h.session.capabilities.autonomyModes).toContain('full')
    reply(agent, prompt, { stopReason: 'end_turn' })
    await settle()
    h.session.cancel()
    expect(h.gates[0].disposed).toBeGreaterThan(0)
    expect(h.session.capabilities.autonomyModes).not.toContain('full')
  })

  it('feeds agy’s tool calls to the tripwire and opens the stop window on Stop', async () => {
    const h = makeSession()
    const { agent } = await startTurn(h)
    update(agent, { ...toolCall, status: 'in_progress' })
    await settle()
    expect(h.gates[0].events).toEqual([{ ...toolCall, status: 'in_progress' }])
    const stopping = h.session.interrupt()
    expect(h.gates[0].stopping).toBe(true)
    await agent.next()
    await stopping
  })

  it('a trip kills agy, ends the turn, and refuses prompts until the session is opened again', async () => {
    const h = makeSession()
    const { agent } = await startTurn(h)
    ask(agent, '2')
    await settle()
    const card = of('session:approval-request').at(-1)
    h.gates[0].opts.onTrip('call_9 ran although ClaudeUI’s permission gate never saw it')
    await settle()
    expect(of('session:error').at(-1)).toBe(
      agyTripMessage('call_9 ran although ClaudeUI’s permission gate never saw it')
    )
    expect(of('session:approval-dismiss')).toEqual([{ requestId: card.requestId }])
    expect(states().at(-1)).toBe('disconnected')
    expect(h.gates[0].disposed).toBeGreaterThan(0)
    await h.session.run('again')
    expect(of('session:error').at(-1)).toContain('Close this session and open it again')
    expect(h.gates).toHaveLength(1)
  })

  it('answers deny for a call the gate never saw, then trips (H1)', async () => {
    const h = makeSession()
    const { agent } = await startTurn(h)
    h.gates[0].seen = () => false
    ask(agent, '3')
    expect(await agent.next()).toEqual({
      jsonrpc: '2.0',
      id: '3',
      result: { outcome: { outcome: 'selected', optionId: 'deny' } }
    })
    await new Promise((resolve) => setTimeout(resolve, 5))
    await settle()
    expect(of('session:approval-request')).toEqual([])
    expect(of('session:error').at(-1)).toContain('never saw')
  })

  it('answers deny with no card when the gate refuses the call now', async () => {
    const h = makeSession()
    const { agent } = await startTurn(h)
    h.gates[0].card = () => ({
      decision: 'deny',
      reason: 'Denied by permission rule: Bash',
      ours: false,
      facts: []
    })
    ask(agent, '4')
    expect(await agent.next()).toEqual({
      jsonrpc: '2.0',
      id: '4',
      result: { outcome: { outcome: 'selected', optionId: 'deny' } }
    })
    expect(of('session:approval-request')).toEqual([])
  })

  it('shows the gate’s reason and suggestions, and adds the session key on allow for session', async () => {
    const h = makeSession()
    const { agent } = await startTurn(h)
    const suggestions = [
      {
        type: 'addRules',
        behavior: 'allow',
        destination: 'userSettings',
        rules: [{ toolName: 'Bash', ruleContent: 'make test:*' }]
      }
    ]
    h.gates[0].card = () => ({
      decision: 'force_ask',
      decisionReason: 'ClaudeUI asks because of your rule Bash(make:*).',
      suggestions,
      ours: false,
      sessionAllowKey: 'bash:make test',
      facts: []
    })
    ask(agent, '5')
    await settle()
    const card = of('session:approval-request').at(-1)
    expect(card).toMatchObject({
      decisionReason: 'ClaudeUI asks because of your rule Bash(make:*).',
      suggestions
    })
    h.session.resolveApproval(card.requestId, 'allowForSession')
    expect(await agent.next()).toMatchObject({
      id: '5',
      result: { outcome: { optionId: 'allow' } }
    })
    expect(h.gates[0].allows).toEqual(['bash:make test'])
  })

  it('refuses an approval whose paths changed while the card was open (R15)', async () => {
    const h = makeSession()
    const { agent } = await startTurn(h)
    ask(agent, '6')
    await settle()
    const card = of('session:approval-request').at(-1)
    h.gates[0].holds = false
    h.session.resolveApproval(card.requestId, 'allowForSession')
    expect(await agent.next()).toMatchObject({ id: '6', result: { outcome: { optionId: 'deny' } } })
    expect(h.gates[0].allows).toEqual([])
    expect(of('session:warning').at(-1)).toContain('path changed')
  })

  it('keeps session allows across a respawn: each new gate reads the session’s set (m10)', async () => {
    const h = makeSession()
    const { agent, prompt } = await startTurn(h)
    h.gates[0].card = () => ({
      decision: 'force_ask',
      ours: false,
      sessionAllowKey: 'bash:make test',
      facts: []
    })
    ask(agent, '7')
    await settle()
    h.session.resolveApproval(of('session:approval-request').at(-1).requestId, 'allowForSession')
    await agent.next()
    reply(agent, prompt, { stopReason: 'end_turn' })
    await settle()
    h.session.cancel()
    const running = h.session.run('again')
    await handshake(await h.agent(1), { resume: true })
    await running
    expect(h.gates).toHaveLength(2)
    expect(h.gates[1].allows).toEqual(['bash:make test'])
    expect(h.gates[1].opts.rules()).toBe(h.gates[0].opts.rules())
  })

  it('the gate follows the mode the user asked for, not one agy reports (m5)', async () => {
    const h = makeSession({ permissionMode: 'default' })
    const { agent } = await startTurn(h)
    // agy switches itself to auto: the session reports it, the gate keeps the user's Ask.
    update(agent, { sessionUpdate: 'current_mode_update', currentModeId: 'auto' })
    await settle()
    expect(h.gates[0].opts.live()).toMatchObject({ mode: 'default', agyAuto: true })
  })

  it('acceptEdits runs agy in default: the session keeps showing acceptEdits, the gate decides by it', async () => {
    const h = makeSession({ permissionMode: 'acceptEdits' })
    const { agent, frames } = await startTurn(h)
    expect(frames[1].params).toEqual({ sessionId: SID, modeId: 'default' })
    update(agent, { sessionUpdate: 'current_mode_update', currentModeId: 'default' })
    await settle()
    expect(h.session.getAutonomyMode()).toBe('acceptEdits')
    expect(of('session:permission-mode')).toEqual(['acceptEdits'])
    expect(of('session:warning')).toEqual([])
    expect(h.gates[0].opts.live()).toMatchObject({ mode: 'acceptEdits', agyMode: 'default' })
  })

  it('an agy report of accept-edits is not adopted; the gate sees agy’s mode for H4', async () => {
    const h = makeSession({ permissionMode: 'default' })
    const { agent } = await startTurn(h)
    update(agent, { sessionUpdate: 'current_mode_update', currentModeId: 'accept-edits' })
    await settle()
    expect(h.session.getAutonomyMode()).toBe('default')
    expect(h.gates[0].opts.live()).toMatchObject({ mode: 'default', agyMode: 'accept-edits' })
  })

  /** What the gate would answer for a root call now, from the live state the session hands it. */
  function gateAnswer(gate: FakeGate, name: string, args: Record<string, unknown>) {
    const live = gate.opts.live()
    return decideAgyPreTool(
      {
        hookEventName: 'PreToolUse',
        conversationId: SID,
        rootConversationId: SID,
        toolCall: { id: 'call_x', name, args }
      },
      {
        mode: live.mode,
        agyAuto: live.agyAuto,
        agyMode: live.agyMode,
        cwd: WS,
        rules: gate.opts.rules(),
        sessionAllows: gate.opts.sessionAllows,
        geminiDir: { spelled: '/nonexistent/gemini', canonical: '/nonexistent/gemini' },
        rootConversationId: SID,
        mcpServers: [],
        gateFiles: []
      }
    )
  }

  // The edit approval needs an exact path, and WS is a POSIX path: driveless on win32, so never
  // exact there. The Windows spellings are covered in agy-ladder-adapter-windows.test.ts.
  it.skipIf(process.platform === 'win32')(
    'the gate takes a stricter mode agy reports: acceptEdits, then agy in plan → a write is refused (R1)',
    async () => {
      const h = makeSession({ permissionMode: 'acceptEdits' })
      const { agent } = await startTurn(h)
      expect(gateAnswer(h.gates[0], 'write_file', { Path: `${WS}/a.txt` }).decision).toBe(
        'auto_approve'
      )
      update(agent, { sessionUpdate: 'current_mode_update', currentModeId: 'plan' })
      await settle()
      expect(h.session.getAutonomyMode()).toBe('plan')
      expect(h.gates[0].opts.live().mode).toBe('plan')
      expect(gateAnswer(h.gates[0], 'write_file', { Path: `${WS}/a.txt` })).toEqual({
        decision: 'deny',
        reason: PLAN_MODE_DENY_REASON_NO_EXIT_TOOL,
        source: 'mode-base'
      })
    }
  )

  it('a failed switch while agy reports accept-edits shows Ask, and the gate enforces at least Ask (R1)', async () => {
    const h = makeSession({ permissionMode: 'acceptEdits' })
    const running = h.session.run('hello')
    const agent = await h.agent()
    reply(agent, await expectRequest(agent, 'initialize'), INIT)
    reply(agent, await expectRequest(agent, 'session/new'), {
      sessionId: SID,
      modes: {
        currentModeId: 'accept-edits',
        availableModes: ALL_MODES.map((id) => ({ id, name: id }))
      },
      configOptions: configOptions('gemini-4-neon', 'high')
    })
    replyError(agent, await expectRequest(agent, 'session/set_mode'), -32603, 'nope')
    await running
    await expectRequest(agent, 'session/prompt')
    expect(h.session.getAutonomyMode()).toBe('default')
    expect(h.gates[0].opts.live()).toMatchObject({ mode: 'default', agyMode: 'accept-edits' })
    expect(gateAnswer(h.gates[0], 'write_file', { Path: `${WS}/a.txt` }).decision).toBe('force_ask')
  })

  it.each([
    ['plan', 'auto'],
    ['default', 'plan']
  ] as const)(
    'while switching from %s to %s the gate sees the smaller row (R4)',
    async (from, to) => {
      const h = makeSession({ permissionMode: from })
      const { agent, prompt } = await startTurn(h)
      reply(agent, prompt, { stopReason: 'end_turn' })
      await settle()
      const switching = h.session.applyConfig({ permissionMode: to })
      const setMode = await expectRequest(agent, 'session/set_mode')
      expect(h.gates[0].opts.live().agyMode).toBe('plan')
      reply(agent, setMode, {})
      await switching
      expect(h.gates[0].opts.live().agyMode).toBe(to)
    }
  )

  // This ordinary root write needs an exact path, and WS is a POSIX path (driveless on win32).
  it.skipIf(process.platform === 'win32')(
    'during a switch into auto, a root write still asks until auto is active (R4)',
    async () => {
      const h = makeSession({ permissionMode: 'default' })
      const { agent, prompt } = await startTurn(h)
      reply(agent, prompt, { stopReason: 'end_turn' })
      await settle()
      expect(gateAnswer(h.gates[0], 'write_file', { Path: `${WS}/a.txt` }).decision).toBe(
        'force_ask'
      )
      const switching = h.session.applyConfig({ permissionMode: 'auto' })
      const setMode = await expectRequest(agent, 'session/set_mode')
      expect(setMode.params.modeId).toBe('auto')
      expect(h.gates[0].opts.live()).toMatchObject({ agyMode: 'default', agyAuto: false })
      expect(gateAnswer(h.gates[0], 'write_file', { Path: `${WS}/a.txt` }).decision).toBe(
        'force_ask'
      )
      reply(agent, setMode, {})
      await switching
      expect(h.gates[0].opts.live()).toMatchObject({ mode: 'auto', agyAuto: true, agyMode: 'auto' })
      expect(gateAnswer(h.gates[0], 'write_file', { Path: `${WS}/a.txt` }).decision).toBe('allow')
    }
  )

  it('the gate keeps the requested mode when agy refuses the switch (m5)', async () => {
    const h = makeSession({ permissionMode: 'default' })
    const running = h.session.run('hello')
    const agent = await h.agent()
    reply(agent, await expectRequest(agent, 'initialize'), INIT)
    const resumeOrNew = await expectRequest(agent, 'session/new')
    reply(agent, resumeOrNew, {
      sessionId: SID,
      modes: { currentModeId: 'auto', availableModes: ALL_MODES.map((id) => ({ id, name: id })) },
      configOptions: configOptions('gemini-4-neon', 'high')
    })
    replyError(agent, await expectRequest(agent, 'session/set_mode'), -32603, 'nope')
    await running
    await expectRequest(agent, 'session/prompt')
    expect(h.session.getAutonomyMode()).toBe('auto')
    expect(h.gates[0].opts.live()).toMatchObject({ mode: 'default', agyAuto: true })
  })

  it('a trip kills agy’s process tree (killTree), not only a cancel (M1)', async () => {
    const h = makeSession()
    const { agent } = await startTurn(h)
    const conn = live.at(-1)!.conn
    const killTree = vi.spyOn(conn, 'killTree')
    h.gates[0].opts.onTrip('call_9 ran although ClaudeUI’s permission gate never saw it')
    expect(killTree).toHaveBeenCalledTimes(1)
    void agent
  })

  it('ends the turn with an error when no gate is running at the prompt (nit)', async () => {
    const h = makeSession()
    const { agent, prompt } = await startTurn(h)
    reply(agent, prompt, { stopReason: 'end_turn' })
    await settle()
    // The gate went away without a trip (as after a failed restart): the prompt is not sent.
    ;(h.session as unknown as { runner: { gate: unknown } }).runner.gate = null
    await h.session.run('second')
    await settle()
    expect(of('session:error').at(-1)).toContain('permission gate is not running')
    expect(states().at(-1)).toBe('idle')
  })

  it('checks hooks.json before each prompt and trips instead of sending it', async () => {
    const h = makeSession()
    const { agent, prompt } = await startTurn(h)
    reply(agent, prompt, { stopReason: 'end_turn' })
    await settle()
    h.gates[0].problem = '/g/config/hooks.json is not valid JSON'
    await h.session.run('second')
    await settle()
    expect(of('session:error').at(-1)).toBe(
      agyTripMessage('/g/config/hooks.json is not valid JSON')
    )
    expect(states().at(-1)).toBe('disconnected')
  })
})

describe('AntigravitySession — queue (ADR-053)', () => {
  const callUpdate = (id: string, status: string): object => ({
    sessionUpdate: status === 'in_progress' ? 'tool_call' : 'tool_call_update',
    toolCallId: id,
    name: 'run_command',
    rawInput: { CommandLine: 'sleep 1' },
    status,
    rawOutput: status === 'completed' ? { output: 'ok' } : undefined
  })

  it('holds a prompt, forwards it when a root call ends, and ends the turn on the latest answer', async () => {
    const h = makeSession()
    const { agent, prompt: first } = await startTurn(h, 'first')
    expect(h.session.willQueue).toBe(true)
    h.session.enqueuePrompt('second')
    await settle()
    expect(h.session.queuedItems.map((i) => i.text)).toEqual(['second'])

    // A child agent's call ending is not this turn's boundary.
    update(agent, callUpdate('conv-1:call_1', 'in_progress'))
    update(agent, callUpdate('conv-1:call_1', 'completed'))
    await settle()
    expect(h.session.queuedItems).toHaveLength(1)

    update(agent, callUpdate('call_2', 'in_progress'))
    update(agent, callUpdate('call_2', 'completed'))
    const second = await expectRequest(agent, 'session/prompt')
    expect(second.params.prompt).toEqual([{ type: 'text', text: 'second' }])
    await settle()
    // Before agy's answer to the earlier frame a question may still refuse the steer.
    expect(h.session.queuedItems.map((i) => i.text)).toEqual(['second'])

    // agy answers the earlier prompt at once: not the turn's end.
    reply(agent, first, {
      stopReason: 'end_turn',
      usage: { inputTokens: 10, outputTokens: 1, totalTokens: 11 }
    })
    await settle()
    expect(of('session:result')).toEqual([])
    expect(h.session.willQueue).toBe(true)

    expect(h.session.queuedItems).toEqual([])
    expect(of('session:queue-changed').at(-1).items[0].state).toBe('consumed')
    reply(agent, second, {
      stopReason: 'end_turn',
      usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 }
    })
    await settle()
    expect(of('session:result')).toHaveLength(1)
    expect(h.session.willQueue).toBe(false)
    expect(h.session.tokenTotals).toMatchObject({ input: 15, output: 3 })
    expect(h.session.queuedItems).toEqual([])
  })

  it('broadcasts consumption before the next answer text, can steer again, and does not retract a taken steer on a later error', async () => {
    const h = makeSession(),
      { agent, prompt } = await startTurn(h)
    h.session.enqueuePrompt('steer')
    update(agent, callUpdate('call_1', 'completed'))
    const steer = await expectRequest(agent, 'session/prompt')
    emitEvent.mockClear()
    agent.raw(
      [
        { jsonrpc: '2.0', id: prompt.id, result: { stopReason: 'end_turn' } },
        {
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: SID,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'answer to steer' }
            }
          }
        }
      ]
        .map((v) => JSON.stringify(v) + '\n')
        .join('')
    )
    await settle()
    expect(h.session.queuedUserTurns()).toEqual([])
    expect(of('session:queue-changed')[0].items[0].state).toBe('consumed')
    expect(channels().indexOf('session:queue-changed')).toBeLessThan(
      channels().indexOf('session:item-open')
    )
    expect(
      h.session
        .getMessages()
        .slice(-2)
        .map((m) => m.role)
    ).toEqual(['user', 'assistant'])
    h.session.enqueuePrompt('third')
    update(agent, callUpdate('call_2', 'completed'))
    const third = await expectRequest(agent, 'session/prompt')
    reply(agent, steer, { stopReason: 'end_turn' })
    await settle()
    expect(h.session.queuedItems).toEqual([])
    replyError(agent, third, -32603, 'later failure')
    await settle()
    expect(of('session:error')).toContain('later failure')
    expect(
      of('session:queue-changed')
        .flatMap((r) => r.items)
        .map((i) => i.state)
    ).not.toContain('recalled')
    expect(h.session.getMessages().at(-1)?.content).toMatchObject([{ text: 'third' }])
  })
  // The root call's end and the first prompt's answer can arrive in one stdout chunk
  // (captures 03/17/04 show them ~2 ms apart): the forwarded prompt still carries the turn.
  it.each([false, true])(
    'a forward at a boundary keeps the turn running through the early answer (same chunk: %s)',
    async (sameChunk) => {
      const h = makeSession()
      const { agent, prompt: first } = await startTurn(h, 'first')
      h.session.enqueuePrompt('second')
      update(agent, callUpdate('call_1', 'in_progress'))
      await settle()
      const frame = (body: object): string => JSON.stringify(body) + '\n'
      const failed = frame({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: SID,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'call_1',
            status: 'failed',
            rawOutput: 'denied'
          }
        }
      })
      const answered = frame({ jsonrpc: '2.0', id: first.id, result: { stopReason: 'end_turn' } })
      if (sameChunk) agent.raw(failed + answered)
      else {
        agent.raw(failed)
        await settle()
        agent.raw(answered)
      }
      const second = await expectRequest(agent, 'session/prompt')
      await settle()
      expect(of('session:result')).toEqual([])
      expect(h.session.willQueue).toBe(true)
      expect(h.session.status.state).toBe('running')

      update(agent, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } })
      reply(agent, second, { stopReason: 'end_turn' })
      await settle()
      expect(of('session:result')).toHaveLength(1)
      expect(of('session:item-seal')).toHaveLength(1)
      expect(h.session.status.state).toBe('idle')
    }
  )

  it('a stop holds the queue: the failed call is no boundary, the stopped turn ends, the item starts the next', async () => {
    const h = makeSession()
    const { agent, prompt: first } = await startTurn(h, 'first')
    update(agent, callUpdate('call_1', 'in_progress'))
    h.session.enqueuePrompt('second')
    await settle()
    const stopping = h.session.interrupt()
    expect(await agent.next()).toMatchObject({ method: 'session/cancel' })
    await stopping
    // agy fails the running call on the cancel: no prompt goes out for the held item.
    update(agent, { ...callUpdate('call_1', 'failed'), rawOutput: { output: '' } })
    await settle()
    expect(agent.received.filter((f) => f.method === 'session/prompt')).toHaveLength(1)
    expect(h.session.queuedItems.map((i) => i.text)).toEqual(['second'])

    reply(agent, first, { stopReason: 'cancelled' })
    const next = await expectRequest(agent, 'session/prompt')
    expect(next.params.prompt).toEqual([{ type: 'text', text: 'second' }])
    await settle()
    // The stopped turn ended; the item is the next turn, and the stop window is closed for it.
    expect(of('session:result')).toHaveLength(1)
    expect(states().slice(-2)).toEqual(['idle', 'running'])
    replyError(agent, next, -32603, 'real failure')
    await settle()
    expect(of('session:error')).toEqual(['real failure'])
  })

  it('a prompt that fails while another is outstanding does not end the turn', async () => {
    const h = makeSession()
    const { agent, prompt: first } = await startTurn(h, 'first')
    h.session.enqueuePrompt('second')
    update(agent, callUpdate('call_2', 'in_progress'))
    update(agent, callUpdate('call_2', 'completed'))
    const second = await expectRequest(agent, 'session/prompt')
    replyError(agent, first, -32603, 'superseded')
    await settle()
    expect(of('session:result')).toEqual([])
    expect(of('session:error')).toEqual([])
    expect(h.session.willQueue).toBe(true)
    reply(agent, second, { stopReason: 'end_turn' })
    await settle()
    expect(of('session:result')).toHaveLength(1)
  })

  it('reports an unrecognized refusal but holds the queued steer for the next boundary', async () => {
    const h = makeSession()
    const { agent, prompt: first } = await startTurn(h, 'first')
    h.session.enqueuePrompt('second')
    update(agent, callUpdate('call_2', 'in_progress'))
    update(agent, callUpdate('call_2', 'completed'))
    const second = await expectRequest(agent, 'session/prompt')
    replyError(agent, second, -32603, 'Timed out waiting for backend')
    await settle()
    expect(of('session:error')).toEqual(['Timed out waiting for backend'])
    expect(h.session.queuedItems.map((i) => i.text)).toEqual(['second'])
    expect(agent.received.filter((f) => f.method === 'session/prompt')).toHaveLength(2)
    expect(of('session:result')).toEqual([])
    reply(agent, first, { stopReason: 'end_turn' })
    const retry = await expectRequest(agent, 'session/prompt')
    expect(retry.params.prompt).toEqual(second.params.prompt)
    expect(h.session.queuedItems).toEqual([])
    reply(agent, retry, { stopReason: 'end_turn' })
    await settle()
    expect(of('session:result')).toHaveLength(2)
    expect(h.session.willQueue).toBe(false)
  })

  it('forwards what is still held as the next turn when the turn ends', async () => {
    const h = makeSession()
    const { agent, prompt } = await startTurn(h, 'first')
    h.session.enqueuePrompt('later')
    reply(agent, prompt, { stopReason: 'end_turn' })
    const next = await expectRequest(agent, 'session/prompt')
    expect(next.params.prompt).toEqual([{ type: 'text', text: 'later' }])
    await settle()
    expect(states().slice(-2)).toEqual(['idle', 'running'])
  })
})

describe('AntigravitySession — lifecycle', () => {
  it('a lost process: disconnected, the queue recalled, the stderr tail reported', async () => {
    const child = new FakeChild()
    const h = makeSession({}, { child })
    const { agent } = await startTurn(h)
    h.session.enqueuePrompt('never')
    agent.stderr.write('panic: backend gone\n')
    agent.end()
    child.exit(2)
    await vi.waitFor(() => expect(states().at(-1)).toBe('disconnected'))
    expect(of('session:error')).toEqual([
      'Antigravity stopped: ACP agent closed the connection (exit code=2, signal=null): panic: backend gone'
    ])
    expect(
      of('session:queue-changed')
        .at(-1)
        .items.map((i: any) => i.state)
    ).toEqual(['recalled'])
    expect(h.session.isEngineLive()).toBe(false)
    expect(h.session.willQueue).toBe(false)
  })

  it('a sign-in agy needs: auth-required while the status still reads running, then disconnected', async () => {
    const h = makeSession()
    const running = h.session.run('hello')
    const agent = await h.agent()
    reply(agent, await expectRequest(agent, 'initialize'), INIT)
    replyError(agent, await expectRequest(agent, 'session/new'), -32000, 'Authentication required')
    await running
    const order = channels().filter((c) =>
      ['session:status', 'session:auth-required', 'session:message', 'session:error'].includes(c)
    )
    expect(order).toEqual([
      'session:status',
      'session:auth-required',
      'session:message',
      'session:status'
    ])
    expect(states()).toEqual(['running', 'disconnected'])
    expect(of('session:auth-required')).toEqual([
      { providerId: 'antigravity:google', message: 'Authentication required' }
    ])
    expect(of('session:message')[0].content[0]).toMatchObject({
      type: 'api_error',
      errorType: 'authentication',
      providerId: 'antigravity:google'
    })
  })

  it('a conversation agy no longer has (-32002 on resume): said once, and a new one carries on', async () => {
    const h = makeSession({ resumeSessionId: 'gone-1' })
    const running = h.session.run('hello')
    const agent = await h.agent()
    reply(agent, await expectRequest(agent, 'initialize'), INIT)
    replyError(agent, await expectRequest(agent, 'session/resume'), -32002, 'Resource not found')
    const fresh = await expectRequest(agent, 'session/new')
    expect(fresh.params).toEqual({
      cwd: WS,
      mcpServers: [s8.entry],
      _meta: { antigravity: { eagerMcpServers: ['claudeui'] } }
    })
    reply(agent, fresh, {
      sessionId: SID,
      modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'default' }] }
    })
    reply(agent, await expectRequest(agent, 'session/set_mode'), {})
    await running
    const prompt = await expectRequest(agent, 'session/prompt')
    expect(prompt.params.sessionId).toBe(SID)
    expect(of('session:warning')).toEqual([AGY_CONVERSATION_GONE])
    expect(of('session:error')).toEqual([])
    expect(h.session.getSessionId()).toBe(SID)
    expect(of('session:status').at(-1)).toMatchObject({ state: 'running', sessionId: SID })
  })

  it('a session that never took a prompt is replaced quietly when its resume fails', async () => {
    const h = makeSession()
    void h.session.run(null)
    const agent = await h.agent()
    await handshake(agent)
    await settle()
    h.session.cancel()
    const running = h.session.run('hello')
    const agent2 = await h.agent(1)
    reply(agent2, await expectRequest(agent2, 'initialize'), INIT)
    const resume = await expectRequest(agent2, 'session/resume')
    expect(resume.params.sessionId).toBe(SID)
    replyError(agent2, resume, -32603, 'conversation is empty')
    const fresh = await expectRequest(agent2, 'session/new')
    reply(agent2, fresh, {
      sessionId: 'sess-2',
      modes: { currentModeId: 'default', availableModes: [] }
    })
    reply(agent2, await expectRequest(agent2, 'session/set_mode'), {})
    await running
    expect((await expectRequest(agent2, 'session/prompt')).params.sessionId).toBe('sess-2')
    expect(of('session:warning')).toEqual([])
    expect(of('session:error')).toEqual([])
  })

  it('a sign-in needed on resume is reported, never replaced by a new session', async () => {
    const h = makeSession({ resumeSessionId: SID })
    const running = h.session.run('hello')
    const agent = await h.agent()
    reply(agent, await expectRequest(agent, 'initialize'), INIT)
    replyError(
      agent,
      await expectRequest(agent, 'session/resume'),
      -32000,
      'Authentication required'
    )
    await running
    await settle()
    expect(agent.received.some((f) => f.method === 'session/new')).toBe(false)
    expect(of('session:auth-required')).toEqual([
      { providerId: 'antigravity:google', message: 'Authentication required' }
    ])
    expect(of('session:warning')).toEqual([])
    expect(states().at(-1)).toBe('disconnected')
    expect(h.session.getSessionId()).toBe(SID)
  })

  it('a sign-in needed on resume of an empty session is reported too, never replaced', async () => {
    const h = makeSession()
    void h.session.run(null)
    await handshake(await h.agent())
    await settle()
    h.session.cancel()
    const running = h.session.run('hello')
    const agent2 = await h.agent(1)
    reply(agent2, await expectRequest(agent2, 'initialize'), INIT)
    replyError(
      agent2,
      await expectRequest(agent2, 'session/resume'),
      -32000,
      'Authentication required'
    )
    await running
    await settle()
    expect(agent2.received.some((f) => f.method === 'session/new')).toBe(false)
    expect(of('session:auth-required')).toHaveLength(1)
    expect(states().at(-1)).toBe('disconnected')
    expect(h.session.getSessionId()).toBe(SID)
  })

  it('no agy installed: the error, then disconnected (ADR-045)', async () => {
    const { session } = makeSession({}, { locate: false })
    await session.run('hello')
    expect(of('session:error')).toEqual(['Antigravity was not found'])
    expect(states()).toEqual(['running', 'disconnected'])
  })

  it('a stop pressed while agy starts: the prompt is never sent', async () => {
    const h = makeSession()
    const running = h.session.run('hello')
    const agent = await h.agent()
    await h.session.interrupt()
    await handshake(agent)
    await running
    await settle()
    expect(agent.received.some((f) => f.method === 'session/prompt')).toBe(false)
    expect(of('session:result')).toHaveLength(1)
    expect(of('session:error')).toEqual([])
  })

  it('cancel(): withdraws cards, ends agy, reports disconnected; the next run resumes the session', async () => {
    const h = makeSession()
    const { agent, prompt } = await startTurn(h)
    agent.send({
      jsonrpc: '2.0',
      id: '1',
      method: 'session/request_permission',
      params: {
        sessionId: SID,
        toolCall: { toolCallId: 'call_1', name: 'write_file', rawInput: {}, status: 'pending' },
        options: AGY_OPTIONS
      }
    })
    await settle()
    h.session.cancel()
    expect(of('session:approval-dismiss')).toHaveLength(1)
    expect(states().at(-1)).toBe('disconnected')
    // S6.0 N-4: session/cancel first; agy answers the prompt cancelled; then its tree goes.
    await vi.waitFor(() =>
      expect(agent.received.some((f) => f.method === 'session/cancel')).toBe(true)
    )
    expect(agent.stdinEnded).toBe(false)
    reply(agent, prompt, { stopReason: 'cancelled' })
    await vi.waitFor(() => expect(agent.stdinEnded).toBe(true))

    // The same session object comes back on agy's own session.
    const again = h.session.run('more')
    const agent2 = await h.agent(1)
    const frames = await handshake(agent2, { resume: true })
    await again
    expect(frames[0].method).toBe('session/resume')
    expect(frames[0].params.sessionId).toBe(SID)
    // It reads running again from the first moment, not disconnected.
    expect(of('session:status').at(-1).state).toBe('running')
  })

  it('dispose(): disconnected once, then silent on the routing id', async () => {
    const h = makeSession()
    await startTurn(h)
    h.session.dispose()
    expect(states().at(-1)).toBe('disconnected')
    emitEvent.mockClear()
    await h.session.run('late')
    h.session.cancel()
    h.session.dispose()
    await settle()
    expect(emitEvent).not.toHaveBeenCalled()
  })
})

describe('antigravitySpawnPrep', () => {
  it('resolves the model through the catalog’s ladder (ADR-059, model-discovery.test.ts)', async () => {
    await expect(antigravitySpawnPrep('google/gemini-4-neon', {})).resolves.toEqual({
      resolvedModel: 'google/gemini-4-neon'
    })
    expect(catalog.resolveAgySpawnModel).toHaveBeenLastCalledWith('google/gemini-4-neon')
    catalog.resolveAgySpawnModel.mockResolvedValueOnce(undefined)
    await expect(antigravitySpawnPrep(ANTIGRAVITY_DEFAULT_MODEL, {})).resolves.toEqual({
      resolvedModel: undefined
    })
    catalog.resolveAgySpawnModel.mockRejectedValueOnce(new Error('no longer available'))
    await expect(antigravitySpawnPrep('google/gone', {})).rejects.toThrow('no longer available')
  })
})

describe('AntigravitySession — sign-in and the model catalog (S6 Parts D and E)', () => {
  it('a new session tells the account it is signed in and feeds the catalog its answer', async () => {
    const h = makeSession()
    await startTurn(h)
    expect(account.noteAgyAuthMethods).toHaveBeenCalledWith(INIT.authMethods)
    expect(account.noteAgySignedIn).toHaveBeenCalledTimes(1)
    expect(account.noteAgySignedOut).not.toHaveBeenCalled()
    expect(catalog.noteAgyCatalogFromSession).toHaveBeenCalledTimes(1)
    const [state, version] = catalog.noteAgyCatalogFromSession.mock.calls[0]
    expect(state).toMatchObject({ sessionId: SID, configOptions: expect.any(Array) })
    // The version of the agy that answered (a later agy makes the catalog stale).
    expect(version).toBe(AGY_TESTED)
  })

  it('a resume feeds its answer too', async () => {
    const h = makeSession({ resumeSessionId: SID })
    await startTurn(h, 'again', { resume: true })
    expect(account.noteAgySignedIn).toHaveBeenCalledTimes(1)
    expect(catalog.noteAgyCatalogFromSession).toHaveBeenCalledTimes(1)
  })

  it('-32000 at the start tells the account agy is signed out, and feeds nothing', async () => {
    const h = makeSession()
    const running = h.session.run('hello')
    const agent = await h.agent()
    reply(agent, await expectRequest(agent, 'initialize'), INIT)
    replyError(agent, await expectRequest(agent, 'session/new'), -32000, 'Authentication required')
    await running
    expect(account.noteAgySignedOut).toHaveBeenCalledWith('Authentication required')
    expect(account.noteAgySignedIn).not.toHaveBeenCalled()
    expect(catalog.noteAgyCatalogFromSession).not.toHaveBeenCalled()
  })

  it('-32000 on a prompt tells the account too', async () => {
    const h = makeSession()
    const { agent, prompt } = await startTurn(h)
    replyError(agent, prompt, -32000, 'Sign-in update needed')
    await vi.waitFor(() => expect(of('session:auth-required')).toHaveLength(1))
    expect(account.noteAgySignedOut).toHaveBeenCalledWith('Sign-in update needed')
  })

  it('the default pick sends nothing: agy already runs it (P-M3)', async () => {
    const h = makeSession({ model: 'google/gemini-4-neon' })
    const { frames, prompt } = await startTurn(h, 'hi', {
      reported: { model: 'gemini-4-neon', effort: 'high' }
    })
    expect(frames.map((f) => f.method)).toEqual(['session/new', 'session/set_mode'])
    expect(prompt.params.sessionId).toBe(SID)
    expect(h.session.status.model?.modelId).toBe('gemini-4-neon')
  })

  it('an effort agy already reports for the running model is not sent again', async () => {
    const h = makeSession({ model: 'google/gemini-4-neon', effort: 'high' })
    const { frames } = await startTurn(h, 'hi')
    expect(frames.map((f) => f.method)).toEqual(['session/new', 'session/set_mode'])
  })

  it('effort is withheld for a model the catalog says takes none (an orchestrator)', async () => {
    catalog.levels.set('gemini-pro-orchestrator', [])
    const h = makeSession({ model: 'google/gemini-pro-orchestrator', effort: 'low' })
    const { frames, agent } = await startTurn(h, 'hi', { configs: 1 })
    expect(frames.map((f) => f.params.configId ?? f.method)).toEqual([
      'session/new',
      'session/set_mode',
      'model'
    ])
    await settle()
    expect(agent.received.filter((f) => f.method === 'session/set_config_option')).toHaveLength(1)
    expect(of('session:error')).toEqual([])
    expect(h.session.capabilities.reasoning).toEqual({})
  })

  it('a level the model lacks is not sent; one it takes is', async () => {
    catalog.levels.set('gemini-4-carbon', ['low', 'medium', 'high'])
    const h = makeSession({ model: 'google/gemini-4-carbon', effort: 'xhigh' })
    const { agent, frames } = await startTurn(h, 'hi', { configs: 1 })
    expect(frames.at(-1)?.params).toEqual({
      sessionId: SID,
      configId: 'model',
      value: 'gemini-4-carbon'
    })
    await settle()
    expect(agent.received.filter((f) => f.method === 'session/set_config_option')).toHaveLength(1)
    // The pick it does take goes out as usual.
    const applied = h.session.applyConfig({ effort: 'low' })
    const effort = await expectRequest(agent, 'session/set_config_option')
    expect(effort.params).toEqual({ sessionId: SID, configId: 'thought_level', value: 'low' })
    reply(agent, effort, { configOptions: configOptions('gemini-4-carbon', 'low') })
    await applied
  })

  it('a live effort the running model lacks is answered as a refusal: the client is corrected', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] })
    try {
      catalog.levels.set('gemini-4-carbon', ['low', 'medium', 'high'])
      const h = makeSession()
      const { agent } = await startTurn(h, 'x', {
        reported: { model: 'gemini-4-carbon', effort: 'high' }
      })
      emitEvent.mockClear()
      await h.session.applyConfig({ effort: 'xhigh' })
      await settle()
      expect(agent.received.some((f) => f.method === 'session/set_config_option')).toBe(false)
      vi.runAllTimers()
      expect(of('session:config-changed')).toEqual([{ effort: 'high' }])
    } finally {
      vi.useRealTimers()
    }
  })

  it('a model switch re-sends the level only when the new model takes it', async () => {
    catalog.levels.set('gemini-pro-orchestrator', [])
    const h = makeSession({ effort: 'low' })
    const { agent } = await startTurn(h, 'x', { configs: 1 })
    const applied = h.session.applyConfig({ model: 'google/gemini-pro-orchestrator' })
    const model = await expectRequest(agent, 'session/set_config_option')
    expect(model.params.configId).toBe('model')
    // agy drops the thinking option for the orchestrator (P-M4).
    reply(agent, model, {
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: 'gemini-pro-orchestrator',
          options: [{ value: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' }]
        }
      ]
    })
    await applied
    await settle()
    expect(agent.received.filter((f) => f.method === 'session/set_config_option')).toHaveLength(2)
  })

  it('capabilities follow the running model’s levels; a cold catalog keeps the engine-wide set', async () => {
    const h = makeSession()
    expect(h.session.capabilities.reasoning).toEqual({
      effort: { levels: ['low', 'medium', 'high', 'xhigh'] }
    })
    catalog.levels.set('gemini-4-carbon', ['low', 'medium', 'high'])
    await startTurn(h, 'x', { reported: { model: 'gemini-4-carbon', effort: 'high' } })
    expect(h.session.capabilities.reasoning).toEqual({
      effort: { levels: ['low', 'medium', 'high'] }
    })
  })
})
