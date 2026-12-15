/**
 * @vitest-environment node
 *
 * ClaudeUI's auxiliary agy host (S6.0) over scripted `agy acp` processes (S1's in-memory fake
 * agent behind a fake child that exits on stdin EOF, as agy does): the spawn (§1.4, §7), the
 * queue, linger, lifetime cap and the reasons it ends; the deny-all gate (the real `AgyGate` on a
 * temp tree, answered over real HTTP); safety rules 1–4 (§1.3, m7, m8, M5); and, with a live
 * `AntigravitySession` on the same registry, eviction (M4), the claim before resume (M1), the
 * delete lock and the quiesce. Never the real agy, never the user's `~/.gemini`.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import agyManifest from '../../../shared/harness-manifests/antigravity.json'

const { killTreeNow, treeReaped, killProcessTree, harnessListeners, revision, emitEvent, logger } =
  vi.hoisted(() => ({
    /** Every SIGKILL of a live agent's tree (`killTree`, the grace's escalation) lands here. */
    killTreeNow: vi.fn(),
    /** The after-exit kill of what an ended agent left (`AcpConnection`'s reap). */
    treeReaped: vi.fn(),
    killProcessTree: vi.fn(),
    harnessListeners: new Set<(id: string) => void>(),
    /** `harnessRevision('antigravity')`: a test that means a real change moves it. */
    revision: { value: 'r1' },
    emitEvent: vi.fn(),
    logger: {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      isEnabled: () => false
    }
  }))
vi.mock('../../services/logger', () => ({ logger }))
vi.mock('../../acp/kill-tree', () => ({
  killTreeNow,
  readProcessTable: async () => [],
  treeFromTable: (pid: number, leadsGroup: boolean) => ({ pid, leadsGroup, members: [] }),
  mergeSnapshots: (_earlier: unknown, later: unknown) => later,
  stopProcess: () => {},
  killVerified: (snapshot: { pid: number; leadsGroup: boolean }, agentAlive: boolean) => {
    if (agentAlive) killTreeNow(snapshot.pid, snapshot.leadsGroup)
    else treeReaped(snapshot.pid)
  }
}))
vi.mock('../../services/process-tree', () => ({ killProcessTree }))
vi.mock('../../harness/resolve', async (original) => ({
  ...(await original<typeof import('../../harness/resolve')>()),
  harnessUnavailableMessage: () => 'Antigravity was not found',
  harnessRevision: () => revision.value,
  onHarnessChanged: (fn: (id: string) => void) => {
    harnessListeners.add(fn)
    return () => harnessListeners.delete(fn)
  },
  resolveHarness: vi.fn(),
  harnessAvailable: vi.fn(() => false)
}))
vi.mock('../../services/persisted-sessions-dir', () => ({
  PERSISTED_SESSIONS_DIR: '/claudeui-test/persisted-sessions'
}))
vi.mock('../../services/sync-host', async (original) => ({
  ...(await original<typeof import('../../services/sync-host')>()),
  emitEvent,
  addExtraSink: vi.fn(),
  removeExtraSink: vi.fn(),
  extraSinks: () => new Set()
}))
vi.mock('../../services/db', () => ({
  dispatchedCostsByRouting: () => [],
  getAgyConversationMeta: () => undefined,
  unionAgyMcpNames: vi.fn(),
  incrementAgyTokenTotals: vi.fn()
}))

/**
 * The real `hooks.json` watch, plus a handle on its callback: a test that changes the file fires
 * it itself, so it never races the watch's arming (FSEvents latency, the poll's first stat), which
 * made H5 flaky under parallel runs. The watch itself is covered in `agy-hook.test.ts`.
 */
const watched = vi.hoisted(() => [] as Array<() => void>)
/** The files each watch was asked to watch (N-6). */
const watchedFiles = vi.hoisted(() => [] as Array<readonly string[]>)
vi.mock('../agy-hooks-file', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../agy-hooks-file')>()
  return {
    ...actual,
    watchAgyHooks: (files: readonly string[], onChange: () => void, pollMs?: number) => {
      watched.push(onChange)
      watchedFiles.push([...files])
      return actual.watchAgyHooks(files, onChange, pollMs)
    }
  }
})

import {
  AGY_AUX_DENY_REASON,
  AGY_AUX_TIMEOUT_MS,
  AUX_MAX_JOB_MS,
  AgyAuxError,
  AgyAuxHost,
  auxUpdateProblem,
  type AgyAuxHostDeps,
  type AgyAuxJobApi
} from '../agy-aux'
import {
  agyHolders,
  beginAgyDelete,
  claimAgyConversation,
  onAgyConversationChanged,
  quiesceAgyConversation,
  resetAgyActivityForTests
} from '../agy-activity'
import { AGY_GEMINI_DIR_ENV as DIRS_ENV, agyDataDirs } from '../agy-data-dirs'
import {
  AGY_CONVERSATION_BUSY,
  AGY_CONVERSATION_DELETING,
  AGY_GEMINI_DIR_ENV as SESSION_ENV,
  AntigravitySession
} from '../AntigravitySession'
import { AgyHostedRecords } from '../agy-hosted-records'
import { AgyGate, type AgyGateLaunch, type AgyGateOptions, type AgySessionGate } from '../agy-gate'
import {
  AGY_HOOK_ENV,
  AGY_HOOK_KEY,
  AGY_NO_CWD_IN_PATH_ENV,
  agyHooksEntry
} from '../agy-hook-source'
import { agyHooksPath } from '../agy-hooks-file'
import { acpSpawnSpec, type AcpConnection, type AcpSpawnOptions } from '../../acp/AcpConnection'
import {
  connect as connectFake,
  FAKE_PID_BASE,
  FakeChild,
  tick,
  type FakeAgent
} from '../../acp/__tests__/fake-agent'
import type { HarnessLaunch } from '../../../shared/harness-types'
import type { EngineSpawnOptions } from '../../providers/ISession'

const NEUTRAL = '/claudeui-test/persisted-sessions'
const WS = '/workspace/demo'
const A = '2bcc376d-0000-4000-8000-00000000000a'
const B = '2bcc376d-0000-4000-8000-00000000000b'
const NEW_ID = '2bcc376d-0000-4000-8000-0000000000ee'

/** A managed launch: ClaudeUI's own copy carries the auto-update switch (agy-locate.ts). */
const MANAGED: HarnessLaunch = {
  command: '/store/antigravity',
  args: [],
  env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }
}

const INIT = {
  protocolVersion: 1,
  agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, load: {} } },
  agentInfo: { name: 'Antigravity ACP Server', version: agyManifest.tested },
  authMethods: [{ id: 'oauth-personal', name: 'Log in with Google' }]
}

/** What an auxiliary process must never be sent (rule 1, §5.3). */
const FORBIDDEN = [
  'session/prompt',
  'session/set_mode',
  'session/set_config_option',
  'session/close',
  'session/cancel',
  'session/resume',
  'authenticate',
  'logout'
]

// ---------------------------------------------------------------------------
// Fake agy processes
// ---------------------------------------------------------------------------

interface FakeAgy {
  agent: FakeAgent
  conn: AcpConnection
  child: FakeChild
  launch: HarnessLaunch
  opts: AcpSpawnOptions
  /** agy exits on stdin EOF (it does); false: it ignores EOF. */
  exitOnEof: boolean
  /** false: even SIGKILL does not end it (the M1 bound). */
  diesOnKill: boolean
  gone: boolean
}

const processes = new Map<number, FakeAgy>()
/** Pids no OS hands out: nothing here may ever name a real process. */
let nextPid = FAKE_PID_BASE + 10_000
/** Spawns and exits in order (m-5: one process at a time). */
const timeline: string[] = []

function die(p: FakeAgy, code: number | null, signal: NodeJS.Signals | null): void {
  if (p.gone) return
  p.gone = true
  timeline.push(`exit ${p.child.pid}`)
  p.agent.end()
  p.child.exit(code, signal)
}

function spawnFake(
  launch: HarnessLaunch,
  opts: AcpSpawnOptions,
  { exitOnEof = true, diesOnKill = true }: { exitOnEof?: boolean; diesOnKill?: boolean } = {}
): FakeAgy {
  const child = new FakeChild()
  child.pid = nextPid++
  // The fake process table and exits above model agy's POSIX lifecycle, even on Windows CI.
  const { agent, conn } = connectFake(child, undefined, 'linux')
  const p: FakeAgy = { agent, conn, child, launch, opts, exitOnEof, diesOnKill, gone: false }
  agent.stdin.on('end', () => {
    if (p.exitOnEof) die(p, 0, null)
  })
  processes.set(child.pid, p)
  timeline.push(`spawn ${child.pid}`)
  return p
}

function reply(agent: FakeAgent, frame: Record<string, any>, result: unknown): void {
  agent.send({ jsonrpc: '2.0', id: frame.id, result })
}

function frameLine(message: object): string {
  return JSON.stringify(message) + '\n'
}

function updateLine(sessionId: string, update: object): string {
  return frameLine({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } })
}

function update(agent: FakeAgent, sessionId: string, body: object): void {
  agent.raw(updateLine(sessionId, body))
}

/** Answers one frame an auxiliary process got (initialize is answered for every process). */
type Responder = (frame: Record<string, any>, p: FakeAgy) => void | Promise<void>

