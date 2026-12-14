/**
 * The disk-reload edge cases around an evicted entry (ADR-087 §2): a click that
 * cannot read, the failed-load flag and its Retry, the in-flight reload a send waits
 * for, and a fill that live events already beat.
 *
 * The hydrate-level behaviour (what a snapshot marks and returns) lives in
 * `stores/__tests__/replica-uncarried.unit.test.ts`.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type { ChatMessage, SessionInfo } from '../../../../shared/types'
import { markViewEvicted, useSessionStore } from '../../stores/session-store'
import { patchLocalSession } from '../../stores/replica'
import {
  awaitReloadBeforeSpawn,
  beginTranscriptPlaceholder,
  awaitTranscriptReload,
  ensureTranscriptLoaded,
  finishHydrate,
  loadClickedSession,
  loadResumedTranscript,
  loadSessionIntoStore,
  opensResident,
  reloadActiveTranscript,
  resetHistoryLoadForTests,
  replaceOnClick
} from '../session-history-load'
import { resetReplicaSeam } from '@test/helpers/replica-seed'

const store = (): ReturnType<typeof useSessionStore.getState> => useSessionStore.getState()
const ids = (id: string): string[] => store().sessions[id].messages.map((m) => m.id)

const message = (id: string): ChatMessage => ({
  id,
  role: 'assistant',
  content: [{ type: 'text', text: id }],
  timestamp: 1
})

const INFO: SessionInfo = {
  sessionId: 'sess',
  cwd: '/p',
  projectKey: '-p',
  title: 'sess',
  timestamp: 1,
  lastActivityAt: 1
}

const history = (...messageIds: string[]): unknown => ({
  messages: messageIds.map(message),
  taskNotifications: [],
  customTitle: null,
  agentIdToToolUseId: {},
  statusLine: null,
  warnings: []
})

const loadSessionHistory = vi.fn()
const logRelay = vi.fn()

/** An evicted entry for `sess`, listed in the directories, holding `held` messages. */
function evictedEntry(held: string[] = [], over: Record<string, unknown> = {}): void {
  patchLocalSession(
    'sess',
    { cwd: '/p', messages: held.map(message), seeded: false, ...over },
    { create: true }
  )
  markViewEvicted(['sess'])
  useSessionStore.setState({ activeSessionId: 'sess', directories: [directory()] })
}

function directory(): never {
  return { cwd: '/p', projectKey: '-p', folderName: 'p', sessions: [INFO] } as never
}

beforeEach(() => {
  resetReplicaSeam()
  loadSessionHistory.mockReset()
  logRelay.mockReset()
  ;(window as unknown as { api: unknown }).api = {
    loadSessionHistory,
    loadSubagentHistory: vi.fn(async () => []),
    loadOpencodeHistory: vi.fn(),
    saveSessionConfig: vi.fn(),
    logRelay
  }
  useSessionStore.setState({
    activeSessionId: null,
    sessions: {},
    directories: [],
    recentSessionIds: [],
    customTitles: {},
    sessionEngines: {}
  })
})

afterEach(() => {
  resetHistoryLoadForTests()
})

describe('a click on a LIVE evicted entry', () => {
  it('opens it with no read, so the tail is neither stamped historical nor made permanent', async () => {
    // A fill was refused: the entry holds the sender's optimistic tail, is live, and
    // is still marked evicted.
    evictedEntry(['tail-1'], { sdkActive: true })
    loadSessionHistory.mockResolvedValue(history('h1', 'h2', 'tail-1'))
    await loadResumedTranscript('sess', { resumeSessionId: 'sess' })
    loadSessionHistory.mockClear()
    expect(store().sessions['sess'].evicted).toBe(true)

    // The click: resident, nothing loads.
    expect(opensResident(store().sessions['sess'])).toBe(true)
    expect(loadSessionHistory).not.toHaveBeenCalled()
    expect(store().sessions['sess'].evicted).toBe(true)
    expect(store().sessions['sess'].isHistorical).toBe(false)

    // The engine goes idle; now a click reloads, replacing the tail.
    patchLocalSession('sess', { sdkActive: false })
    expect(opensResident(store().sessions['sess'])).toBe(false)
    const result = await loadSessionIntoStore(INFO, {
      isCurrent: () => true,
      replace: replaceOnClick(store().sessions['sess'])
    })
    expect(result).toBe('loaded')
    expect(ids('sess')).toEqual(['h1', 'h2', 'tail-1'])
    expect(store().sessions['sess'].evicted).toBe(false)
  })

  it('classifies the other entries: held, never loaded, idle evicted', () => {
    patchLocalSession('held', { sdkActive: false }, { create: true })
    evictedEntry()
    expect(opensResident(store().sessions['held'])).toBe(true)
    expect(opensResident(undefined)).toBe(false)
    expect(opensResident(store().sessions['sess'])).toBe(false)
  })
})

