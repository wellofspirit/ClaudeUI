/**
 * @vitest-environment node
 *
 * `/goal` on the wire (docs/protocol-cc/16-goal.md): the session derives a GoalState from
 * frames and settles it from the transcript at `result`. Mock scaffold mirrors
 * `claude-session-handback.test.ts`.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import type { GoalState } from '../../../shared/goal'
import { subscribeWindowToSync } from '../../../test/helpers/sync-subscriber-window'
import { clearSyncSubscribersForTests } from '../sync-host'

const { mockQuery, transcript } = vi.hoisted(() => ({
  mockQuery: vi.fn(),
  transcript: { file: '' }
}))

vi.mock('electron', async () => await import('../../../test/stubs/electron-shim'))
vi.mock('../../sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../sdk')>()
  return {
    ...actual,
    query: mockQuery,
    locateBunClaude: (): string => __filename,
    getCliVersion: (): string => '0.0.0-test'
  }
})
vi.mock('../../opencode/OpencodeServerManager', () => ({
  opencodeServerManager: {
    isBinaryAvailable: (): boolean => false,
    setServerStartedHook: (): void => {}
  }
}))
vi.mock('../cross-engine-dispatcher', () => ({
  crossEngineDispatcher: { dispatch: vi.fn(), resolveApproval: vi.fn(), disposeFor: vi.fn() },
  crossEngineDispatchAvailable: (): boolean => false
}))
vi.mock('../claude-transcript-locator', () => ({
  locateClaudeTranscript: (): string | null => transcript.file || null
}))
vi.mock('../logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}))
vi.mock('../ui-config', () => ({
  saveSlashCommands: vi.fn(),
  loadEngineConfig: vi.fn(() => ({}))
}))
vi.mock('../claude-mcp', () => ({
  loadMcpServers: vi.fn(() => ({})),
  readDisabledMcpServers: vi.fn(() => [])
}))
vi.mock('../session-history', () => ({
  computeTokenMetrics: vi.fn(async () => ({ totalTokens: 0, totalCostUsd: 0 }))
}))
vi.mock('../subagent-watcher', () => ({ unwatchAllSubagents: vi.fn() }))
vi.mock('../context-window', () => ({ getContextWindowSize: vi.fn(() => 200000) }))
vi.mock('../usage-fetcher', () => ({ usageFetcher: { fetch: vi.fn(async () => null) } }))
vi.mock('../usage-provider', () => ({ resolveUsageProvider: vi.fn() }))
vi.mock('../../../main/services/account-manager', () => ({
  accountManager: { getState: vi.fn(() => ({ enabled: false, activeId: null })) }
}))
vi.mock('../../../main/auth/ClaudeAuthProvider', () => ({
  claudeAuthProvider: { buildAccountRef: vi.fn(() => null), updateAuthSource: vi.fn() }
}))

// Import AFTER mocks.
import { ClaudeSession } from '../claude-session'
import type { BrowserWindow } from 'electron'

type Sent = Array<[string, string, unknown]>

function makeWin(): { win: BrowserWindow; sent: Sent } {
  const sent: Sent = []
  const win = {
    isDestroyed: () => false,
    webContents: {
      send: (channel: string, routingId: string, data: unknown): void => {
        sent.push([channel, routingId, data])
      }
    }
  } as unknown as BrowserWindow
  subscribeWindowToSync(
    win as unknown as { webContents: { send: (c: string, ...a: unknown[]) => void } }
  )
  return { win, sent }
}

const liveSessions: ClaudeSession[] = []

async function runWire(
  routingId: string,
  prompt: string,
  wire: Array<Record<string, unknown>>
): Promise<{ session: ClaudeSession; sent: Sent }> {
  mockQuery.mockImplementation(() => ({
    async *[Symbol.asyncIterator](): AsyncGenerator<unknown> {
      for (const m of wire) yield m
    },
    initializationResult: (): Promise<never> => new Promise<never>(() => {}),
    interrupt: vi.fn(async () => {})
  }))
  const { win, sent } = makeWin()
  const session = new ClaudeSession(routingId, win, '/tmp/proj', {})
  liveSessions.push(session)
  await session.run(prompt)
  return { session, sent }
}

const goals = (sent: Sent): Array<GoalState | null> =>
  sent.filter(([c]) => c === 'session:goal').map(([, , d]) => d as GoalState | null)

const reply = (text: string, args = 'tests pass'): Record<string, unknown> => ({
  type: 'assistant',
  message: { role: 'assistant', content: [{ type: 'text', text }] },
  parent_tool_use_id: null,
  local_command_source: `<local-command-stdout>${text}</local-command-stdout>`,
  local_command_run: { command: 'goal', args }
})
const feedback = (reason: string): Record<string, unknown> => ({
  type: 'user',
  // The stdout shape cli.js 2.1.330 sends (captured live): one text block, not a string.
  message: {
    role: 'user',
    content: [{ type: 'text', text: `Stop hook feedback:\n[tests pass]: ${reason}` }]
  },
  parent_tool_use_id: null,
  isSynthetic: true
})
const result = { type: 'result', subtype: 'success', total_cost_usd: 0, duration_ms: 1 }
const informational = (content: string): Record<string, unknown> => ({
  type: 'system',
  subtype: 'informational',
  content,
  level: 'notice'
})

let dir: string
beforeEach(() => {
  vi.clearAllMocks()
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-sess-'))
  transcript.file = path.join(dir, 's.jsonl')
})
afterEach(() => {
  for (const s of liveSessions.splice(0)) s.cancel()
  clearSyncSubscribersForTests()
  transcript.file = ''
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('ClaudeSession — /goal state', () => {
  it('set, two not-met verdicts, then the met row the transcript holds at result', async () => {
    fs.writeFileSync(
      transcript.file,
      JSON.stringify({
        type: 'attachment',
        timestamp: new Date(Date.now() + 1000).toISOString(),
        attachment: {
          type: 'goal_status',
          met: true,
          condition: 'tests pass',
          reason: 'all green',
          iterations: 2,
          tokens: 50
        }
      })
    )
    const { sent } = await runWire('r-goal', '/goal tests pass', [
      { type: 'system', subtype: 'init', session_id: 's1' },
      reply('Goal set: tests pass'),
      feedback('2 failing'),
      feedback('1 failing'),
      result
    ])
    await vi.waitFor(() => expect(goals(sent).at(-1)?.status).toBe('met'))
    const seen = goals(sent)
    expect(seen[0]).toMatchObject({ status: 'active', objective: 'tests pass', checks: 0 })
    expect(seen[2]).toMatchObject({ checks: 2, reason: '1 failing' })
    expect(seen.at(-1)).toMatchObject({
      status: 'met',
      checks: 2,
      tokens: 50,
      reason: 'all green',
      actions: []
    })
  })

  it('a Goal paused informational pauses; a clear reply clears', async () => {
    const { sent } = await runWire('r-goal2', '/goal tests pass', [
      reply('Goal set: tests pass'),
      informational('Goal paused · needs input'),
      reply('Goal cleared: tests pass', 'clear')
    ])
    expect(goals(sent).map((g) => g?.status ?? null)).toEqual(['active', 'paused', null])
  })

  it('without a goal, feedback-shaped frames and informationals emit nothing', async () => {
    const { sent } = await runWire('r-nogoal', 'hi', [
      feedback('x'),
      informational('Goal paused · x'),
      result
    ])
    expect(goals(sent)).toEqual([])
    expect(sent.filter(([c]) => c === 'session:message')).toEqual([])
  })

  it('each not-met verdict also emits a numbered goal check row (D9)', async () => {
    const { sent } = await runWire('r-goalrows', '/goal tests pass', [
      reply('Goal set: tests pass'),
      feedback('2 failing'),
      feedback('1 failing')
    ])
    const rows = sent
      .filter(([c]) => c === 'session:message')
      .map(([, , d]) => (d as { content: Array<{ title: string; fragments: unknown }> }).content[0])
    const checks = rows.filter((r) => r?.title)
    expect(checks.map((r) => r.title)).toEqual(['Goal check 1 · not met', 'Goal check 2 · not met'])
    expect(checks[1].fragments).toEqual([{ text: '1 failing' }])
  })
})