const defaultResponder: Responder = (frame, p) => {
  if (frame.method === 'session/list') reply(p.agent, frame, { sessions: [] })
  else if (frame.method === 'session/load') reply(p.agent, frame, {})
  else if (frame.method === 'session/new') reply(p.agent, frame, { sessionId: NEW_ID })
}

function serve(p: FakeAgy, respond: Responder): void {
  void (async () => {
    for (;;) {
      const frame = await p.agent.next()
      if (frame.method === 'initialize') reply(p.agent, frame, INIT)
      else if (typeof frame.method === 'string') await respond(frame, p)
    }
  })()
}

/** The replay of one short conversation (P-H1: per turn user, thought, final tool call, answer). */
function replayLines(sessionId: string): string {
  return [
    updateLine(sessionId, {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: 'list files' }
    }),
    updateLine(sessionId, {
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'thinking' }
    }),
    updateLine(sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: 'call_1',
      title: 'Run ls',
      kind: 'execute',
      status: 'completed',
      rawOutput: { output: 'a\nb', exit_code: 0 }
    }),
    updateLine(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'two files' }
    })
  ].join('')
}

/** The updates agy sends right after a load's response (P-H4, cap 120). */
function trailingLines(sessionId: string): string {
  return [
    updateLine(sessionId, { sessionUpdate: 'available_commands_update', availableCommands: [] }),
    updateLine(sessionId, { sessionUpdate: 'usage_update', used: 1200, size: 1048576 }),
    updateLine(sessionId, { sessionUpdate: 'session_info_update', title: 'Files' })
  ].join('')
}

// ---------------------------------------------------------------------------
// Gates
// ---------------------------------------------------------------------------

/** The aux host's gate as a stand-in: what it was built with, and a start that can fail. */
class FakeAuxGate implements AgySessionGate {
  readonly records = new AgyHostedRecords()
  approveHosted() {
    return false
  }
  active = false
  disposed = 0
  problem: string | undefined = undefined
  failStart: string | null = null
  constructor(readonly opts: AgyGateOptions) {}
  async start(): Promise<AgyGateLaunch> {
    if (this.failStart) throw new Error(this.failStart)
    this.active = true
    return {
      args: this.opts.passGeminiDir ? ['--gemini-dir', this.opts.geminiDir] : [],
      env: {
        [AGY_HOOK_ENV.hook]: '/hook.cjs',
        [AGY_HOOK_ENV.node]: '/node',
        [AGY_HOOK_ENV.url]: 'http://127.0.0.1:1',
        [AGY_HOOK_ENV.token]: 't'
      }
    }
  }
  verify() {
    return this.problem
  }
  arm() {}
  setStopping() {}
  toolEvent() {}
  permissionRequested() {
    return false
  }
  cardFor() {
    return undefined
  }
  factsHold() {
    return false
  }
  dispose() {
    this.disposed++
    this.active = false
  }
}

/** A live session's gate: every call seen, nothing to decide (the session specs cover that). */
class FakeSessionGate extends FakeAuxGate {
  override async start(): Promise<AgyGateLaunch> {
    this.active = true
    return { args: [], env: { [AGY_HOOK_ENV.hook]: '/hook.cjs' } }
  }
  override permissionRequested() {
    return true
  }
}

let base: string
beforeAll(() => {
  base = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'agy-aux-')))
})
afterAll(() => rmSync(base, { recursive: true, force: true }))

let treeSeq = 0
/** A fresh temp gemini dir and hook folder for the real gate. */
function gateTree(): { gem: string; hookDir: string; neutral: string } {
  const root = path.join(base, `t${++treeSeq}`)
  const neutral = path.join(root, 'persisted-sessions')
  mkdirSync(neutral, { recursive: true })
  return { gem: path.join(root, 'gem'), hookDir: path.join(root, 'hook'), neutral }
}

function realGate(tree: { hookDir: string }, made: AgyGate[] = []) {
  return (opts: AgyGateOptions): AgySessionGate => {
    const gate = new AgyGate({
      ...opts,
      hookBaseDir: tree.hookDir,
      chooseRuntime: async () => ({ kind: 'node', path: process.execPath, version: '24.0.0' }),
      pollMs: 50,
      entrySelfTest: async () => undefined
    })
    made.push(gate)
    return gate
  }
}

function post(
  url: string,
  token: string,
  payload: unknown
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      `${url}/pre-tool`,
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

// ---------------------------------------------------------------------------
// Hosts
// ---------------------------------------------------------------------------

interface HostHarness {
  host: AgyAuxHost
  spawned: FakeAgy[]
  gates: FakeAuxGate[]
  /** The gemini dir the next job's `agyDataDirs()` names. */
  dir: { value: string }
}

const hosts: AgyAuxHost[] = []
const auxProcesses: FakeAgy[] = []

function makeHost(
  over: Partial<AgyAuxHostDeps> & {
    respond?: Responder
    exitOnEof?: boolean
    diesOnKill?: boolean
  } = {}
): HostHarness {
  const { respond = defaultResponder, exitOnEof, diesOnKill, ...deps } = over
  const spawned: FakeAgy[] = []
  const gates: FakeAuxGate[] = []
  const dir = { value: path.join(base, 'gem-default') }
  const host = new AgyAuxHost({
    locate: () => ({ launch: MANAGED, version: agyManifest.tested }),
    connect: async (launch, opts) => {
      const p = spawnFake(launch, opts, { exitOnEof, diesOnKill })
      spawned.push(p)
      auxProcesses.push(p)
      serve(p, respond)
      return p.conn
    },
    createGate: (opts) => {
      const gate = new FakeAuxGate(opts)
      gates.push(gate)
      return gate
    },
    dataDirs: () => agyDataDirs(dir.value),
    cwd: NEUTRAL,
    lingerMs: 60_000,
    lifetimeMs: 60_000,
    evictGraceMs: 50,
    exitWaitMs: 300,
    ...deps
  })
  hosts.push(host)
  return { host, spawned, gates, dir }
}

const list = (api: AgyAuxJobApi) => api.listSessions()
const LIST = { label: 'list', timeoutMs: AGY_AUX_TIMEOUT_MS.list }

function methods(p: FakeAgy | undefined): string[] {
  if (!p) return []
  return p.agent.received.filter((f) => typeof f.method === 'string').map((f) => f.method)
}

async function until(check: () => boolean, ms = 2000): Promise<void> {
  await vi.waitFor(() => expect(check()).toBe(true), { timeout: ms, interval: 5 })
}

/** A detection run that found agy changed: the revision moves, then the resolver rings. */
function changeHarness(): void {
  revision.value = `r${Number(revision.value.slice(1)) + 1}`
  for (const fn of harnessListeners) fn('antigravity')
}

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => {}
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

beforeEach(() => {
  killTreeNow.mockReset()
  treeReaped.mockReset()
  killProcessTree.mockReset()
  emitEvent.mockClear()
  for (const fn of [logger.debug, logger.info, logger.warn, logger.error]) fn.mockClear()
  timeline.length = 0
  killTreeNow.mockImplementation((pid: number) => {
    const p = processes.get(pid)
    if (p && p.diesOnKill) die(p, null, 'SIGKILL')
  })
})

afterEach(async () => {
  for (const host of hosts.splice(0)) host.stop()
  // Rule 1, every test: no auxiliary process was ever sent a turn, a config change, a close or a
  // sign-out (the job API cannot express one; this proves nothing else did either).
  for (const p of auxProcesses.splice(0)) {
    expect(methods(p).filter((m) => FORBIDDEN.includes(m))).toEqual([])
  }
  for (const p of processes.values()) die(p, 0, null)
  processes.clear()
  for (const session of sessions.splice(0)) session.dispose()
  resetAgyActivityForTests()
  harnessListeners.clear()
  vi.unstubAllEnvs()
})

// ---------------------------------------------------------------------------
// A live session on the same registry
// ---------------------------------------------------------------------------

const sessions: AntigravitySession[] = []

function makeLive(
  opts: EngineSpawnOptions,
  { exitOnEof = true, diesOnKill = true }: { exitOnEof?: boolean; diesOnKill?: boolean } = {}
) {
  const spawned: FakeAgy[] = []
  const waiters: Array<() => void> = []
  const connect = vi.fn(async (launch: HarnessLaunch, spawnOpts: AcpSpawnOptions) => {
    const p = spawnFake(launch, spawnOpts, { exitOnEof, diesOnKill })
    spawned.push(p)
    for (const wake of waiters.splice(0)) wake()
    return p.conn
  })
  const createGate = vi.fn((gateOpts: AgyGateOptions) => new FakeSessionGate(gateOpts))
  const session = new AntigravitySession('rid', null, WS, opts, {
    geminiDir: gateTree().gem,
    startHosted: async () => ({
      entry: { name: 'claudeui', command: 'fake', args: [], env: [] },
      ready: false,
      close: async () => {}
    }),
    locate: () => ({ launch: MANAGED, version: agyManifest.tested }),
    connect,
    createGate
  })
  sessions.push(session)
  return {
    session,
    spawned,
    connect,
    createGate,
    agy: async (index = 0): Promise<FakeAgy> => {
      while (spawned.length <= index) await new Promise<void>((r) => waiters.push(r))
      return spawned[index]
    }
  }
}

async function expectRequest(agent: FakeAgent, method: string): Promise<Record<string, any>> {
  const frame = await agent.next()
  expect(frame.method).toBe(method)
  return frame
}

/** The rest of a live handshake after `session/new`/`resume`, through the turn's prompt. */
async function finishLiveHandshake(agent: FakeAgent, start: Record<string, any>, resume: boolean) {
  reply(agent, start, {
    ...(resume ? {} : { sessionId: A }),
    modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] }
  })
  reply(agent, await expectRequest(agent, 'session/set_mode'), {})
  return expectRequest(agent, 'session/prompt')
}