describe('sidebar actions that need a transcript (auto-rename, watch toggle)', () => {
  it('use a LIVE evicted entry as it is: no read, no historical stamp, flag kept', async () => {
    // The refused-fill tail of a running session. A load here would stamp it
    // historical, clear the flag, and freeze the tail as the whole conversation.
    evictedEntry(['tail-1'], { sdkActive: true })
    // What the `session:created` observer does before the fill: the session is live.
    store().markSessionLive('sess')
    loadSessionHistory.mockResolvedValue(history('h1', 'h2', 'tail-1'))

    expect(await ensureTranscriptLoaded('sess')).toBe('resident')

    expect(loadSessionHistory).not.toHaveBeenCalled()
    expect(store().sessions['sess'].isHistorical).toBe(false)
    expect(store().sessions['sess'].evicted).toBe(true)
    expect(ids('sess')).toEqual(['tail-1'])
  })

  it('load an idle evicted entry in replace mode, through the engine-aware loader', async () => {
    evictedEntry(['tail-1'])
    loadSessionHistory.mockResolvedValue(history('h1', 'h2', 'tail-1'))

    expect(await ensureTranscriptLoaded('sess')).toBe('loaded')

    expect(ids('sess')).toEqual(['h1', 'h2', 'tail-1'])
    expect(store().sessions['sess'].evicted).toBe(false)
  })

  it('use a session that holds its transcript as it is, and report one that is not listed', async () => {
    patchLocalSession('held', { messages: [message('m')] }, { create: true })
    expect(await ensureTranscriptLoaded('held')).toBe('resident')
    expect(await ensureTranscriptLoaded('nobody')).toBe('unlisted')
    expect(loadSessionHistory).not.toHaveBeenCalled()
  })
})

describe('a declined load that a newer click superseded', () => {
  it('Claude: skipped, not declined, once superseded', async () => {
    evictedEntry(['tail-1'])
    loadSessionHistory.mockRejectedValue(new Error('disk gone'))

    const result = await loadSessionIntoStore(INFO, { isCurrent: () => false, replace: true })

    expect(result).toBe('skipped')
  })
})

describe('a replace that lands after the session went live', () => {
  it('click path: is declined, so a running session keeps its transcript and is not stamped historical', async () => {
    // Idle evicted entry holding a tail; the user clicks it and the read is slow.
    evictedEntry(['tail-1'])
    let release!: (value: unknown) => void
    loadSessionHistory.mockReturnValue(new Promise((resolve) => (release = resolve)))
    const click = loadSessionIntoStore(INFO, {
      isCurrent: () => true,
      replace: replaceOnClick(store().sessions['sess'])
    })

    // Meanwhile the user sends: the engine spawns and live events fold in.
    patchLocalSession('sess', { sdkActive: true, messages: [message('tail-1'), message('live-1')] })
    store().markSessionLive('sess')
    release(history('h1', 'h2'))

    // PRE-FIX: strip + loadHistoricalSession wiped the live transcript and stamped
    // the running session historical.
    expect(await click).toBe('declined')
    expect(ids('sess')).toEqual(['tail-1', 'live-1'])
    expect(store().sessions['sess'].isHistorical).toBe(false)
  })

  it('covers the other callers of the loader too (rename / watch toggle go through it)', async () => {
    evictedEntry(['tail-1'])
    let release!: (value: unknown) => void
    loadSessionHistory.mockReturnValue(new Promise((resolve) => (release = resolve)))
    const rename = ensureTranscriptLoaded('sess')

    patchLocalSession('sess', { sdkActive: true, messages: [message('live-1')] })
    store().markSessionLive('sess')
    release(history('h1'))

    expect(await rename).toBe('declined')
    expect(ids('sess')).toEqual(['live-1'])
    expect(store().sessions['sess'].isHistorical).toBe(false)
  })

  it.each([
    [
      'opencode',
      'loadOpencodeHistory',
      { messages: [message('h1')], statusLine: null, lastModel: null }
    ]
  ] as const)('guards the %s commit site too', async (engineId, api, read) => {
    evictedEntry(['tail-1'])
    let release!: (value: unknown) => void
    ;(window.api as unknown as Record<string, ReturnType<typeof vi.fn>>)[api].mockReturnValue(
      new Promise((resolve) => (release = resolve))
    )
    const click = loadSessionIntoStore(
      { ...INFO, engineId },
      { isCurrent: () => true, replace: replaceOnClick(store().sessions['sess']) }
    )

    patchLocalSession('sess', { sdkActive: true, messages: [message('tail-1'), message('live-1')] })
    store().markSessionLive('sess')
    release(read)

    expect(await click).toBe('declined')
    expect(ids('sess')).toEqual(['tail-1', 'live-1'])
    expect(store().sessions['sess'].isHistorical).toBe(false)
  })
})

