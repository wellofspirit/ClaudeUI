/**
 * @vitest-environment node
 *
 * Tests for pi model discovery: mapping/grouping a mocked get_available_models
 * catalog into EngineModelGroup[]/ModelInfo, caching, and graceful failure.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { MODEL_UNAVAILABLE_CODE } from '../../../shared/model-errors'

const {
  mockStart,
  mockRequest,
  mockDispose,
  MockPiRpcClient,
  mockLocatePiLaunch,
  mockPiBinaryAvailable,
  mockLoadEngineConfig
} = vi.hoisted(() => {
  const mockStart = vi.fn().mockResolvedValue(undefined)
  const mockRequest = vi.fn()
  const mockDispose = vi.fn()
  // Regular `function` (not an arrow fn) — this mock is invoked via `new
  // PiRpcClient(...)` in production code, and arrow functions have no
  // [[Construct]] slot.
  const MockPiRpcClient = vi.fn().mockImplementation(function () {
    return { start: mockStart, request: mockRequest, dispose: mockDispose }
  })
  const mockLocatePiLaunch = vi.fn().mockReturnValue({ command: '/fake/pi', args: [] })
  const mockPiBinaryAvailable = vi.fn().mockReturnValue(true)
  const mockLoadEngineConfig = vi.fn().mockReturnValue({})
  return {
    mockStart,
    mockRequest,
    mockDispose,
    MockPiRpcClient,
    mockLocatePiLaunch,
    mockPiBinaryAvailable,
    mockLoadEngineConfig
  }
})

vi.mock('../PiRpcClient', () => ({ PiRpcClient: MockPiRpcClient }))
vi.mock('../pi-locate', () => ({
  PI_APPROVE_ARGS: ['--approve'],
  locatePiLaunch: mockLocatePiLaunch,
  piBinaryAvailable: mockPiBinaryAvailable
}))
vi.mock('../../services/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}))
// `mockLoadEngineConfig` returns what is ON DISK; the real read-time normaliser
// runs over it, as `loadEngineConfig('pi')` does in production.
vi.mock('../../services/ui-config', async () => {
  const { normalizePiEngineConfig } = await vi.importActual<
    typeof import('../../../shared/pi-model-allowlist')
  >('../../../shared/pi-model-allowlist')
  return {
    loadEngineConfig: (engineId: string) =>
      normalizePiEngineConfig(structuredClone(mockLoadEngineConfig(engineId)))
  }
})

const CATALOG = [
  {
    id: 'gpt-5.6-luna',
    name: 'GPT-5.6 Luna',
    api: 'openai-responses',
    provider: 'openai-codex',
    baseUrl: 'https://api.openai.com',
    reasoning: true,
    input: ['text', 'image'],
    contextWindow: 128_000,
    maxTokens: 16384,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  },
  {
    id: 'claude-sonnet-4-6',
    name: 'Claude Sonnet 4.6',
    api: 'anthropic-messages',
    provider: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    reasoning: true,
    input: ['text'],
    contextWindow: 200_000,
    maxTokens: 8192,
    cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }
  }
]

let previous: { cancelPiRecoveryProbeForTests: () => void } | null = null

async function importFresh() {
  // A failed probe arms a background re-probe; the instance being discarded
  // must not spawn it into a later test's mocks.
  previous?.cancelPiRecoveryProbeForTests()
  vi.resetModules()
  const fresh = await import('../model-discovery')
  previous = fresh
  return fresh
}

beforeEach(() => {
  mockStart.mockClear().mockResolvedValue(undefined)
  mockRequest.mockReset()
  mockDispose.mockClear()
  mockLocatePiLaunch.mockClear().mockReturnValue({ command: '/fake/pi', args: [] })
  mockPiBinaryAvailable.mockClear().mockReturnValue(true)
  MockPiRpcClient.mockClear()
  mockLoadEngineConfig.mockReset().mockReturnValue({})
})

describe('discoverPiModels', () => {
  it('filters per provider while keeping the management catalog unfiltered', async () => {
    mockRequest.mockResolvedValue({ success: true, data: { models: CATALOG } })
    mockLoadEngineConfig.mockReturnValue({
      piConfig: { modelAllowlist: { anthropic: ['claude-sonnet-4-6'], 'openai-codex': [] } }
    })
    const { discoverPiModels, getPiModelCatalogGroups } = await importFresh()

    expect(
      (await discoverPiModels()).flatMap((group) => group.models.map((model) => model.value))
    ).toEqual(['anthropic/claude-sonnet-4-6'])
    expect(
      (await getPiModelCatalogGroups()).flatMap((group) => group.models.map((model) => model.value))
    ).toEqual(['openai-codex/gpt-5.6-luna', 'anthropic/claude-sonnet-4-6'])
  })

  it('getPiAllowedModelCatalog returns the RAW rows discoverPiModels shows (one filter), never throws on failure', async () => {
    mockRequest.mockResolvedValue({ success: true, data: { models: CATALOG } })
    mockLoadEngineConfig.mockReturnValue({
      piConfig: { modelAllowlist: { anthropic: ['claude-sonnet-4-6'], 'openai-codex': [] } }
    })
    const { discoverPiModels, getPiAllowedModelCatalog } = await importFresh()
    const raw = await getPiAllowedModelCatalog()
    expect(raw.map((m) => `${m.provider}/${m.id}`)).toEqual(['anthropic/claude-sonnet-4-6'])
    // The fields the picker's ModelInfo drops are there.
    expect(raw[0]).toMatchObject({ contextWindow: expect.any(Number), cost: expect.any(Object) })
    expect(
      (await discoverPiModels()).flatMap((group) => group.models.map((model) => model.value))
    ).toEqual(raw.map((m) => `${m.provider}/${m.id}`))

    // A failed probe is an empty catalog.
    mockRequest.mockRejectedValue(new Error('boom'))
    const fresh = await importFresh()
    expect(await fresh.getPiAllowedModelCatalog()).toEqual([])
  })

  it('treats an empty list under a provider key as none of that provider', async () => {
    mockRequest.mockResolvedValue({ success: true, data: { models: CATALOG } })
    mockLoadEngineConfig.mockReturnValue({
      piConfig: { modelAllowlist: { anthropic: [], 'openai-codex': [] } }
    })
    const { discoverPiModels } = await importFresh()

    expect(await discoverPiModels()).toEqual([])
  })

  it('reads a legacy EMPTY global list as "all" (ADR-074 §1 ruling)', async () => {
    mockRequest.mockResolvedValue({ success: true, data: { models: CATALOG } })
    mockLoadEngineConfig.mockReturnValue({ piConfig: { modelAllowlist: [] } })
    const { discoverPiModels } = await importFresh()

    expect((await discoverPiModels()).map((group) => group.vendorId)).toEqual([
      'openai-codex',
      'anthropic'
    ])
  })

  // The owner's real config (ADR-074 Context §1): a global list naming two
  // OpenRouter models hid ChatGPT's `openai-codex` route, whose 8 models pi
  // reported as available, along with every provider added after it.
  it("migrates the owner's legacy list: openrouter shows 2, openai-codex all 8", async () => {
    const piModel = (provider: string, id: string) => ({
      ...CATALOG[0],
      provider,
      id,
      name: id
    })
    const openrouter = [
      'deepseek/deepseek-v4-flash-0731',
      'moonshotai/kimi-k3',
      'z-ai/glm-5.3'
    ].map((id) => piModel('openrouter', id))
    const codex = Array.from({ length: 8 }, (_, index) => piModel('openai-codex', `gpt-${index}`))
    mockRequest.mockResolvedValue({ success: true, data: { models: [...openrouter, ...codex] } })
    mockLoadEngineConfig.mockReturnValue({
      piConfig: {
        modelAllowlist: [
          'openrouter/deepseek/deepseek-v4-flash-0731',
          'openrouter/moonshotai/kimi-k3'
        ]
      }
    })
    const { discoverPiModels } = await importFresh()

    const groups = await discoverPiModels()
    const count = (vendorId: string) =>
      groups.find((group) => group.vendorId === vendorId)?.models.length ?? 0
    expect(count('openrouter')).toBe(2)
    expect(count('openai-codex')).toBe(8)
    expect(
      groups.find((group) => group.vendorId === 'openrouter')!.models.map((model) => model.value)
    ).toEqual(['openrouter/deepseek/deepseek-v4-flash-0731', 'openrouter/moonshotai/kimi-k3'])
  })

  it('reloads allowlist changes after cache invalidation', async () => {
    mockRequest.mockResolvedValue({ success: true, data: { models: CATALOG } })
    mockLoadEngineConfig.mockReturnValue({
      piConfig: { modelAllowlist: { 'openai-codex': ['gpt-5.6-luna'], anthropic: [] } }
    })
    const { discoverPiModels, invalidatePiModelCache } = await importFresh()
    expect((await discoverPiModels())[0].vendorId).toBe('openai-codex')

    mockLoadEngineConfig.mockReturnValue({
      piConfig: { modelAllowlist: { 'openai-codex': [], anthropic: ['claude-sonnet-4-6'] } }
    })
    invalidatePiModelCache()
    expect((await discoverPiModels())[0].vendorId).toBe('anthropic')
  })

  it('groups models by provider with the correct ModelInfo shape', async () => {
    mockRequest.mockResolvedValue({ success: true, data: { models: CATALOG } })
    const { discoverPiModels } = await importFresh()

    const groups = await discoverPiModels()
    expect(groups).toHaveLength(2)

    const codex = groups.find((g) => g.vendorId === 'openai-codex')!
    expect(codex.engineId).toBe('pi')
    expect(codex.vendorName).toBe('openai-codex')
    expect(codex.models).toEqual([
      {
        value: 'openai-codex/gpt-5.6-luna',
        displayName: 'GPT-5.6 Luna',
        description: 'GPT-5.6 Luna · 128k ctx',
        engineId: 'pi',
        vendorId: 'openai-codex',
        vision: true,
        toolCalling: true,
        // CATALOG's gpt-5.6-luna carries reasoning:true — M2b flips
        // supportsEffort/supportedEffortLevels per-model from that fact.
        supportsEffort: true,
        supportedEffortLevels: ['low', 'medium', 'high'],
        supportsAdaptiveThinking: false
      }
    ])

    const anthropic = groups.find((g) => g.vendorId === 'anthropic')!
    expect(anthropic.models[0]).toMatchObject({
      value: 'anthropic/claude-sonnet-4-6',
      vision: false,
      toolCalling: true,
      description: 'Claude Sonnet 4.6 · 200k ctx'
    })
  })

  it('every ModelInfo explicitly suppresses the Claude Adaptive-thinking heuristic (supportsAdaptiveThinking false), regardless of reasoning', async () => {
    // Guard for the real-app bug where a pi session showed Claude's Adaptive
    // picker: InputBox derives it via claudeModelCapabilities(selectedModel),
    // whose id heuristics treat unknown model families as "assume modern".
    // The explicit false flag (opencode-discovery precedent) is what keeps it
    // hidden — UNCONDITIONALLY, even for reasoning:true models (M2b: those
    // get an per-model EFFORT picker instead, never an Adaptive/thinking-mode
    // one — pi has no thinking-MODE axis at all, only a level dial).
    mockRequest.mockResolvedValue({ success: true, data: { models: CATALOG } })
    const { discoverPiModels } = await importFresh()
    const groups = await discoverPiModels()
    expect(groups.length).toBeGreaterThan(0)
    for (const group of groups) {
      for (const model of group.models) {
        expect(model.supportsAdaptiveThinking).toBe(false)
      }
    }
  })

  it('reasoning:true models get supportsEffort:true + the conservative low/medium/high levels; reasoning:false models keep supportsEffort:false (M2b)', async () => {
    const mixedCatalog = [
      ...CATALOG,
      {
        id: 'gpt-5-mini',
        name: 'GPT-5 Mini',
        api: 'openai-responses',
        provider: 'openai-codex',
        baseUrl: 'https://api.openai.com',
        reasoning: false,
        input: ['text'],
        contextWindow: 128_000,
        maxTokens: 16384,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
      }
    ]
    mockRequest.mockResolvedValue({ success: true, data: { models: mixedCatalog } })
    const { discoverPiModels } = await importFresh()
    const groups = await discoverPiModels()
    const codex = groups.find((g) => g.vendorId === 'openai-codex')!

    const luna = codex.models.find((m) => m.value === 'openai-codex/gpt-5.6-luna')!
    expect(luna.supportsEffort).toBe(true)
    expect(luna.supportedEffortLevels).toEqual(['low', 'medium', 'high'])

    const mini = codex.models.find((m) => m.value === 'openai-codex/gpt-5-mini')!
    expect(mini.supportsEffort).toBe(false)
    expect(mini.supportedEffortLevels).toBeUndefined()
  })

  it('spawns with --mode rpc --no-session, cwd os.homedir()', async () => {
    mockRequest.mockResolvedValue({ success: true, data: { models: CATALOG } })
    const { discoverPiModels } = await importFresh()
    await discoverPiModels()
    expect(MockPiRpcClient).toHaveBeenCalledWith(
      { command: '/fake/pi', args: [] },
      // `--approve`: the ephemeral probe skips pi's own trust store too.
      expect.objectContaining({ args: ['--mode', 'rpc', '--approve', '--no-session'] })
    )
    expect(mockDispose).toHaveBeenCalled()
  })

  it('returns [] when the binary is not available (never spawns)', async () => {
    mockPiBinaryAvailable.mockReturnValue(false)
    const { discoverPiModels } = await importFresh()
    expect(await discoverPiModels()).toEqual([])
    expect(MockPiRpcClient).not.toHaveBeenCalled()
  })

  it('returns [] on an RPC failure (success: false)', async () => {
    mockRequest.mockResolvedValue({ success: false, error: 'no auth' })
    const { discoverPiModels } = await importFresh()
    expect(await discoverPiModels()).toEqual([])
  })

  it('returns [] and disposes the client when the request throws/times out', async () => {
    mockRequest.mockRejectedValue(new Error('timed out'))
    const { discoverPiModels } = await importFresh()
    expect(await discoverPiModels()).toEqual([])
    expect(mockDispose).toHaveBeenCalled()
  })

  it('caches a non-empty result — a second call does not re-spawn', async () => {
    mockRequest.mockResolvedValue({ success: true, data: { models: CATALOG } })
    const { discoverPiModels } = await importFresh()
    await discoverPiModels()
    await discoverPiModels()
    expect(MockPiRpcClient).toHaveBeenCalledTimes(1)
  })

  it('negative-caches an empty catalog — a second call within the cooldown does NOT re-spawn a 15s probe', async () => {
    mockRequest.mockResolvedValue({ success: true, data: { models: [] } })
    const { discoverPiModels } = await importFresh()
    await discoverPiModels()
    await discoverPiModels()
    expect(MockPiRpcClient).toHaveBeenCalledTimes(1)
  })

  it('invalidatePiModelCache() clears the negative cache so the next call re-spawns', async () => {
    mockRequest.mockResolvedValue({ success: true, data: { models: [] } })
    const { discoverPiModels, invalidatePiModelCache } = await importFresh()
    await discoverPiModels()
    invalidatePiModelCache() // e.g. a `pi /login` fired this
    await discoverPiModels()
    expect(MockPiRpcClient).toHaveBeenCalledTimes(2)
  })

  it('the empty negative cache EXPIRES — after the TTL a fresh probe runs (no permanent stick)', async () => {
    vi.useFakeTimers()
    try {
      mockRequest.mockResolvedValue({ success: true, data: { models: [] } })
      const { discoverPiModels } = await importFresh()
      await discoverPiModels()
      await discoverPiModels()
      expect(MockPiRpcClient).toHaveBeenCalledTimes(1) // within the cooldown
      vi.advanceTimersByTime(61_000) // past EMPTY_CACHE_TTL_MS (60s)
      await discoverPiModels()
      expect(MockPiRpcClient).toHaveBeenCalledTimes(2) // cooldown lapsed → re-probe
    } finally {
      vi.useRealTimers()
    }
  })

  it('invalidatePiModelCache() clears the non-empty cache so the next call re-spawns', async () => {
    mockRequest.mockResolvedValue({ success: true, data: { models: CATALOG } })
    const { discoverPiModels, invalidatePiModelCache } = await importFresh()
    await discoverPiModels()
    invalidatePiModelCache()
    await discoverPiModels()
    expect(MockPiRpcClient).toHaveBeenCalledTimes(2)
  })
})

afterEach(() => {
  previous?.cancelPiRecoveryProbeForTests()
  vi.useRealTimers()
})

/**
 * A FAILED probe (timeout, spawn error, `success:false`, the process exiting)
 * is not pi saying it has no models. At boot it is the common case — the probe
 * races credential sync and harness detection — so it backs off briefly
 * instead of negative-caching for 60s, heals itself with one background
 * re-probe, and tells the recovered listeners so clients that were answered []
 * read their models again.
 */