const channelPayloads = (channel: string): any[] =>
  emitEvent.mock.calls.filter(([c]) => c === channel).map(([, args]) => (args as unknown[])[1])

// ---------------------------------------------------------------------------

describe('AgyAuxHost — the spawn (§1.4, §7)', () => {
  it('runs agy acp with --gemini-dir under the override, in the neutral cwd, detached; withLaunch keeps the managed env; the gate env rides along; ANTIGRAVITY_* never', async () => {
    const tree = gateTree()
    // Hermetic: an agent shell exports it (#332); off Windows the launch must not add it.
    vi.stubEnv(AGY_NO_CWD_IN_PATH_ENV, undefined)
    vi.stubEnv('ANTIGRAVITY_GEMINI_DIR', '/somewhere/else')
    vi.stubEnv('ANTIGRAVITY_APP_DATA_DIR', 'other')
    const { host, spawned } = makeHost({
      createGate: realGate(tree),
      dataDirs: () => agyDataDirs(tree.gem),
      cwd: tree.neutral
    })
    await expect(host.run(list, LIST)).resolves.toEqual({ sessions: [] })
    expect(spawned).toHaveLength(1)
    const { launch, opts } = spawned[0]
    expect(opts.cwd).toBe(tree.neutral)
    expect(opts.detached).toBe(true)
    // What the process really gets: `AcpConnection.spawn`'s composition through `withLaunch`.
    const spec = acpSpawnSpec(launch, opts, process.env)
    expect(spec.command).toBe('/store/antigravity')
    expect(spec.args).toEqual(['acp', '--disable-telemetry', '--gemini-dir', tree.gem])
    expect(spec.env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true')
    for (const key of Object.values(AGY_HOOK_ENV)) expect(spec.env[key]).toBeTruthy()
    expect(Object.keys(spec.env).filter((k) => k.startsWith('ANTIGRAVITY_'))).toEqual([])
    expect(spec.env[AGY_NO_CWD_IN_PATH_ENV]).toBe(process.platform === 'win32' ? '1' : undefined)
    // The owner's ruling (m9 re-ruled): the aux spawn installs ClaudeUI's entry as a live one does.
    expect(JSON.parse(readFileSync(agyHooksPath(tree.gem), 'utf8'))[AGY_HOOK_KEY]).toEqual(
      agyHooksEntry()
    )
  })

  it('passes no --gemini-dir without the override', async () => {
    const tree = gateTree()
    const { host, spawned } = makeHost({
      createGate: realGate(tree),
      // agy's default folder, stood in for by a temp one (never the real ~/.gemini).
      dataDirs: () => ({ ...agyDataDirs(tree.gem), passGeminiDir: false, geminiDirArgs: [] }),
      cwd: tree.neutral
    })
    await host.run(list, LIST)
    expect(acpSpawnSpec(spawned[0].launch, spawned[0].opts, {}).args).toEqual([
      'acp',
      '--disable-telemetry'
    ])
  })

  it('with no agy, rejects with the harness message and spawns nothing', async () => {
    const { host, spawned, gates } = makeHost({ locate: () => null })
    const err = await host.run(list, LIST).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(AgyAuxError)
    expect(err).toMatchObject({ kind: 'not-installed', message: 'Antigravity was not found' })
    expect(spawned).toEqual([])
    expect(gates).toEqual([])
  })

  it('the gemini-dir variable lives in agy-data-dirs; the session module re-exports it', () => {
    expect(SESSION_ENV).toBe(DIRS_ENV)
  })
})

describe('AgyAuxHost — lifecycle', () => {
  it('serves queued jobs FIFO on one process, then the linger ends it by stdin EOF', async () => {
    const { host, spawned, gates } = makeHost({ lingerMs: 40 })
    const order: string[] = []
    const one = host.run(async (api) => {
      order.push('one')
      return api.listSessions()
    }, LIST)
    const two = host.run(async (api) => {
      order.push('two')
      return api.listSessions()
    }, LIST)
    await Promise.all([one, two])
    expect(order).toEqual(['one', 'two'])
    expect(spawned).toHaveLength(1)
    expect(methods(spawned[0])).toEqual(['initialize', 'session/list', 'session/list'])
    expect(host.isWarm()).toBe(true)
    await until(() => spawned[0].gone)
    expect(spawned[0].agent.stdinEnded).toBe(true)
    expect(killTreeNow).not.toHaveBeenCalled()
    expect(host.isWarm()).toBe(false)
    // The gate goes with the process.
    await until(() => gates[0].disposed > 0)
    await host.run(list, LIST)
    expect(spawned).toHaveLength(2)
  })

  it('ends at once on an Antigravity harness change (not another engine’s); the next job spawns anew', async () => {
    const { host, spawned } = makeHost()
    host.start()
    host.start()
    expect(harnessListeners.size).toBe(1)
    await host.run(list, LIST)
    for (const fn of harnessListeners) fn('pi')
    await tick()
    expect(spawned[0].agent.stdinEnded).toBe(false)
    changeHarness()
    await until(() => spawned[0].gone)
    await host.run(list, LIST)
    expect(spawned).toHaveLength(2)
  })

  it('ends before the next job when the gemini dir changed, and spawns for the new one', async () => {
    const { host, spawned, dir } = makeHost()
    await host.run(list, LIST)
    dir.value = path.join(base, 'gem-moved')
    expect(host.isWarm()).toBe(false)
    await host.run(list, LIST)
    expect(spawned[0].gone).toBe(true)
    expect(spawned).toHaveLength(2)
    expect(spawned[1].opts.args).toEqual(['acp', '--disable-telemetry', '--gemini-dir', dir.value])
  })

  it('at the lifetime cap, drains: the running job finishes, then the process ends; the next job gets a new one', async () => {
    const { host, spawned } = makeHost({ lifetimeMs: 30 })
    const result = await host.run(async (api) => {
      await new Promise((r) => setTimeout(r, 80))
      return api.listSessions()
    }, LIST)
    expect(result).toEqual({ sessions: [] })
    await until(() => spawned[0].gone)
    expect(killTreeNow).not.toHaveBeenCalled()
    await host.run(list, LIST)
    expect(spawned).toHaveLength(2)
  })

  it('dispose() ends the process and waits for its exit; the host stays usable', async () => {
    const { host, spawned } = makeHost()
    await host.run(list, LIST)
    await host.dispose()
    expect(spawned[0].gone).toBe(true)
    await host.run(list, LIST)
    expect(spawned).toHaveLength(2)
  })

  it('a ride-only job (the list poll, P-X3) never spawns: cold without a process, run on one that is up', async () => {
    const { host, spawned, gates } = makeHost()
    const ride = { ...LIST, rideOnly: true }
    await expect(host.run(list, ride)).rejects.toMatchObject({ kind: 'cold' })
    expect(spawned).toEqual([])
    expect(gates).toEqual([])
    await host.run(list, LIST)
    await expect(host.run(list, ride)).resolves.toEqual({ sessions: [] })
    expect(spawned).toHaveLength(1)
    // Once the reader has ended, a ride does not start another.
    await host.dispose()
    await expect(host.run(list, ride)).rejects.toMatchObject({ kind: 'cold' })
    expect(spawned).toHaveLength(1)
  })

  it('stop() refuses queued and new jobs and ends the process', async () => {
    const { host, spawned } = makeHost()
    const gate = deferred()
    const running = host.run(async (api) => {
      await api.listSessions()
      await gate.promise
      return 'never'
    }, LIST)
    const queued = host.run(list, LIST)
    await until(() => methods(spawned[0]).includes('session/list'))
    host.stop()
    await expect(queued).rejects.toMatchObject({ kind: 'stopped' })
    await expect(running).rejects.toMatchObject({ kind: 'stopped' })
    await expect(host.run(list, LIST)).rejects.toMatchObject({ kind: 'stopped' })
    await until(() => spawned[0].gone)
    expect(spawned).toHaveLength(1)
  })

  it('passes an agy error answer through to the job (e.g. -32000, signed out)', async () => {
    const { host } = makeHost({
      respond: (frame, p) => {
        p.agent.send({
          jsonrpc: '2.0',
          id: frame.id,
          error: { code: -32000, message: 'Authentication required' }
        })
      }
    })
    await expect(host.run(list, LIST)).rejects.toMatchObject({
      name: 'AcpRpcError',
      code: -32000
    })
  })
})

describe('AgyAuxHost — the deny-all gate (ADR-126; Q7 "Aux gate")', () => {
  it('installs the entry, hands agy its gate environment, and answers every hook call deny', async () => {
    const tree = gateTree()
    const made: AgyGate[] = []
    const { host, spawned } = makeHost({
      createGate: realGate(tree, made),
      dataDirs: () => agyDataDirs(tree.gem),
      cwd: tree.neutral
    })
    await host.run(list, LIST)
    // N-6: the aux gate watches the global hooks.json and the neutral cwd's workspace one.
    expect(watchedFiles.at(-1)).toEqual([
      agyHooksPath(tree.gem),
      path.join(tree.neutral, '.agents', 'hooks.json')
    ])
    const env = spawned[0].opts.env ?? {}
    expect(Object.values(AGY_HOOK_ENV).every((key) => typeof env[key] === 'string')).toBe(true)
    const answer = await post(env[AGY_HOOK_ENV.url]!, env[AGY_HOOK_ENV.token]!, {
      hookEventName: 'PreToolUse',
      conversationId: A,
      rootConversationId: A,
      toolCall: { id: 'call_1', name: 'read_file', args: { Path: '/etc/hosts' } }
    })
    expect(answer.status).toBe(200)
    expect(JSON.parse(answer.body)).toEqual({ decision: 'deny', reason: AGY_AUX_DENY_REASON })
    expect(made[0].verify()).toBeUndefined()
    // m-3: a hook call is the proof a turn runs in the reader. Answered deny first, then killed.
    await until(() => killTreeNow.mock.calls.length > 0)
    expect(killTreeNow).toHaveBeenCalledWith(spawned[0].child.pid, false)
    expect(host.isWarm()).toBe(false)
  })

  it('a gate that cannot start (no Node runtime) spawns nothing, and the job gets the reason', async () => {
    const tree = gateTree()
    const { host, spawned } = makeHost({
      createGate: (opts) =>
        new AgyGate({
          ...opts,
          hookBaseDir: tree.hookDir,
          chooseRuntime: async () => ({ kind: 'none', reason: 'no node on PATH' })
        }),
      dataDirs: () => agyDataDirs(tree.gem),
      cwd: tree.neutral
    })
    const err = await host.run(list, LIST).catch((e: unknown) => e)
    expect(err).toMatchObject({ kind: 'gate' })
    expect((err as Error).message).toMatch(
      /permission gate is unavailable.*Node runtime.*no node on PATH/
    )
    expect(spawned).toEqual([])
  })

  it('an unparsable hooks.json: the job fails naming the file, nothing spawned, the file untouched', async () => {
    const tree = gateTree()
    mkdirSync(path.join(tree.gem, 'config'), { recursive: true })
    writeFileSync(agyHooksPath(tree.gem), '{ nope')
    const { host, spawned } = makeHost({
      createGate: realGate(tree),
      dataDirs: () => agyDataDirs(tree.gem),
      cwd: tree.neutral
    })
    const err = await host.run(list, LIST).catch((e: unknown) => e)
    expect(err).toMatchObject({ kind: 'gate' })
    expect((err as Error).message).toContain(agyHooksPath(tree.gem))
    expect(spawned).toEqual([])
    expect(readFileSync(agyHooksPath(tree.gem), 'utf8')).toBe('{ nope')
  })

  it('the gate is disposed with the process (its listener is gone)', async () => {
    const tree = gateTree()
    const made: AgyGate[] = []
    const { host, spawned } = makeHost({
      createGate: realGate(tree, made),
      dataDirs: () => agyDataDirs(tree.gem),
      cwd: tree.neutral,
      lingerMs: 20
    })
    await host.run(list, LIST)
    const env = spawned[0].opts.env ?? {}
    expect(made[0].active).toBe(true)
    await until(() => spawned[0].gone)
    await until(() => !made[0].active)
    await expect(post(env[AGY_HOOK_ENV.url]!, env[AGY_HOOK_ENV.token]!, {})).rejects.toThrow()
  })

  it('a hooks.json that stops carrying the entry while a job runs trips and kills the process', async () => {
    const tree = gateTree()
    const { host, spawned } = makeHost({
      createGate: realGate(tree),
      dataDirs: () => agyDataDirs(tree.gem),
      cwd: tree.neutral
    })
    const never = deferred()
    const running = host.run(async (api) => {
      await api.listSessions()
      await never.promise
    }, LIST)
    await until(() => methods(spawned[0]).includes('session/list'))
    const failed = running.catch((e: unknown) => e)
    writeFileSync(agyHooksPath(tree.gem), '{ broken')
    // The watch saw the change (fired here, not raced: see `watched`).
    watched.at(-1)!()
    const err = await failed
    expect(err).toMatchObject({ kind: 'trip' })
    expect((err as Error).message).toContain('not valid JSON')
    expect(killTreeNow).toHaveBeenCalledWith(spawned[0].child.pid, false)
  })

  it('re-verifies before each job: a problem kills the warm process, and the next spawn gets a new gate', async () => {
    const { host, spawned, gates } = makeHost()
    await host.run(list, LIST)
    gates[0].problem = '/g/config/hooks.json no longer carries ClaudeUI’s entry'
    await host.run(list, LIST)
    expect(killTreeNow).toHaveBeenCalledWith(spawned[0].child.pid, false)
    expect(spawned).toHaveLength(2)
    expect(gates).toHaveLength(2)
  })
})

describe('AgyAuxHost — safety rules (§1.3; Q7 "Aux rules")', () => {
  it('rule 1 (m8): the job API offers list, load, new and updates only', async () => {
    // Compile-time: adding a forbidden member to the API type fails the typecheck here.
    type Forbidden =
      | 'prompt'
      | 'setMode'
      | 'setConfigOption'
      | 'closeSession'
      | 'cancel'
      | 'resumeSession'
      | 'authenticate'
      | 'logout'
      | 'connection'
      | 'client'
    const noForbidden: [Extract<keyof AgyAuxJobApi, Forbidden>] extends [never] ? true : false =
      true
    expect(noForbidden).toBe(true)
    const { host } = makeHost()
    const api = await host.run(async (job) => job, LIST)
    expect(Object.keys(api).sort()).toEqual([
      'init',
      'listSessions',
      'loadSession',
      'newSession',
      'onSessionUpdate'
    ])
    expect(Object.isFrozen(api)).toBe(true)
    // @ts-expect-error — there is no prompt on the job API
    expect(api.prompt).toBeUndefined()
    // Over once its job ended.
    await expect(api.listSessions()).rejects.toMatchObject({ kind: 'stopped' })
  })

  it('rule 2: a permission request is answered cancelled, then the tree is killed', async () => {
    let answeredBeforeKill = false
    const { host, spawned } = makeHost({
      respond: (frame, p) => {
        if (frame.method !== 'session/load') return defaultResponder(frame, p)
        p.agent.send({
          jsonrpc: '2.0',
          id: '1',
          method: 'session/request_permission',
          params: {
            sessionId: A,
            toolCall: { toolCallId: 'call_9', title: 'Run rm' },
            options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }]
          }
        })
      }
    })
    killTreeNow.mockImplementation((pid: number) => {
      const p = processes.get(pid)!
      answeredBeforeKill = p.agent.received.some(
        (f) => f.id === '1' && f.result?.outcome?.outcome === 'cancelled'
      )
      die(p, null, 'SIGKILL')
    })
    const err = await host.run((api) => api.loadSession(A), LIST).catch((e: unknown) => e)
    expect(err).toMatchObject({ kind: 'trip' })
    expect((err as Error).message).toContain('asked permission')
    // The kill follows the answer (the next macrotask), so the answer reaches agy first.
    await until(() => killTreeNow.mock.calls.length > 0)
    expect(killTreeNow).toHaveBeenCalledWith(spawned[0].child.pid, false)
    expect(answeredBeforeKill).toBe(true)
  })

  it('rule 3: replay inside the load window and the trailing updates pass; the window closes at the response frame', async () => {
    const { host, spawned } = makeHost({
      respond: (frame, p) => {
        if (frame.method !== 'session/load') return defaultResponder(frame, p)
        // One chunk: the replay, the response, the trailing updates (cap 120's order).
        p.agent.raw(
          replayLines(A) +
            frameLine({ jsonrpc: '2.0', id: frame.id, result: { modes: null } }) +
            trailingLines(A)
        )
      }
    })
    const kinds = await host.run(async (api) => {
      const seen: string[] = []
      api.onSessionUpdate((sessionId, u) => {
        if (sessionId === A) seen.push(u.sessionUpdate)
      })
      await api.loadSession(A)
      await tick()
      return seen
    }, LIST)
    expect(kinds).toEqual([
      'user_message_chunk',
      'agent_thought_chunk',
      'tool_call',
      'agent_message_chunk',
      'available_commands_update',
      'usage_update',
      'session_info_update'
    ])
    expect(killTreeNow).not.toHaveBeenCalled()
    // M5: the load ran in the neutral cwd, and nothing closed it.
    const load = spawned[0].agent.received.find((f) => f.method === 'session/load')!
    expect(load.params).toEqual({ sessionId: A, cwd: NEUTRAL, mcpServers: [] })
  })

  it('rule 3: a non-final tool_call right after the response frame (same chunk) kills the tree', async () => {
    const { host, spawned } = makeHost({
      respond: (frame, p) => {
        if (frame.method !== 'session/load') return defaultResponder(frame, p)
        p.agent.raw(
          frameLine({ jsonrpc: '2.0', id: frame.id, result: {} }) +
            updateLine(A, {
              sessionUpdate: 'tool_call',
              toolCallId: 'call_2',
              title: 'Run sleep',
              status: 'in_progress'
            })
        )
      }
    })
    const seen: string[] = []
    const result = host.run(async (api) => {
      api.onSessionUpdate((_s, u) => seen.push(u.sessionUpdate))
      await api.loadSession(A)
      await tick()
      return 'loaded'
    }, LIST)
    await expect(result).rejects.toMatchObject({ kind: 'trip' })
    expect(killTreeNow).toHaveBeenCalledWith(spawned[0].child.pid, false)
    // The job never saw the tripping frame.
    expect(seen).toEqual([])
  })

  it('rule 3 (m7): a user_message_chunk outside any window kills the idle process', async () => {
    const { host, spawned } = makeHost()
    await host.run((api) => api.loadSession(A), LIST)
    expect(host.isWarm()).toBe(true)
    update(spawned[0].agent, A, {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: '[scheduled] check the build' }
    })
    await until(() => killTreeNow.mock.calls.length > 0)
    expect(host.isWarm()).toBe(false)
  })

  it('rule 3 (m7): a frame for another conversation during a load’s window kills the tree (per session)', async () => {
    const { host } = makeHost({
      respond: (frame, p) => {
        if (frame.method !== 'session/load') return defaultResponder(frame, p)
        p.agent.raw(
          updateLine(B, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'x' }
          })
        )
      }
    })
    await expect(host.run((api) => api.loadSession(A), LIST)).rejects.toMatchObject({
      kind: 'trip'
    })
    expect(killTreeNow).toHaveBeenCalled()
  })

  it('rule 3 (m7): an earlier job’s conversation gets no replay window from a later load', async () => {
    let loads = 0
    const { host } = makeHost({
      respond: (frame, p) => {
        if (frame.method !== 'session/load') return defaultResponder(frame, p)
        loads++
        if (loads === 1) return reply(p.agent, frame, {})
        // During B's window: an allowed update for A passes, a replay kind for A does not.
        p.agent.raw(
          updateLine(A, { sessionUpdate: 'usage_update', used: 1, size: 2 }) +
            updateLine(A, {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'late' }
            })
        )
      }
    })
    await host.run((api) => api.loadSession(A), LIST)
    await expect(host.run((api) => api.loadSession(B), LIST)).rejects.toMatchObject({
      kind: 'trip'
    })
    expect(killTreeNow).toHaveBeenCalledTimes(1)
  })

  it('rule 3, the classifier: allowlist anywhere, final tool states and other kinds in the window (m-8, N-5), unknown conversations never', () => {
    const known = new Set([A])
    expect(auxUpdateProblem(A, 'usage_update', known, new Set())).toBeUndefined()
    expect(auxUpdateProblem(A, 'current_mode_update', known, new Set())).toBeUndefined()
    expect(auxUpdateProblem(A, 'tool_call', known, new Set([A]), 'completed')).toBeUndefined()
    expect(auxUpdateProblem(A, 'tool_call_update', known, new Set([A]), 'failed')).toBeUndefined()
    // R2-1: a replayed call without a final status passes; an unfinished update trips.
    expect(auxUpdateProblem(A, 'tool_call', known, new Set([A]))).toBeUndefined()
    expect(auxUpdateProblem(A, 'tool_call', known, new Set([A]), 'in_progress')).toBeUndefined()
    expect(auxUpdateProblem(A, 'tool_call_update', known, new Set([A]))).toMatch(
      /during its history replay/
    )
    expect(auxUpdateProblem(A, 'tool_call', known, new Set(), 'completed')).toMatch(
      /outside its history replay/
    )
    expect(auxUpdateProblem(A, 'plan', known, new Set([A]))).toBeUndefined()
    expect(auxUpdateProblem(A, 'plan', known, new Set())).toMatch(/outside its history replay/)
    expect(auxUpdateProblem(B, 'usage_update', known, new Set([A]))).toMatch(/never opened/)
    expect(auxUpdateProblem(B, 'user_message_chunk', known, new Set([B]))).toMatch(/never opened/)
  })

  it('rule 4: a job that runs out of time fails and the tree is killed', async () => {
    const { host, spawned } = makeHost({
      respond: (frame, p) => {
        if (frame.method !== 'session/load') return defaultResponder(frame, p)
        // Never answered.
      }
    })
    const err = await host
      .run((api) => api.loadSession(A), { label: `load ${A}`, timeoutMs: 60 })
      .catch((e: unknown) => e)
    expect(err).toMatchObject({ kind: 'timeout' })
    expect((err as Error).message).toContain(`load ${A}`)
    expect(killTreeNow).toHaveBeenCalledWith(spawned[0].child.pid, false)
    // The next job gets a fresh process.
    await host.run(list, LIST)
    expect(spawned).toHaveLength(2)
  })

  it('a new session runs in the neutral cwd; its trailing updates pass (the id is known at the frame)', async () => {
    const { host, spawned } = makeHost({
      respond: (frame, p) => {
        if (frame.method !== 'session/new') return defaultResponder(frame, p)
        p.agent.raw(
          frameLine({ jsonrpc: '2.0', id: frame.id, result: { sessionId: NEW_ID } }) +
            updateLine(NEW_ID, { sessionUpdate: 'usage_update', used: 0, size: 1048576 }) +
            updateLine(NEW_ID, {
              sessionUpdate: 'available_commands_update',
              availableCommands: []
            })
        )
      }
    })
    const created = await host.run(
      async (api) => {
        const res = await api.newSession()
        await tick()
        return res
      },
      { label: 'probe', timeoutMs: AGY_AUX_TIMEOUT_MS.probe }
    )
    expect(created.sessionId).toBe(NEW_ID)
    expect(killTreeNow).not.toHaveBeenCalled()
    const frame = spawned[0].agent.received.find((f) => f.method === 'session/new')!
    expect(frame.params).toEqual({ cwd: NEUTRAL, mcpServers: [] })
    expect(agyHolders(NEW_ID, ['aux'])).toHaveLength(1)
  })

  it('a load claims its conversation first: no load frame is sent for a refused one', async () => {
    const { host, spawned } = makeHost()
    claimAgyConversation(B, { kind: 'live', exited: new Promise(() => {}), killTree: () => {} })
    await expect(host.run((api) => api.loadSession(B), LIST)).rejects.toMatchObject({
      kind: 'held-live'
    })
    await host.run((api) => api.loadSession(A), LIST)
    expect(agyHolders(A, ['aux'])).toHaveLength(1)
    const loads = spawned[0].agent.received.filter((f) => f.method === 'session/load')
    expect(loads.map((f) => f.params.sessionId)).toEqual([A])
  })
})