describe('a click whose read cannot replace a held transcript', () => {
  it('is declined (the caller still navigates) and leaves the entry evicted for the next click', async () => {
    evictedEntry(['tail-1'])
    const opencode: SessionInfo = { ...INFO, engineId: 'opencode' }
    ;(window.api as unknown as { loadOpencodeHistory: unknown }).loadOpencodeHistory = vi.fn(
      async () => Promise.reject(new Error('opencode is down'))
    )

    const result = await loadSessionIntoStore(opencode, {
      isCurrent: () => true,
      replace: replaceOnClick(store().sessions['sess'])
    })

    // `skipped` is the only result that stops the click: `declined` opens the tail.
    expect(result).toBe('declined')
    expect(ids('sess')).toEqual(['tail-1'])
    expect(store().sessions['sess'].evicted).toBe(true)
  })

  it('an empty read over a held transcript is declined the same way', async () => {
    evictedEntry(['tail-1'])
    loadSessionHistory.mockResolvedValue(history())

    const result = await loadSessionIntoStore(INFO, {
      isCurrent: () => true,
      replace: true
    })

    expect(result).toBe('declined')
    expect(ids('sess')).toEqual(['tail-1'])
    expect(store().sessions['sess'].evicted).toBe(true)
  })

  it('a Claude read that rejects over a held transcript is declined and logged, not thrown', async () => {
    evictedEntry(['tail-1'])
    loadSessionHistory.mockRejectedValue(new Error('disk gone'))

    const result = await loadSessionIntoStore(INFO, { isCurrent: () => true, replace: true })

    expect(result).toBe('declined')
    expect(ids('sess')).toEqual(['tail-1'])
    expect(logRelay).toHaveBeenCalledWith(
      'warn',
      'SessionHistory',
      expect.stringContaining('disk gone')
    )
  })

  it('a Claude rejection over NOTHING held still propagates, as the click path always has', async () => {
    evictedEntry()
    loadSessionHistory.mockRejectedValue(new Error('disk gone'))
    await expect(
      loadSessionIntoStore(INFO, { isCurrent: () => true, replace: true })
    ).rejects.toThrow('disk gone')
  })

  it('a superseded load is skipped, not declined', async () => {
    evictedEntry(['tail-1'])
    loadSessionHistory.mockResolvedValue(history('d1'))
    expect(await loadSessionIntoStore(INFO, { isCurrent: () => false, replace: true })).toBe(
      'skipped'
    )
  })
})

