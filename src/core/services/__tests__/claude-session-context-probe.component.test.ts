/**
 * @vitest-environment node
 *
 * The context window cli.js reports (`get_context_usage`, Claude Code 2.1.334+: a 1M model
 * enrols on its first request into a 400K auto-compact window) replaces the model mirror in
 * the status line. It is read once per spawn and model, and again after a local command, after
 * a result that reached the API, never awaited in the result path. Scaffold as in
 * claude-session-model-cost.component.test.ts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { subscribeWindowToSync } from '../../../test/helpers/sync-subscriber-window'
import { clearSyncSubscribersForTests } from '../sync-host'

const { mockQuery } = vi.hoisted(() => ({
  mockQuery: vi.fn()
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
    setServerStartedHook: () => {},
    isBinaryAvailable: (): boolean => false
  }
}))
vi.mock('../cross-engine-dispatcher', () => ({
  crossEngineDispatcher: { dispatch: vi.fn(), resolveApproval: vi.fn(), disposeFor: vi.fn() },
  crossEngineDispatchAvailable: (): boolean => false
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
vi.mock('../usage-fetcher', () => ({
  usageFetcher: { fetch: vi.fn(async () => null) }
}))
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
import type { StatusLineData } from '../../../shared/types'

afterEach(() => {
  clearSyncSubscribersForTests()
})

const ENROLLED = {
  maxTokens: 400_000,
  autoCompactWindow: 400_000,
  autoCompactThreshold: 367_000,
  isAutoCompactEnabled: true
}

/** A query handle fed by hand: `push` yields a message, `end` finishes the stream. */
function makeHandle(getContextUsage: () => Promise<Record<string, unknown>>): {
  handle: AsyncIterable<unknown> & Record<string, unknown>
  push: (m: Record<string, unknown>) => void
  end: () => void
} {
  const queue: Array<Record<string, unknown> | null> = []
  let wake: (() => void) | null = null
  const handle = {
    async *[Symbol.asyncIterator](): AsyncGenerator<unknown> {
      for (;;) {
        while (queue.length === 0) await new Promise<void>((r) => (wake = r))
        const m = queue.shift()
        if (m === null) return
        yield m
      }
    },
    initializationResult: (): Promise<never> => new Promise<never>(() => {}),
    interrupt: vi.fn(async () => {}),
    setModel: vi.fn(async () => {}),
    getContextUsage: vi.fn(getContextUsage)
  }
  const feed = (m: Record<string, unknown> | null): void => {
    queue.push(m)
    wake?.()
  }
  return { handle, push: feed, end: () => feed(null) }
}

function makeWin(): { win: BrowserWindow; sent: Array<[string, string, unknown]> } {
  const sent: Array<[string, string, unknown]> = []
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

const lastStatusLine = (sent: Array<[string, string, unknown]>): StatusLineData => {
  const lines = sent.filter(([c]) => c === 'session:status-line')
  return lines[lines.length - 1][2] as StatusLineData
}

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 10))
const result = (): Record<string, unknown> => ({ type: 'result', total_cost_usd: 0.01 })

const liveSessions: ClaudeSession[] = []
beforeEach(() => {
  vi.clearAllMocks()
})
afterEach(() => {
  for (const s of liveSessions.splice(0)) s.cancel()
})

async function start(getContextUsage: () => Promise<Record<string, unknown>>): Promise<{
  session: ClaudeSession
  sent: Array<[string, string, unknown]>
  h: ReturnType<typeof makeHandle>
  done: Promise<unknown>
}> {
  const h = makeHandle(getContextUsage)
  mockQuery.mockImplementation(() => h.handle)
  const { win, sent } = makeWin()
  const session = new ClaudeSession('routing-ctx-probe', win, '/tmp/proj', {
    model: 'claude-opus-4-8[1m]'
  })
  liveSessions.push(session)
  const done = session.run('hello')
  await tick()
  return { session, sent, h, done }
}