describe('failed probes: short backoff, background recovery, recovered signal', () => {
  const failing = (): void => {
    mockRequest.mockRejectedValue(new Error('request "get_available_models" timed out'))
  }
  const answering = (models: unknown[]): void => {
    mockRequest.mockResolvedValue({ success: true, data: { models } })
  }

  it('backs off only briefly after a failure, and the background re-probe does not loop', async () => {
    vi.useFakeTimers()
    failing()
    const { discoverPiModels } = await importFresh()
    expect(await discoverPiModels()).toEqual([])
    expect(MockPiRpcClient).toHaveBeenCalledTimes(1)

    // Within the backoff: [] without a spawn.
    await vi.advanceTimersByTimeAsync(2_000)
    expect(await discoverPiModels()).toEqual([])
    expect(MockPiRpcClient).toHaveBeenCalledTimes(1)

    // The backoff (5s, not the empty answer's 60s) lapses: one background re-probe.
    await vi.advanceTimersByTimeAsync(3_000)
    expect(MockPiRpcClient).toHaveBeenCalledTimes(2)
    // It failed too, and schedules no successor: a broken pi is not polled.
    await vi.advanceTimersByTimeAsync(120_000)
    expect(MockPiRpcClient).toHaveBeenCalledTimes(2)

    // Past its backoff, a caller probes again.
    expect(await discoverPiModels()).toEqual([])
    expect(MockPiRpcClient).toHaveBeenCalledTimes(3)
  })

  it('an RPC error response is a failure too, not an empty answer', async () => {
    vi.useFakeTimers()
    mockRequest.mockResolvedValueOnce({ success: false, error: 'boom' })
    answering(CATALOG)
    const { discoverPiModels } = await importFresh()
    expect(await discoverPiModels()).toEqual([])

    await vi.advanceTimersByTimeAsync(5_000)
    expect(MockPiRpcClient).toHaveBeenCalledTimes(2)
    expect((await discoverPiModels()).flatMap((g) => g.models)).toHaveLength(2)
    expect(MockPiRpcClient).toHaveBeenCalledTimes(2)
  })

  it('a successful EMPTY answer (no auth) keeps its 60s negative cache and starts no re-probe', async () => {
    vi.useFakeTimers()
    answering([])
    const { discoverPiModels, onPiCatalogRecovered } = await importFresh()
    const recovered = vi.fn()
    onPiCatalogRecovered(recovered)
    expect(await discoverPiModels()).toEqual([])

    await vi.advanceTimersByTimeAsync(30_000)
    expect(await discoverPiModels()).toEqual([])
    await vi.advanceTimersByTimeAsync(29_000)
    expect(MockPiRpcClient).toHaveBeenCalledTimes(1)
    expect(recovered).not.toHaveBeenCalled()
  })

  it('a recovery after a degraded answer tells the listeners exactly once; warm reads never do', async () => {
    vi.useFakeTimers()
    mockRequest.mockRejectedValueOnce(new Error('pi process exited (code=null, signal=SIGTERM)'))
    answering(CATALOG)
    const { discoverPiModels, getPiModelCatalog, onPiCatalogRecovered } = await importFresh()
    const recovered = vi.fn()
    onPiCatalogRecovered(recovered)
    expect(await discoverPiModels()).toEqual([])
    expect(recovered).not.toHaveBeenCalled()

    // Nobody asks again: the background re-probe fills the catalog by itself.
    await vi.advanceTimersByTimeAsync(5_000)
    expect(recovered).toHaveBeenCalledTimes(1)

    // The reload the signal provokes reads the warm cache — no second signal,
    // no spawn, so a client reloading on it cannot loop.
    expect((await discoverPiModels()).flatMap((g) => g.models)).toHaveLength(2)
    expect(await getPiModelCatalog()).toEqual(CATALOG)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(recovered).toHaveBeenCalledTimes(1)
    expect(MockPiRpcClient).toHaveBeenCalledTimes(2)
  })

  it('a fill nobody was degraded for says nothing', async () => {
    answering(CATALOG)
    const { discoverPiModels, invalidatePiModelCache, onPiCatalogRecovered } = await importFresh()
    const recovered = vi.fn()
    onPiCatalogRecovered(recovered)
    await discoverPiModels()
    invalidatePiModelCache()
    await discoverPiModels()
    expect(MockPiRpcClient).toHaveBeenCalledTimes(2)
    expect(recovered).not.toHaveBeenCalled()
  })

  it('an invalidation supersedes the scheduled re-probe instead of stacking a second one', async () => {
    vi.useFakeTimers()
    mockRequest.mockRejectedValueOnce(new Error('timed out'))
    answering(CATALOG)
    const { discoverPiModels, invalidatePiModelCache, onPiCatalogRecovered } = await importFresh()
    const recovered = vi.fn()
    onPiCatalogRecovered(recovered)
    await discoverPiModels()

    await vi.advanceTimersByTimeAsync(3_000)
    invalidatePiModelCache() // e.g. credential sync rewrote auth.json
    // The re-probe armed by the failure is gone…
    await vi.advanceTimersByTimeAsync(2_500)
    expect(MockPiRpcClient).toHaveBeenCalledTimes(1)
    // …replaced by one armed from the invalidation, because a client still
    // holds the degraded [] and nothing else would re-probe for it.
    await vi.advanceTimersByTimeAsync(2_500)
    expect(MockPiRpcClient).toHaveBeenCalledTimes(2)
    expect(recovered).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(MockPiRpcClient).toHaveBeenCalledTimes(2)
  })

  it('an invalidation with no degraded answer outstanding arms nothing', async () => {
    vi.useFakeTimers()
    answering(CATALOG)
    const { discoverPiModels, invalidatePiModelCache } = await importFresh()
    await discoverPiModels()
    invalidatePiModelCache()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(MockPiRpcClient).toHaveBeenCalledTimes(1)
  })
})