describe('the failed-load flag', () => {
  it('is set when the session is not listed, and a retry clears it before reading', async () => {
    evictedEntry()
    useSessionStore.setState({ directories: [] })

    await reloadActiveTranscript('sess')

    expect(store().sessions['sess'].transcriptLoadFailed).toBe(true)
    expect(store().sessions['sess'].evicted).toBe(true)

    // Retry: listed now, and the read is held open — the flag is already down, so the
    // chat is back on the spinner while it waits.
    useSessionStore.setState({ directories: [directory()] })
    let release!: (value: unknown) => void
    loadSessionHistory.mockReturnValue(new Promise((resolve) => (release = resolve)))
    const retry = reloadActiveTranscript('sess')
    expect(store().sessions['sess'].transcriptLoadFailed).toBe(false)

    release(history('d1', 'd2'))
    await retry
    expect(ids('sess')).toEqual(['d1', 'd2'])
    expect(store().sessions['sess'].transcriptLoadFailed).toBe(false)
    expect(store().sessions['sess'].evicted).toBe(false)
  })

  it('is set when the read fails, and any load that lands clears it', async () => {
    evictedEntry()
    loadSessionHistory.mockRejectedValue(new Error('disk gone'))

    await reloadActiveTranscript('sess')
    expect(store().sessions['sess'].transcriptLoadFailed).toBe(true)

    // The sidebar click path, with no reload involved.
    loadSessionHistory.mockReset()
    loadSessionHistory.mockResolvedValue(history('d1'))
    await loadSessionIntoStore(INFO, { isCurrent: () => true, replace: true })
    expect(store().sessions['sess'].transcriptLoadFailed).toBe(false)
  })

  it('is not set when the session went live meanwhile', async () => {
    evictedEntry()
    let release!: (value: unknown) => void
    loadSessionHistory.mockReturnValue(new Promise((resolve) => (release = resolve)))

    const pending = reloadActiveTranscript('sess')
    patchLocalSession('sess', { sdkActive: true })
    release(history('stale'))
    await pending

    expect(store().sessions['sess'].transcriptLoadFailed).toBe(false)
  })
})

describe('a send waits for the reload in flight', () => {
  it('awaitReloadBeforeSpawn resolves only once the reload settles', async () => {
    evictedEntry()
    let release!: (value: unknown) => void
    loadSessionHistory.mockReturnValue(new Promise((resolve) => (release = resolve)))
    const reload = reloadActiveTranscript('sess')
    expect(awaitTranscriptReload('sess')).toBeDefined()

    let waited = false
    const gate = awaitReloadBeforeSpawn('sess').then(() => (waited = true))
    await Promise.resolve()
    expect(waited).toBe(false)

    release(history('h1', 'h2'))
    await gate
    await reload
    expect(waited).toBe(true)
    expect(ids('sess')).toEqual(['h1', 'h2'])
    // Cleared on settle.
    expect(awaitTranscriptReload('sess')).toBeUndefined()
  })

  it('does not wait when nothing is in flight, or the entry already holds a transcript', async () => {
    evictedEntry()
    await expect(awaitReloadBeforeSpawn('sess')).resolves.toBeUndefined()

    patchLocalSession('sess', { messages: [message('held')] })
    let release!: (value: unknown) => void
    loadSessionHistory.mockReturnValue(new Promise((resolve) => (release = resolve)))
    const reload = reloadActiveTranscript('sess')
    try {
      // A held transcript means a spawn can resume right away; the reload may be slow.
      await expect(awaitReloadBeforeSpawn('sess')).resolves.toBeUndefined()
    } finally {
      release(history('held'))
      await reload
    }
  })

  it('settles on a failed reload too, so a send is never wedged behind it', async () => {
    evictedEntry()
    loadSessionHistory.mockRejectedValue(new Error('disk gone'))
    const reload = reloadActiveTranscript('sess')
    await awaitReloadBeforeSpawn('sess')
    await reload
    expect(store().sessions['sess'].transcriptLoadFailed).toBe(true)
  })
})