describe('ClaudeSession — context window from cli.js', () => {
  it('learns the 400K window and compaction point after the first result, once', async () => {
    const { sent, h, done } = await start(async () => ENROLLED)
    h.push(result())
    await tick()
    expect(h.handle.getContextUsage).toHaveBeenCalledTimes(1)
    // 'summary' skips cli.js's per-category token-count API calls ('full' is its default).
    expect(h.handle.getContextUsage).toHaveBeenCalledWith({ detail: 'summary' })
    expect(lastStatusLine(sent).contextWindow).toMatchObject({ size: 400_000, compactAt: 367_000 })

    h.push(result())
    await tick()
    expect(h.handle.getContextUsage).toHaveBeenCalledTimes(1)
    h.end()
    await done
  })

  it('re-reads after a local command (no API time), keeping the learned window meanwhile', async () => {
    const replies = [ENROLLED, { maxTokens: 1_000_000, autoCompactThreshold: 967_000 }]
    const { sent, h, done } = await start(async () => replies.shift() ?? {})
    h.push(result())
    await tick()
    expect(h.handle.getContextUsage).toHaveBeenCalledTimes(1)

    // e.g. `/autocompact 1m`: a result that queried no model.
    h.push({ ...result(), duration_api_ms: 0 })
    await tick()
    expect(h.handle.getContextUsage).toHaveBeenCalledTimes(1)
    expect(lastStatusLine(sent).contextWindow.size).toBe(400_000)

    h.push({ ...result(), duration_api_ms: 900 })
    await tick()
    expect(h.handle.getContextUsage).toHaveBeenCalledTimes(2)
    expect(lastStatusLine(sent).contextWindow).toMatchObject({
      size: 1_000_000,
      compactAt: 967_000
    })
    h.end()
    await done
  })

  it('forgets the window when cli.js switches the model by itself (system/init)', async () => {
    const { sent, h, done } = await start(async () => ENROLLED)
    h.push({ type: 'system', subtype: 'init', model: 'claude-opus-4-8[1m]' })
    h.push(result())
    await tick()
    expect(h.handle.getContextUsage).toHaveBeenCalledTimes(1)
    expect(lastStatusLine(sent).contextWindow.size).toBe(400_000)

    // `/model` sent as a prompt, or a refusal fallback: the next turn's init names another model.
    h.push({ type: 'system', subtype: 'init', model: 'claude-sonnet-4-5' })
    await tick()
    expect(lastStatusLine(sent).contextWindow).not.toHaveProperty('compactAt')
    h.push(result())
    await tick()
    expect(h.handle.getContextUsage).toHaveBeenCalledTimes(2)
    h.end()
    await done
  })

  it('keeps the learned window when a model change is refused', async () => {
    const { session, sent, h, done } = await start(async () => ENROLLED)
    h.push(result())
    await tick()
    h.handle.setModel = vi.fn(async () => {
      throw new Error('model not available')
    })
    await expect(session.setModel('claude-sonnet-4-6[1m]')).rejects.toThrow('model not available')
    h.push(result())
    await tick()
    // The next result's status line is built from the restored window, without a re-probe.
    expect(lastStatusLine(sent).contextWindow).toMatchObject({ size: 400_000, compactAt: 367_000 })
    expect(h.handle.getContextUsage).toHaveBeenCalledTimes(1)
    h.end()
    await done
  })

  it('waits for a result that reached the API before probing (enrolment is on the first request)', async () => {
    const { sent, h, done } = await start(async () => ENROLLED)
    // A local slash command or a turn that failed before sending: no API time yet.
    h.push({ ...result(), duration_api_ms: 0 })
    await tick()
    expect(h.handle.getContextUsage).not.toHaveBeenCalled()
    expect(lastStatusLine(sent).contextWindow.size).toBe(1_000_000)

    h.push({ ...result(), duration_api_ms: 1_200 })
    await tick()
    expect(h.handle.getContextUsage).toHaveBeenCalledTimes(1)
    expect(lastStatusLine(sent).contextWindow).toMatchObject({ size: 400_000, compactAt: 367_000 })
    h.end()
    await done
  })

  it('re-arms after a model change and probes after the next result', async () => {
    const { session, h, done } = await start(async () => ENROLLED)
    h.push(result())
    await tick()
    expect(h.handle.getContextUsage).toHaveBeenCalledTimes(1)

    await session.setModel('claude-sonnet-4-6[1m]')
    expect(h.handle.getContextUsage).toHaveBeenCalledTimes(1)
    h.push(result())
    await tick()
    expect(h.handle.getContextUsage).toHaveBeenCalledTimes(2)
    h.end()
    await done
  })

  it('ignores a reply that lands after a model change', async () => {
    let release: (v: Record<string, unknown>) => void = () => {}
    const { session, sent, h, done } = await start(
      () => new Promise<Record<string, unknown>>((r) => (release = r))
    )
    h.push(result())
    await tick()
    await session.setModel('claude-sonnet-4-6[1m]')
    release(ENROLLED)
    await tick()
    expect(lastStatusLine(sent).contextWindow.size).toBe(1_000_000)
    expect(lastStatusLine(sent).contextWindow).not.toHaveProperty('compactAt')
    h.end()
    await done
  })

  it('keeps the mirror when the call rejects, and does not retry', async () => {
    const { sent, h, done } = await start(async () => {
      throw new Error('timeout')
    })
    h.push(result())
    await tick()
    h.push(result())
    await tick()
    expect(h.handle.getContextUsage).toHaveBeenCalledTimes(1)
    expect(lastStatusLine(sent).contextWindow.size).toBe(1_000_000)
    expect(lastStatusLine(sent).contextWindow).not.toHaveProperty('compactAt')
    h.end()
    await done
  })
})