describe('getPiModelCatalog', () => {
  it('returns the raw PiModel[] (not grouped)', async () => {
    mockRequest.mockResolvedValue({ success: true, data: { models: CATALOG } })
    const { getPiModelCatalog } = await importFresh()
    const models = await getPiModelCatalog()
    expect(models).toEqual(CATALOG)
  })

  it('shares its cache with discoverPiModels (one spawn serves both)', async () => {
    mockRequest.mockResolvedValue({ success: true, data: { models: CATALOG } })
    const { discoverPiModels, getPiModelCatalog } = await importFresh()
    await discoverPiModels()
    await getPiModelCatalog()
    expect(MockPiRpcClient).toHaveBeenCalledTimes(1)
  })

  it('dedups concurrent callers into a single spawn', async () => {
    let resolveRequest!: (v: unknown) => void
    mockRequest.mockReturnValue(
      new Promise((resolve) => {
        resolveRequest = resolve
      })
    )
    const { discoverPiModels, getPiModelCatalog } = await importFresh()
    const p1 = discoverPiModels()
    const p2 = getPiModelCatalog()
    resolveRequest({ success: true, data: { models: CATALOG } })
    await Promise.all([p1, p2])
    expect(MockPiRpcClient).toHaveBeenCalledTimes(1)
  })
})