describe('Evict (M4) and the claim before resume (M1)', () => {
  it('a live start evicts a lingering aux process holding the conversation, with no 10 s wait', async () => {
    const { host, spawned: aux } = makeHost()
    await host.run((api) => api.loadSession(A), LIST)
    expect(host.isWarm()).toBe(true)
    expect(agyHolders(A, ['aux'])).toHaveLength(1)

    const live = makeLive({ resumeSessionId: A })
    const started = Date.now()
    const running = live.session.run('hello')
    const p = await live.agy()
    reply(p.agent, await expectRequest(p.agent, 'initialize'), INIT)
    const resume = await expectRequest(p.agent, 'session/resume')
    expect(Date.now() - started).toBeLessThan(1500)
    // The aux process was ended by EOF and has exited before the resume went out.
    expect(aux[0].agent.stdinEnded).toBe(true)
    expect(aux[0].gone).toBe(true)
    expect(killTreeNow).not.toHaveBeenCalled()
    expect(host.isWarm()).toBe(false)
    expect(agyHolders(A).map((h) => h.kind)).toEqual(['live'])
    await finishLiveHandshake(p.agent, resume, true)
    await running
  })

  it('eviction escalates to SIGKILL when the aux process ignores EOF', async () => {
    const { host, spawned: aux } = makeHost({ exitOnEof: false, evictGraceMs: 40 })
    await host.run((api) => api.loadSession(A), LIST)
    const live = makeLive({ resumeSessionId: A })
    void live.session.run('hello')
    const p = await live.agy()
    reply(p.agent, await expectRequest(p.agent, 'initialize'), INIT)
    await expectRequest(p.agent, 'session/resume')
    expect(killTreeNow).toHaveBeenCalledWith(aux[0].child.pid, false)
    expect(aux[0].gone).toBe(true)
  })

  it('an aux load of a conversation a live session holds is refused; the live session is the source', async () => {
    const live = makeLive({ resumeSessionId: A })
    void live.session.run('hello')
    const p = await live.agy()
    reply(p.agent, await expectRequest(p.agent, 'initialize'), INIT)
    await expectRequest(p.agent, 'session/resume')
    const { host, spawned } = makeHost()
    await expect(host.run((api) => api.loadSession(A), LIST)).rejects.toMatchObject({
      kind: 'held-live'
    })
    expect(methods(spawned[0])).not.toContain('session/load')
  })

  it('a resume in flight is registered: the process holds the conversation before session/resume is answered', async () => {
    const live = makeLive({ resumeSessionId: A })
    void live.session.run('hello')
    const p = await live.agy()
    reply(p.agent, await expectRequest(p.agent, 'initialize'), INIT)
    await expectRequest(p.agent, 'session/resume')
    expect(agyHolders(A, ['live'])).toHaveLength(1)
  })

  it('a new conversation is claimed as soon as session/new names it, and a turn’s end is announced', async () => {
    const changed: Array<string | undefined> = []
    onAgyConversationChanged((id) => changed.push(id))
    const live = makeLive({})
    const running = live.session.run('hello')
    const p = await live.agy()
    reply(p.agent, await expectRequest(p.agent, 'initialize'), INIT)
    const start = await expectRequest(p.agent, 'session/new')
    const prompt = await finishLiveHandshake(p.agent, start, false)
    await running
    expect(agyHolders(A, ['live'])).toHaveLength(1)
    expect(changed).toEqual([])
    reply(p.agent, prompt, { stopReason: 'end_turn' })
    await until(() => changed.length > 0)
    expect(changed).toEqual([A])
  })

  it('the live spawn inherits no ANTIGRAVITY_* variable (m4)', async () => {
    // Hermetic: an agent shell exports it (#332); off Windows the launch must not add it.
    vi.stubEnv(AGY_NO_CWD_IN_PATH_ENV, undefined)
    vi.stubEnv('ANTIGRAVITY_GEMINI_DIR', '/somewhere/else')
    const live = makeLive({})
    void live.session.run('hello')
    const p = await live.agy()
    const env = p.opts.env ?? {}
    expect('ANTIGRAVITY_GEMINI_DIR' in env).toBe(true)
    expect(env.ANTIGRAVITY_GEMINI_DIR).toBeUndefined()
    const spec = acpSpawnSpec(p.launch, p.opts, process.env)
    expect(Object.keys(spec.env).filter((k) => k.startsWith('ANTIGRAVITY_'))).toEqual([])
    expect(spec.env[AGY_NO_CWD_IN_PATH_ENV]).toBe(process.platform === 'win32' ? '1' : undefined)
    expect(spec.env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true')
    expect(spec.env[AGY_HOOK_ENV.hook]).toBe('/hook.cjs')
  })
})

describe('Quiesce (M1) and the delete lock (Q7 "Quiesce")', () => {
  it('a live resume of a locked conversation is refused with a clear message, before any spawn, and never replaced', async () => {
    const release = beginAgyDelete(A)
    const live = makeLive({ resumeSessionId: A })
    await live.session.run('hello')
    expect(channelPayloads('session:error')).toEqual([AGY_CONVERSATION_DELETING])
    expect(live.connect).not.toHaveBeenCalled()
    expect(live.createGate).not.toHaveBeenCalled()
    expect(live.session.getSessionId()).toBe(A)
    release()
  })

  it('a lock taken while the live process starts: its reservation lands, it stops before session/resume', async () => {
    const live = makeLive({ resumeSessionId: A })
    const gateStarted = deferred()
    live.createGate.mockImplementationOnce((opts) => {
      const gate = new FakeSessionGate(opts)
      const start = gate.start.bind(gate)
      gate.start = async () => {
        await gateStarted.promise
        return start()
      }
      return gate
    })
    const running = live.session.run('hello')
    await tick()
    beginAgyDelete(A)
    gateStarted.resolve()
    await running
    await until(() => channelPayloads('session:error').length > 0)
    expect(channelPayloads('session:error')).toEqual([AGY_CONVERSATION_DELETING])
    const p = await live.agy()
    expect(methods(p)).not.toContain('session/resume')
    expect(methods(p)).not.toContain('session/new')
  })

  it('Part C minor 5: a delete that locks while a live start is under way waits for its process, then ends it', async () => {
    const live = makeLive({ resumeSessionId: A })
    const gateStarted = deferred()
    live.createGate.mockImplementationOnce((opts) => {
      const gate = new FakeSessionGate(opts)
      const start = gate.start.bind(gate)
      gate.start = async () => {
        await gateStarted.promise
        return start()
      }
      return gate
    })
    const running = live.session.run('hello')
    await until(() => live.createGate.mock.calls.length === 1)
    // The start passed the lock check (its reservation) and is spawning: the delete locks now.
    const release = beginAgyDelete(A)
    let quiesced: boolean | null = null
    const quiesce = quiesceAgyConversation(A, { timeoutMs: 5000 }).then((ok) => (quiesced = ok))
    await tick()
    // No holder yet, but the quiesce waits for the reservation instead of passing at once.
    expect(quiesced).toBeNull()
    gateStarted.resolve()
    await running
    await quiesce
    expect(quiesced).toBe(true)
    const p = await live.agy()
    expect(p.gone).toBe(true)
    expect(methods(p)).not.toContain('session/resume')
    expect(methods(p)).not.toContain('session/new')
    expect(channelPayloads('session:error')).toEqual([AGY_CONVERSATION_DELETING])
    release()
  })

  it('Part C minor 5: a start that fails before its process exists drops its reservation; the quiesce goes on', async () => {
    const live = makeLive({ resumeSessionId: A })
    const gateStarted = deferred()
    live.createGate.mockImplementationOnce((opts) => {
      const gate = new FakeSessionGate(opts)
      gate.start = async () => {
        await gateStarted.promise
        throw new Error('no Node runtime')
      }
      return gate
    })
    const running = live.session.run('hello')
    await until(() => live.createGate.mock.calls.length === 1)
    const release = beginAgyDelete(A)
    const quiesce = quiesceAgyConversation(A, { timeoutMs: 5000 })
    gateStarted.resolve()
    await running
    expect(await quiesce).toBe(true)
    expect(live.connect).not.toHaveBeenCalled()
    release()
  })

  it('an aux load of a locked conversation is refused during a delete', async () => {
    const { host, spawned } = makeHost()
    const release = beginAgyDelete(A)
    await expect(host.run((api) => api.loadSession(A), LIST)).rejects.toMatchObject({
      kind: 'deleting'
    })
    expect(methods(spawned[0])).not.toContain('session/load')
    release()
    await expect(host.run((api) => api.loadSession(A), LIST)).resolves.toEqual({})
  })

  it('a closed connection whose process has not exited: the quiesce SIGKILLs it, then reports false at the bound', async () => {
    const p = spawnFake(MANAGED, { args: [], cwd: WS }, { exitOnEof: false, diesOnKill: false })
    claimAgyConversation(A, {
      kind: 'live',
      exited: p.conn.exited,
      killTree: () => void p.conn.killTree()
    })
    // `closed` settles (the kill after the grace "failed" silently), the process lives on.
    await p.conn.dispose(0)
    expect(agyHolders(A)).toHaveLength(1)
    const ok = await quiesceAgyConversation(A, { timeoutMs: 80 })
    // Escalated to the tree kill (SIGKILL) despite the settled close, and still false: no exit.
    expect(killTreeNow).toHaveBeenCalledWith(p.child.pid, false)
    expect(ok).toBe(false)
    expect(agyHolders(A)).toHaveLength(1)
  })

  it('the quiesce ends a live session’s process EOF first (m-1): a clean exit, then what it left is reaped', async () => {
    const live = makeLive({ resumeSessionId: A })
    void live.session.run('hello')
    const p = await live.agy()
    reply(p.agent, await expectRequest(p.agent, 'initialize'), INIT)
    await expectRequest(p.agent, 'session/resume')
    const release = beginAgyDelete(A)
    expect(await quiesceAgyConversation(A, { timeoutMs: 1000 })).toBe(true)
    expect(p.agent.stdinEnded).toBe(true)
    expect(p.gone).toBe(true)
    expect(killTreeNow).not.toHaveBeenCalled()
    expect(treeReaped).toHaveBeenCalledWith(p.child.pid)
    expect(agyHolders(A)).toEqual([])
    release()
  })

  it('the quiesce SIGKILLs a live process that ignores EOF after the 2 s grace, and sees its exit', async () => {
    const live = makeLive({ resumeSessionId: A }, { exitOnEof: false })
    void live.session.run('hello')
    const p = await live.agy()
    reply(p.agent, await expectRequest(p.agent, 'initialize'), INIT)
    await expectRequest(p.agent, 'session/resume')
    const release = beginAgyDelete(A)
    const started = Date.now()
    expect(await quiesceAgyConversation(A, { timeoutMs: 5000 })).toBe(true)
    expect(Date.now() - started).toBeGreaterThanOrEqual(1900)
    expect(killTreeNow).toHaveBeenCalledWith(p.child.pid, false)
    expect(p.gone).toBe(true)
    release()
  }, 10_000)

  it('the quiesce ends the aux reader holding the conversation EOF first; the host spawns anew afterwards', async () => {
    const { host, spawned } = makeHost()
    await host.run((api) => api.loadSession(A), LIST)
    const release = beginAgyDelete(A)
    expect(await quiesceAgyConversation(A, { timeoutMs: 1000 })).toBe(true)
    expect(spawned[0].agent.stdinEnded).toBe(true)
    expect(spawned[0].gone).toBe(true)
    expect(killTreeNow).not.toHaveBeenCalled()
    expect(host.isWarm()).toBe(false)
    release()
    await host.run(list, LIST)
    expect(spawned).toHaveLength(2)
  })
})

// ---------------------------------------------------------------------------
// S6.0 fix round (reports/s6-0-review.md and its orchestrator triage)
// ---------------------------------------------------------------------------

/** A gate whose start waits for the test (a slow runtime search, a slow hooks.json write). */
class SlowGate extends FakeAuxGate {
  readonly release = deferred()
  override async start(): Promise<AgyGateLaunch> {
    await this.release.promise
    return super.start()
  }
}

/** Start a live session's turn on a new conversation; resolves once its prompt went out. */
async function liveTurn(live: ReturnType<typeof makeLive>) {
  const running = live.session.run('hello')
  const p = await live.agy()
  reply(p.agent, await expectRequest(p.agent, 'initialize'), INIT)
  const start = await expectRequest(p.agent, 'session/new')
  const prompt = await finishLiveHandshake(p.agent, start, false)
  await running
  return { p, prompt }
}

describe('Fix round — the one end sequence (M-1, m-1, m-7, m-9)', () => {
  it('M-1 + N-4: tearing down a running turn sends session/cancel, takes agy’s answer, then kills its tree (no EOF first)', async () => {
    const live = makeLive({})
    const { p, prompt } = await liveTurn(live)
    const order: string[] = []
    killTreeNow.mockImplementation((pid: number) => {
      order.push('tree kill')
      const agy = processes.get(pid)
      if (agy) die(agy, null, 'SIGKILL')
    })
    live.session.cancel()
    await expectRequest(p.agent, 'session/cancel')
    order.push('session/cancel')
    await tick()
    expect(killTreeNow).not.toHaveBeenCalled()
    expect(p.agent.stdinEnded).toBe(false)
    // agy answers the cancelled prompt: the turn is recorded as cancelled, then the tree goes.
    reply(p.agent, prompt, { stopReason: 'cancelled' })
    order.push('answered')
    await until(() => killTreeNow.mock.calls.length > 0)
    expect(order).toEqual(['session/cancel', 'answered', 'tree kill'])
    expect(killTreeNow).toHaveBeenCalledWith(p.child.pid, false)
    expect(p.gone).toBe(true)
  })

  it('N-4: an agy that does not answer the cancel has its tree killed after 500 ms', async () => {
    const live = makeLive({})
    const { p } = await liveTurn(live)
    const started = Date.now()
    live.session.cancel()
    await expectRequest(p.agent, 'session/cancel')
    await until(() => killTreeNow.mock.calls.length > 0, 3000)
    expect(Date.now() - started).toBeGreaterThanOrEqual(450)
    expect(killTreeNow).toHaveBeenCalledWith(p.child.pid, false)
  })

  it('an idle teardown is EOF first: a clean exit, no kill, then what agy left is reaped', async () => {
    const live = makeLive({})
    const { p, prompt } = await liveTurn(live)
    reply(p.agent, prompt, { stopReason: 'end_turn' })
    await until(() => channelPayloads('session:result').length > 0)
    live.session.cancel()
    await until(() => p.gone)
    expect(p.agent.stdinEnded).toBe(true)
    expect(killTreeNow).not.toHaveBeenCalled()
    await until(() => treeReaped.mock.calls.length > 0)
    expect(treeReaped).toHaveBeenCalledWith(p.child.pid)
  })

  it('the aux reader’s end is the same sequence: EOF, then a SIGKILL of its tree after the grace', async () => {
    const { host, spawned } = makeHost({ exitOnEof: false, evictGraceMs: 40 })
    await host.run(list, LIST)
    await host.dispose()
    expect(spawned[0].agent.stdinEnded).toBe(true)
    expect(killTreeNow).toHaveBeenCalledWith(spawned[0].child.pid, false)
    expect(spawned[0].gone).toBe(true)
    expect(treeReaped).toHaveBeenCalledWith(spawned[0].child.pid)
  })
})

describe('Fix round — the review’s minors', () => {
  it('m-2: a delete stopping the reader fails its running job `evicted`, logged at info, never as a trip', async () => {
    let held = 0
    const { host } = makeHost({
      respond: (frame, p) => {
        if (frame.method !== 'session/load') return defaultResponder(frame, p)
        // A is answered; B stays in flight.
        if (frame.params.sessionId === A) reply(p.agent, frame, {})
        else held++
      }
    })
    await host.run((api) => api.loadSession(A), LIST)
    const viaQuiesce = host.run((api) => api.loadSession(B), LIST)
    await until(() => held === 1)
    const release = beginAgyDelete(A)
    void quiesceAgyConversation(A)
    await expect(viaQuiesce).rejects.toMatchObject({ kind: 'evicted' })
    release()

    // The immediate kill a delete may use instead (`killTree`): `evicted` too.
    await host.run((api) => api.loadSession(A), LIST)
    const viaKill = host.run((api) => api.loadSession(B), LIST)
    await until(() => held === 2)
    agyHolders(A, ['aux'])[0].killTree()
    await expect(viaKill).rejects.toMatchObject({ kind: 'evicted' })
    expect(logger.warn.mock.calls.flat().join(' ')).not.toMatch(/killed/)
    expect(logger.info.mock.calls.flat().join(' ')).toMatch(/being deleted/)
  })

  it('m-3: a hook call during a job: answered deny, the job fails `trip` naming the tool, the tree is killed', async () => {
    const tree = gateTree()
    const { host, spawned } = makeHost({
      createGate: realGate(tree),
      dataDirs: () => agyDataDirs(tree.gem),
      cwd: tree.neutral
    })
    const never = deferred()
    // Handled from the start: it fails during the hook call, before the answer reaches us.
    const running = host
      .run(async (api) => {
        await api.listSessions()
        await never.promise
      }, LIST)
      .catch((e: unknown) => e)
    await until(() => methods(spawned[0]).includes('session/list'))
    const env = spawned[0].opts.env ?? {}
    const answer = await post(env[AGY_HOOK_ENV.url]!, env[AGY_HOOK_ENV.token]!, {
      hookEventName: 'PreToolUse',
      conversationId: A,
      rootConversationId: A,
      toolCall: { id: 'call_3', name: 'run_command', args: { CommandLine: 'make' } }
    })
    expect(JSON.parse(answer.body)).toEqual({ decision: 'deny', reason: AGY_AUX_DENY_REASON })
    const err = await running
    expect(err).toMatchObject({ kind: 'trip' })
    expect((err as Error).message).toContain('run_command')
    await until(() => killTreeNow.mock.calls.length > 0)
    expect(killTreeNow).toHaveBeenCalledWith(spawned[0].child.pid, false)
  })

  it('m-4: a load the job did not await is abandoned and its window closed when the job ends', async () => {
    const { host, spawned } = makeHost({
      respond: (frame, p) => {
        if (frame.method !== 'session/load') return defaultResponder(frame, p)
        // Never answered.
      }
    })
    const result = await host.run(async (api) => {
      void api.loadSession(A).catch(() => {})
      await until(() => methods(spawned[0]).includes('session/load'))
      return 'early'
    }, LIST)
    expect(result).toBe('early')
    const load = spawned[0].agent.received.find((f) => f.method === 'session/load')!
    await until(() =>
      spawned[0].agent.received.some(
        (f) => f.method === '$/cancel_request' && f.params?.requestId === load.id
      )
    )
    expect(killTreeNow).not.toHaveBeenCalled()
    // A late replay frame for A is no longer inside a window.
    update(spawned[0].agent, A, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'late' }
    })
    await until(() => killTreeNow.mock.calls.length > 0)
  })

  it('m-5: one process at a time: a job arriving while the old process ends spawns only after its exit', async () => {
    const { host, spawned } = makeHost({ exitOnEof: false, evictGraceMs: 80 })
    host.start()
    await host.run(list, LIST)
    changeHarness()
    await host.run(list, LIST)
    expect(spawned).toHaveLength(2)
    const first = spawned[0].child.pid
    const second = spawned[1].child.pid
    expect(timeline.indexOf(`exit ${first}`)).toBeGreaterThanOrEqual(0)
    expect(timeline.indexOf(`exit ${first}`)).toBeLessThan(timeline.indexOf(`spawn ${second}`))
  })

  it('m-6: a timeout must be finite and positive; a longer one is held to the longest job', async () => {
    const { host, spawned } = makeHost()
    for (const timeoutMs of [Infinity, Number.NaN, 0, -5]) {
      await expect(host.run(list, { label: 'list', timeoutMs })).rejects.toBeInstanceOf(RangeError)
    }
    expect(spawned).toEqual([])
    expect(AUX_MAX_JOB_MS).toBe(120_000)

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const gates: SlowGate[] = []
      const slow = makeHost({
        createGate: (opts) => {
          const gate = new SlowGate(opts)
          gates.push(gate)
          return gate
        }
      })
      const err = slow.host.run(list, { label: 'list', timeoutMs: 3_600_000 }).catch((e) => e)
      await vi.advanceTimersByTimeAsync(AUX_MAX_JOB_MS + 1)
      expect(await err).toMatchObject({ kind: 'timeout' })
      expect((await err).message).toContain('within 120 s')
    } finally {
      vi.useRealTimers()
    }
  })

  it('m-8: inside a load window an unseen replay kind is ignored and logged once; outside it, it trips', async () => {
    const { host, spawned } = makeHost({
      respond: (frame, p) => {
        if (frame.method !== 'session/load') return defaultResponder(frame, p)
        p.agent.raw(
          replayLines(A) +
            updateLine(A, { sessionUpdate: 'plan', entries: [] }) +
            updateLine(A, { sessionUpdate: 'plan', entries: [] }) +
            updateLine(A, {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'call_1',
              status: 'completed'
            }) +
            frameLine({ jsonrpc: '2.0', id: frame.id, result: {} })
        )
      }
    })
    await expect(host.run((api) => api.loadSession(A), LIST)).resolves.toEqual({})
    expect(killTreeNow).not.toHaveBeenCalled()
    const warned = logger.warn.mock.calls.map((c) => String(c[1]))
    expect(warned.filter((m) => m.includes('carried plan'))).toHaveLength(1)
    expect(warned.filter((m) => m.includes('carried tool_call_update'))).toHaveLength(1)
    update(spawned[0].agent, A, { sessionUpdate: 'plan', entries: [] })
    await until(() => killTreeNow.mock.calls.length > 0)
  })
})