describe('a fill that live events already beat', () => {
  it('keeps the entry evicted and unseeded, so the next idle click replaces the tail', async () => {
    // The sender's optimistic turn is all the live entry holds when the fill lands.
    evictedEntry(['tail-1'], { sdkActive: true })
    loadSessionHistory.mockResolvedValue(history('h1', 'h2', 'tail-1'))

    await loadResumedTranscript('sess', { resumeSessionId: 'sess' })

    expect(ids('sess')).toEqual(['tail-1'])
    expect(store().sessions['sess'].evicted).toBe(true)
    expect(store().sessions['sess'].isHistorical).toBe(false)
    // The replica does not call the tail complete.
    const { getReplicaState } = await import('../../stores/replica')
    expect(getReplicaState().sessions['sess'].seeded).toBe(false)

    // The engine goes idle; the sidebar click now replaces it from disk.
    patchLocalSession('sess', { sdkActive: false })
    expect(replaceOnClick(store().sessions['sess'])).toBe(true)
    const result = await loadSessionIntoStore(INFO, {
      isCurrent: () => true,
      replace: replaceOnClick(store().sessions['sess'])
    })

    expect(result).toBe('loaded')
    expect(ids('sess')).toEqual(['h1', 'h2', 'tail-1'])
    expect(store().sessions['sess'].evicted).toBe(false)
  })

  it('a fill that cannot happen releases a live, empty, evicted entry from the spinner', async () => {
    evictedEntry([], { sdkActive: true })
    useSessionStore.setState({ directories: [] })

    await loadResumedTranscript('sess', { resumeSessionId: 'sess' })
    expect(store().sessions['sess'].evicted).toBe(false)

    evictedEntry([], { sdkActive: true })
    loadSessionHistory.mockRejectedValue(new Error('disk gone'))
    await loadResumedTranscript('sess', { resumeSessionId: 'sess' })
    expect(store().sessions['sess'].evicted).toBe(false)
  })

  it('but a held tail keeps its flag when the fill cannot happen', async () => {
    evictedEntry(['tail-1'], { sdkActive: true })
    loadSessionHistory.mockRejectedValue(new Error('disk gone'))

    await loadResumedTranscript('sess', { resumeSessionId: 'sess' })

    expect(store().sessions['sess'].evicted).toBe(true)
  })

  it('an applied fill clears the evicted flag', async () => {
    evictedEntry([], { sdkActive: true })
    loadSessionHistory.mockResolvedValue(history('h1', 'h2'))

    await loadResumedTranscript('sess', { resumeSessionId: 'sess' })

    expect(ids('sess')).toEqual(['h1', 'h2'])
    expect(store().sessions['sess'].evicted).toBe(false)
  })

  it('keeps the running X-Agents the read reports (ADR-105 §5)', async () => {
    evictedEntry([], { sdkActive: true })
    const record = { taskId: 's-abc123', taskType: 'dispatch', isBackgrounded: true, startedAt: 5 }
    loadSessionHistory.mockResolvedValue({
      ...(history('h1') as object),
      activeTasks: { toolu_1: record }
    })

    await loadResumedTranscript('sess', { resumeSessionId: 'sess' })

    expect(store().sessions['sess'].activeTasks).toEqual({ toolu_1: record })
  })

  it('keeps the subagent transcripts an opencode or pi read returns inline', async () => {
    evictedEntry([], { sdkActive: true })
    const child = { id: 'c1', role: 'assistant', content: [], timestamp: 1 }
    loadSessionHistory.mockResolvedValue({
      ...(history('h1') as object),
      subagentMessages: { call_old: [child] }
    })

    await loadResumedTranscript('sess', { resumeSessionId: 'sess' })

    expect(store().sessions['sess'].subagentMessages).toEqual({ call_old: [child] })
  })
})

describe('a sidebar click on a parent whose X-Agent still runs (ADR-105 §5)', () => {
  const record = { taskId: 's-abc123', taskType: 'dispatch', isBackgrounded: true, startedAt: 5 }
  const click = (info: SessionInfo): Promise<string> =>
    loadSessionIntoStore(info, { isCurrent: () => true, replace: false })

  it('Claude: the read’s active tasks reach the store beside the transcript', async () => {
    loadSessionHistory.mockResolvedValue({
      ...(history('h1') as object),
      activeTasks: { toolu_1: record }
    })
    expect(await click(INFO)).toBe('loaded')
    expect(store().sessions['sess'].isHistorical).toBe(true)
    expect(store().sessions['sess'].activeTasks).toEqual({ toolu_1: record })
  })

  const LOADERS = {
    opencode: 'loadOpencodeHistory',
    pi: 'loadPiHistory',
    antigravity: 'loadAntigravityHistory'
  } as const
  for (const engineId of ['opencode', 'pi', 'antigravity'] as const) {
    it(`${engineId}: the same`, async () => {
      const load = vi.fn(async () => ({
        messages: [message('h1')],
        statusLine: null,
        activeTasks: { toolu_1: record }
      }))
      ;(globalThis as unknown as { window: { api: Record<string, unknown> } }).window.api[
        LOADERS[engineId]
      ] = load
      expect(await click({ ...INFO, engineId })).toBe('loaded')
      expect(store().sessions['sess'].activeTasks).toEqual({ toolu_1: record })
    })
  }
})