describe('effortLevelsFromModel — thinkingLevelMap-driven xhigh/max derivation (M3)', () => {
  it('respects template-disabled base levels and opt-in higher tiers', async () => {
    const { effortLevelsFromModel } = await importFresh()
    expect(
      effortLevelsFromModel({
        reasoning: true,
        thinkingLevelMap: { high: null, xhigh: 'xhigh', max: null }
      })
    ).toEqual(['low', 'medium', 'xhigh'])
  })

  it('reasoning:false → [] regardless of thinkingLevelMap', async () => {
    const { effortLevelsFromModel } = await importFresh()
    expect(
      effortLevelsFromModel({ reasoning: false, thinkingLevelMap: { xhigh: 'xhigh', max: 'max' } })
    ).toEqual([])
  })

  it('reasoning:true + no thinkingLevelMap → base low/medium/high only', async () => {
    const { effortLevelsFromModel } = await importFresh()
    expect(effortLevelsFromModel({ reasoning: true })).toEqual(['low', 'medium', 'high'])
  })

  it('reasoning:true + a 5.4-shaped map ({xhigh, minimal}) → low/medium/high/xhigh, no max', async () => {
    const { effortLevelsFromModel } = await importFresh()
    expect(
      effortLevelsFromModel({
        reasoning: true,
        thinkingLevelMap: { xhigh: 'xhigh', minimal: 'low' }
      })
    ).toEqual(['low', 'medium', 'high', 'xhigh'])
  })

  it('reasoning:true + a luna-shaped map ({xhigh, max, minimal}) → all five, in low→…→max order', async () => {
    const { effortLevelsFromModel } = await importFresh()
    expect(
      effortLevelsFromModel({
        reasoning: true,
        thinkingLevelMap: { xhigh: 'xhigh', max: 'max', minimal: 'low' }
      })
    ).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
  })
})