describe('Fix round — risky paths the review found untested', () => {
  it('AGY_CONVERSATION_BUSY: an aux holder that will not exit fails the live start, and nothing is resumed', async () => {
    const { host } = makeHost({
      exitOnEof: false,
      diesOnKill: false,
      evictGraceMs: 20,
      exitWaitMs: 60
    })
    await host.run((api) => api.loadSession(A), LIST)
    const live = makeLive({ resumeSessionId: A })
    const running = live.session.run('hello')
    const p = await live.agy()
    reply(p.agent, await expectRequest(p.agent, 'initialize'), INIT)
    await running
    await until(() => channelPayloads('session:error').length > 0)
    expect(channelPayloads('session:error')).toEqual([AGY_CONVERSATION_BUSY])
    expect(methods(p)).not.toContain('session/resume')
    expect(methods(p)).not.toContain('session/new')
  })

  it('evicting a RUNNING aux job: it fails `evicted`, and the live resume goes out only after the aux exit', async () => {
    const { host, spawned: aux } = makeHost({
      respond: (frame, p) => {
        if (frame.method !== 'session/load') return defaultResponder(frame, p)
        // In flight until the eviction.
      }
    })
    const loading = host.run((api) => api.loadSession(A), LIST)
    await until(() => methods(aux[0]).includes('session/load'))
    const live = makeLive({ resumeSessionId: A })
    void live.session.run('hello')
    const p = await live.agy()
    reply(p.agent, await expectRequest(p.agent, 'initialize'), INIT)
    await expect(loading).rejects.toMatchObject({ kind: 'evicted' })
    await expectRequest(p.agent, 'session/resume')
    expect(aux[0].gone).toBe(true)
    expect(timeline.indexOf(`exit ${aux[0].child.pid}`)).toBeGreaterThanOrEqual(0)
  })

  it('a timeout while the gate starts: the job fails, and nothing is spawned when the start completes', async () => {
    const gates: SlowGate[] = []
    const { host, spawned } = makeHost({
      createGate: (opts) => {
        const gate = new SlowGate(opts)
        gates.push(gate)
        return gate
      }
    })
    await expect(host.run(list, { label: 'list', timeoutMs: 40 })).rejects.toMatchObject({
      kind: 'timeout'
    })
    gates[0].release.resolve()
    await until(() => gates[0].disposed > 0)
    await tick()
    expect(spawned).toEqual([])
  })

  it('stop() while the gate starts: the job fails `stopped`, and nothing is spawned afterwards', async () => {
    const gates: SlowGate[] = []
    const { host, spawned } = makeHost({
      createGate: (opts) => {
        const gate = new SlowGate(opts)
        gates.push(gate)
        return gate
      }
    })
    const running = host.run(list, LIST)
    await until(() => gates.length === 1)
    host.stop()
    await expect(running).rejects.toMatchObject({ kind: 'stopped' })
    gates[0].release.resolve()
    await until(() => gates[0].disposed > 0)
    expect(spawned).toEqual([])
  })

  it('a timeout while agy spawns: the process that arrives late is killed at once, never used', async () => {
    const connected = deferred()
    const late: FakeAgy[] = []
    const { host } = makeHost({
      connect: async (launch, opts) => {
        await connected.promise
        const p = spawnFake(launch, opts)
        late.push(p)
        auxProcesses.push(p)
        serve(p, defaultResponder)
        return p.conn
      }
    })
    await expect(host.run(list, { label: 'list', timeoutMs: 40 })).rejects.toMatchObject({
      kind: 'timeout'
    })
    connected.resolve()
    await until(() => late.length === 1 && late[0].gone)
    expect(killTreeNow).toHaveBeenCalledWith(late[0].child.pid, false)
    expect(methods(late[0])).toEqual([])
    expect(host.isWarm()).toBe(false)
  })

  it('a harness change during a running job: the job fails `evicted` and the process ends', async () => {
    const { host, spawned } = makeHost()
    host.start()
    const never = deferred()
    const running = host.run(async (api) => {
      await api.listSessions()
      await never.promise
    }, LIST)
    await until(() => methods(spawned[0]).includes('session/list'))
    changeHarness()
    await expect(running).rejects.toMatchObject({ kind: 'evicted' })
    await until(() => spawned[0].gone)
  })

  it('a changed launch between jobs ends the old process and spawns the new launch', async () => {
    let launch: HarnessLaunch = MANAGED
    const { host, spawned } = makeHost({ locate: () => ({ launch, version: agyManifest.tested }) })
    await host.run(list, LIST)
    launch = { command: '/usr/local/bin/agy', args: [] }
    await host.run(list, LIST)
    expect(spawned[0].gone).toBe(true)
    expect(spawned.map((p) => p.launch.command)).toEqual([
      '/store/antigravity',
      '/usr/local/bin/agy'
    ])
  })

  it('rideOnly: rides a warm process, never spawns one, and is `cold` while the process is ending', async () => {
    const { host, spawned } = makeHost({ exitOnEof: false, evictGraceMs: 80 })
    const ride = { label: 'poll', timeoutMs: AGY_AUX_TIMEOUT_MS.list, rideOnly: true }
    await expect(host.run(list, ride)).rejects.toMatchObject({ kind: 'cold' })
    expect(spawned).toEqual([])
    await host.run(list, LIST)
    await expect(host.run(list, ride)).resolves.toEqual({ sessions: [] })
    expect(spawned).toHaveLength(1)
    void host.dispose()
    await expect(host.run(list, ride)).rejects.toMatchObject({ kind: 'cold' })
    await until(() => spawned[0].gone)
    expect(spawned).toHaveLength(1)
  })
})