describe('a cold load restores the reasoning level the engine stored (opencode, pi)', () => {
  const OC = { engineId: 'opencode', vendorId: 'openai', modelId: 'gpt-x' } as const
  const PI = { engineId: 'pi', vendorId: 'openai', modelId: 'gpt-x' } as const
  const OTHER = { engineId: 'opencode', vendorId: 'openai', modelId: 'gpt-other' } as const

  const read = (engineId: 'opencode' | 'pi', over: Record<string, unknown>): void => {
    const load = vi.fn(async () => ({ messages: [message('h1')], statusLine: null, ...over }))
    ;(window.api as unknown as Record<string, unknown>)[
      engineId === 'opencode' ? 'loadOpencodeHistory' : 'loadPiHistory'
    ] = load
  }
  const open = (engineId: 'opencode' | 'pi'): Promise<string> =>
    loadSessionIntoStore({ ...INFO, engineId }, { isCurrent: () => true, replace: false })

  it('opencode: the transcript variant seeds a session with no persisted model', async () => {
    read('opencode', { lastModel: OC, lastReasoning: { reasoningVariant: 'high' } })
    expect(await open('opencode')).toBe('loaded')
    expect(store().sessions['sess'].reasoningVariant).toBe('high')
  })

  it('opencode: no stored variant leaves the model default (null)', async () => {
    read('opencode', { lastModel: OC })
    await open('opencode')
    expect(store().sessions['sess'].reasoningVariant).toBeNull()
  })

  it('pi: the transcript thinking level becomes the effort', async () => {
    read('pi', { lastModel: PI, lastReasoning: { effort: 'medium' } })
    await open('pi')
    expect(store().sessions['sess'].effort).toBe('medium')
  })

  it('pi: no stored level leaves the effort unset', async () => {
    read('pi', { lastModel: PI })
    await open('pi')
    expect(store().sessions['sess'].effort).toBeNull()
  })

  it('seeds when the persisted model is the transcript one', async () => {
    useSessionStore.setState({ sessionEngines: { sess: { engineId: 'opencode', model: OC } } })
    read('opencode', { lastModel: OC, lastReasoning: { reasoningVariant: 'high' } })
    await open('opencode')
    expect(store().sessions['sess'].reasoningVariant).toBe('high')
  })

  it('leaves the reasoning alone when the persisted model differs from the transcript one', async () => {
    useSessionStore.setState({ sessionEngines: { sess: { engineId: 'opencode', model: OTHER } } })
    read('opencode', { lastModel: OC, lastReasoning: { reasoningVariant: 'high' } })
    await open('opencode')
    expect(store().sessions['sess'].reasoningVariant).toBeNull()
  })

  it('a persisted level beats the transcript one', async () => {
    useSessionStore.setState({
      sessionEngines: { sess: { engineId: 'pi', model: PI, effort: 'low' } }
    })
    read('pi', { lastModel: PI, lastReasoning: { effort: 'high' } })
    await open('pi')
    expect(store().sessions['sess'].effort).toBe('low')
  })

  it('the sidebar path (placeholder first, then the read) still restores it', async () => {
    // beginTranscriptPlaceholder has made an evicted entry that holds no level yet.
    beginTranscriptPlaceholder({ ...INFO, engineId: 'pi' })
    read('pi', { lastModel: PI, lastReasoning: { effort: 'medium' } })
    await loadSessionIntoStore(
      { ...INFO, engineId: 'pi' },
      { isCurrent: () => true, replace: replaceOnClick(store().sessions['sess']) }
    )
    expect(store().sessions['sess'].effort).toBe('medium')
  })

  it('an evicted entry that holds its own level keeps it', async () => {
    evictedEntry(['tail-1'], { effort: 'low' })
    useSessionStore.setState({
      sessionEngines: { sess: { engineId: 'pi', model: PI, effort: 'high' } }
    })
    read('pi', { lastModel: PI, lastReasoning: { effort: 'high' } })
    await loadSessionIntoStore(
      { ...INFO, engineId: 'pi' },
      { isCurrent: () => true, replace: replaceOnClick(store().sessions['sess']) }
    )
    expect(store().sessions['sess'].effort).toBe('low')
  })

  it('an evicted entry the user reset to the default stays at the default', async () => {
    read('opencode', { lastModel: OC, lastReasoning: { reasoningVariant: 'high' } })
    await open('opencode')
    expect(store().sessions['sess'].reasoningVariant).toBe('high')

    store().setReasoningVariant(null, 'sess')
    markViewEvicted(['sess'])
    await loadSessionIntoStore(
      { ...INFO, engineId: 'opencode' },
      { isCurrent: () => true, replace: replaceOnClick(store().sessions['sess']) }
    )
    expect(store().sessions['sess'].reasoningVariant).toBeNull()
  })

  it('a model change drops the restored level from the persisted entry', async () => {
    read('opencode', { lastModel: OC, lastReasoning: { reasoningVariant: 'high' } })
    await open('opencode')
    useSessionStore.setState({ activeSessionId: 'sess' })
    store().setSelectedModel('openai/gpt-other')
    expect(store().sessionEngines['sess'].model?.modelId).toBe('gpt-other')
    expect(store().sessionEngines['sess'].reasoningVariant).toBeUndefined()
    expect(store().sessionEngines['sess'].effort).toBeUndefined()
  })

  it('drops an effort the model catalog no longer lists', async () => {
    useSessionStore.setState({
      availableModels: [
        { value: 'openai/gpt-x', engineId: 'pi', supportedEffortLevels: ['low', 'medium'] }
      ] as never
    })
    read('pi', { lastModel: PI, lastReasoning: { effort: 'max' } })
    await open('pi')
    expect(store().sessions['sess'].effort).toBeNull()
  })

  it('drops a variant the model catalog no longer lists', async () => {
    useSessionStore.setState({
      availableModels: [
        { value: 'openai/gpt-x', engineId: 'opencode', reasoningVariants: ['low', 'high'] }
      ] as never
    })
    read('opencode', { lastModel: OC, lastReasoning: { reasoningVariant: 'xhigh' } })
    await open('opencode')
    expect(store().sessions['sess'].reasoningVariant).toBeNull()
  })
})