describe('discoverPiModels — supportedEffortLevels reflects thinkingLevelMap per model (M3)', () => {
  it('a luna-shaped model (max) and a 5.4-shaped model (xhigh only) each get the correct tiers', async () => {
    const mixedCatalog = [
      {
        id: 'gpt-5.6-luna',
        name: 'GPT-5.6 Luna',
        api: 'openai-responses',
        provider: 'openai-codex',
        baseUrl: 'https://api.openai.com',
        reasoning: true,
        input: ['text', 'image'],
        contextWindow: 128_000,
        maxTokens: 16384,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        thinkingLevelMap: { xhigh: 'xhigh', max: 'max', minimal: 'low' }
      },
      {
        id: 'gpt-5.4',
        name: 'GPT-5.4',
        api: 'openai-responses',
        provider: 'openai-codex',
        baseUrl: 'https://api.openai.com',
        reasoning: true,
        input: ['text'],
        contextWindow: 128_000,
        maxTokens: 16384,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        thinkingLevelMap: { xhigh: 'xhigh', minimal: 'low' }
      }
    ]
    mockRequest.mockResolvedValue({ success: true, data: { models: mixedCatalog } })
    const { discoverPiModels } = await importFresh()
    const groups = await discoverPiModels()
    const codex = groups.find((g) => g.vendorId === 'openai-codex')!

    const luna = codex.models.find((m) => m.value === 'openai-codex/gpt-5.6-luna')!
    expect(luna.supportsEffort).toBe(true)
    expect(luna.supportedEffortLevels).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])

    const gpt54 = codex.models.find((m) => m.value === 'openai-codex/gpt-5.4')!
    expect(gpt54.supportsEffort).toBe(true)
    expect(gpt54.supportedEffortLevels).toEqual(['low', 'medium', 'high', 'xhigh'])
  })
})