describe('Re-check round (N-5, harness revision)', () => {
  it('R2-1: in a load window an unfinished tool_call_update trips; an unfinished tool_call is logged and ignored', async () => {
    let loads = 0
    const { host } = makeHost({
      respond: (frame, p) => {
        if (frame.method !== 'session/load') return defaultResponder(frame, p)
        loads++
        if (loads === 1) {
          // A conversation cut off mid-tool (a trip, a crash): its call may replay unfinished.
          p.agent.raw(
            updateLine(A, {
              sessionUpdate: 'tool_call',
              toolCallId: 'call_1',
              status: 'completed'
            }) +
              updateLine(A, {
                sessionUpdate: 'tool_call',
                toolCallId: 'call_2',
                status: 'in_progress'
              }) +
              updateLine(A, { sessionUpdate: 'tool_call', toolCallId: 'call_3' }) +
              updateLine(A, {
                sessionUpdate: 'tool_call_update',
                toolCallId: 'call_4',
                status: 'failed'
              }) +
              frameLine({ jsonrpc: '2.0', id: frame.id, result: {} })
          )
          return
        }
        p.agent.raw(
          updateLine(B, {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'call_5',
            status: 'in_progress'
          })
        )
      }
    })
    await expect(host.run((api) => api.loadSession(A), LIST)).resolves.toEqual({})
    expect(killTreeNow).not.toHaveBeenCalled()
    const infos = logger.info.mock.calls.map((c) => String(c[1]))
    expect(infos.filter((m) => m.includes('unfinished tool_call'))).toHaveLength(2)
    const err = await host.run((api) => api.loadSession(B), LIST).catch((e: unknown) => e)
    expect(err).toMatchObject({ kind: 'trip' })
    expect((err as Error).message).toContain('tool_call_update (in_progress)')
    expect(auxUpdateProblem(A, 'tool_call_update', new Set([A]), new Set([A]), 'pending')).toMatch(
      /during its history replay/
    )
    expect(auxUpdateProblem(A, 'tool_call', new Set([A]), new Set([A]))).toBeUndefined()
  })

  it('a detection run with an unchanged revision keeps the reader; a changed one retires it', async () => {
    const { host, spawned } = makeHost()
    host.start()
    const loading = host.run(async (api) => {
      await api.listSessions()
      // A detection run rings while a job runs: same binary, nothing ends.
      for (const fn of harnessListeners) fn('antigravity')
      return api.listSessions()
    }, LIST)
    await expect(loading).resolves.toEqual({ sessions: [] })
    expect(spawned[0].agent.stdinEnded).toBe(false)
    expect(host.isWarm()).toBe(true)
    changeHarness()
    await until(() => spawned[0].gone)
    expect(host.isWarm()).toBe(false)
  })
})