describe('a cold Antigravity load restores the level ClaudeUI recorded (session_meta.effort)', () => {
  const AGY = { engineId: 'antigravity', vendorId: 'google', modelId: 'gemini-4-carbon' } as const
  const read = (over: Record<string, unknown>): void => {
    ;(window.api as unknown as Record<string, unknown>).loadAntigravityHistory = vi.fn(
      async () => ({ messages: [message('h1')], statusLine: null, ...over })
    )
  }
  const open = (): Promise<string> =>
    loadSessionIntoStore(
      { ...INFO, engineId: 'antigravity' },
      { isCurrent: () => true, replace: false }
    )

  it('the load’s recorded model and level seed the reopened session', async () => {
    read({ lastModel: AGY, lastReasoning: { effort: 'low' } })
    expect(await open()).toBe('loaded')
    expect(store().sessions['sess'].effort).toBe('low')
    expect(store().sessionEngines['sess']).toMatchObject({ model: AGY, effort: 'low' })
  })

  it('the registry’s level (booted from the row) restores it when the load seeds nothing', async () => {
    useSessionStore.setState({
      sessionEngines: { sess: { engineId: 'antigravity', model: AGY, effort: 'medium' } }
    })
    read({ lastModel: null, lastReasoning: null })
    await open()
    expect(store().sessions['sess'].effort).toBe('medium')
  })

  it('a conversation never run in ClaudeUI keeps agy’s default (no level)', async () => {
    read({ lastModel: null, lastReasoning: null })
    await open()
    expect(store().sessions['sess'].effort).toBeNull()
  })
})

describe('finishHydrate', () => {
  it('never throws, so a post-hydrate read cannot keep the app from rendering', () => {
    // A hydrate stub that returns nothing is exactly what crashed the web entry point.
    expect(() => finishHydrate(undefined as never)).not.toThrow()
    expect(logRelay).toHaveBeenCalledWith(
      'warn',
      'SessionHistory',
      expect.stringContaining('could not start')
    )
  })
})