describe('resolvePiSpawnModel — spawn-model resolution ladder', () => {
  // CATALOG's flat values: 'openai-codex/gpt-5.6-luna' (=== PI_DEFAULT_MODEL)
  // and 'anthropic/claude-sonnet-4-6'. importFresh() resets the module
  // registry, so the logger must be re-imported in the SAME generation as the
  // SUT to observe its warn calls.

  it('rung 1: requested model present in the catalog → returned unchanged (no warn)', async () => {
    mockRequest.mockResolvedValue({ success: true, data: { models: CATALOG } })
    const { resolvePiSpawnModel } = await importFresh()
    const { logger } = await import('../../services/logger')
    expect(await resolvePiSpawnModel('anthropic/claude-sonnet-4-6')).toBe(
      'anthropic/claude-sonnet-4-6'
    )
    expect(logger.warn).not.toHaveBeenCalled()
  })

  // Rung 2 used to SWAP a stale/cross-engine request onto PI_DEFAULT_MODEL (or
  // the first catalog entry). It now throws: a request is an explicit reference,
  // and substituting one silently is what let a session spawn on a model with
  // different capabilities than the picker showed (owner ruling 2026-08-21).
  // `importFresh()` resets the module registry, so the error CLASS the SUT
  // throws is a different object identity from a statically imported one —
  // assert on the stable `code`/message, never on `instanceof`.
  const expectUnavailable = async (p: Promise<unknown>, model: string): Promise<void> => {
    await expect(p).rejects.toMatchObject({ code: MODEL_UNAVAILABLE_CODE, requested: model })
    await expect(p).rejects.toThrow(new RegExp(model.replace(/[.\\/]/g, '\\$&')))
  }

  it('rung 2: a stale/cross-engine requested model THROWS instead of swapping', async () => {
    // The observed real-app bug: an opencode "openai/gpt-5.5" remembered on
    // the session slot must never reach set_model.
    mockRequest.mockResolvedValue({ success: true, data: { models: CATALOG } })
    const { resolvePiSpawnModel } = await importFresh()
    await expectUnavailable(resolvePiSpawnModel('openai/gpt-5.5'), 'openai/gpt-5.5')
  })

  it('rung 2: throws even when PI_DEFAULT_MODEL is absent (no first-catalog stand-in either)', async () => {
    const anthropicOnly = CATALOG.filter((m) => m.provider === 'anthropic')
    mockRequest.mockResolvedValue({ success: true, data: { models: anthropicOnly } })
    const { resolvePiSpawnModel } = await importFresh()
    await expectUnavailable(resolvePiSpawnModel('openai/gpt-5.5'), 'openai/gpt-5.5')
  })

  it('rung 3: requested absent → undefined without even spawning discovery', async () => {
    const { resolvePiSpawnModel } = await importFresh()
    expect(await resolvePiSpawnModel(undefined)).toBeUndefined()
    expect(MockPiRpcClient).not.toHaveBeenCalled()
  })

  it('rung 3: empty catalog (no auth / discovery failed) → undefined, NOT the requested value (deliberate opencode deviation)', async () => {
    mockRequest.mockResolvedValue({ success: true, data: { models: [] } })
    const { resolvePiSpawnModel } = await importFresh()
    // Even a plausible-looking pi value resolves to undefined so PiSession
    // skips set_model entirely (pi keeps its own restored/settings default),
    // instead of re-triggering the Model-not-found banner.
    expect(await resolvePiSpawnModel('openai-codex/gpt-5.6-luna')).toBeUndefined()
  })
})