describe('an Antigravity session (S6 Part B: agy’s replay, read by the host)', () => {
  const AGY: SessionInfo = { ...INFO, engineId: 'antigravity', title: 'Create And Read Files' }
  const api = (): Record<string, unknown> =>
    (window as unknown as { api: Record<string, unknown> }).api

  it('a click reads it through loadAntigravityHistory, never Claude’s transcript store', async () => {
    const load = vi.fn(async () => ({
      messages: [message('h1'), message('h2')],
      statusLine: null,
      lastModel: null,
      lastReasoning: null
    }))
    api().loadAntigravityHistory = load
    expect(await loadSessionIntoStore(AGY, { isCurrent: () => true })).toBe('loaded')
    expect(load).toHaveBeenCalledWith('sess')
    expect(loadSessionHistory).not.toHaveBeenCalled()
    expect(ids('sess')).toEqual(['h1', 'h2'])
    expect(store().sessions['sess'].isHistorical).toBe(true)
    expect(store().sessionEngines.sess?.engineId).toBe('antigravity')
    expect(store().customTitles.sess).toBe('Create And Read Files')
  })

  it('a rejected read (agy needs a sign-in) propagates over nothing held, so the click shows it', async () => {
    api().loadAntigravityHistory = vi.fn(async () =>
      Promise.reject(new Error('Antigravity needs you to sign in to read this conversation'))
    )
    await expect(loadSessionIntoStore(AGY, { isCurrent: () => true })).rejects.toThrow(
      'sign in to read this conversation'
    )
  })

  it('a rejected read over a held transcript is declined and logged, not thrown', async () => {
    evictedEntry(['tail-1'])
    api().loadAntigravityHistory = vi.fn(async () => Promise.reject(new Error('gate down')))
    const result = await loadSessionIntoStore(AGY, { isCurrent: () => true, replace: true })
    expect(result).toBe('declined')
    expect(ids('sess')).toEqual(['tail-1'])
    expect(logRelay).toHaveBeenCalledWith(
      'warn',
      'SessionHistory',
      expect.stringContaining('gate down')
    )
  })

  it('gives its placeholder its own engine, never Claude’s default', () => {
    beginTranscriptPlaceholder(AGY)
    expect(store().sessionEngines.sess?.engineId).toBe('antigravity')
  })

  it('a failed click keeps agy’s reason for the failed view (review minor 1); a load that lands drops it', async () => {
    api().loadAntigravityHistory = vi.fn(async () =>
      Promise.reject(
        new Error(
          "Error invoking remote method 'session:load-antigravity-history': Error: Antigravity needs you to sign in to read this conversation"
        )
      )
    )
    beginTranscriptPlaceholder(AGY)
    await loadClickedSession(AGY, { isCurrent: () => true })
    expect(store().sessions.sess.transcriptLoadFailed).toBe(true)
    expect(store().sessions.sess.transcriptLoadError).toBe(
      'Antigravity needs you to sign in to read this conversation'
    )
    api().loadAntigravityHistory = vi.fn(async () => ({
      messages: [message('h1')],
      statusLine: null
    }))
    await loadClickedSession(AGY, { isCurrent: () => true })
    expect(store().sessions.sess.transcriptLoadFailed).toBe(false)
    expect(store().sessions.sess.transcriptLoadError).toBeNull()
  })

  it('the reload of an evicted entry keeps the reason too', async () => {
    evictedEntry()
    useSessionStore.setState({
      directories: [{ cwd: '/p', projectKey: '-p', folderName: 'p', sessions: [AGY] }] as never
    })
    api().loadAntigravityHistory = vi.fn(async () =>
      Promise.reject(new Error('ClaudeUI cannot read Antigravity conversations: no Node runtime'))
    )
    await reloadActiveTranscript('sess')
    expect(store().sessions.sess.transcriptLoadError).toBe(
      'ClaudeUI cannot read Antigravity conversations: no Node runtime'
    )
  })

  it('another engine’s failure shows no reason, as before', async () => {
    loadSessionHistory.mockRejectedValue(new Error('disk gone'))
    beginTranscriptPlaceholder(INFO)
    await loadClickedSession(INFO, { isCurrent: () => true })
    expect(store().sessions.sess.transcriptLoadFailed).toBe(true)
    expect(store().sessions.sess.transcriptLoadError ?? null).toBeNull()
  })
})
