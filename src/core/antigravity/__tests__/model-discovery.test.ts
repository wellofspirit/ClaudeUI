/**
 * @vitest-environment node
 *
 * Antigravity's model catalog (S6 Part E): the flattening of agy's `session/new` answer (spec
 * §6.2, from the scrubbed capture 01 answer), the persisted cache every live session feeds, the
 * auxiliary probe that runs only when there is no fresh catalog (pi's cache semantics:
 * generation, dedupe, the signed-out negative cache, the failure backoff and one recovery probe),
 * and the ADR-059 spawn ladder, which never probes. The auxiliary host is a stand-in here; the
 * frames a real one sends are pinned in `agy-probe.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

const aux = vi.hoisted(() => ({ run: vi.fn() }))
const locate = vi.hoisted(() => ({
  installed: true,
  version: '1.5.22' as string | null
}))
vi.mock('../../services/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), isEnabled: () => false }
}))
vi.mock('../agy-aux', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../agy-aux')>()),
  agyAuxHost: { run: aux.run }
}))
vi.mock('../agy-locate', () => ({
  agyBinaryAvailable: () => locate.installed,
  locateAgy: () =>
    locate.installed ? { launch: { command: '/opt/agy', args: [] }, version: locate.version } : null
}))

import {
  agyCatalogFromState,
  agyEffortLevels,
  agyModelCachePath,
  agyModelGroups,
  agyModelsWithoutWaiting,
  discoverAgyModels,
  invalidateAgyModelCache,
  noteAgyCatalogFromSession,
  onAgyCatalogRecovered,
  peekAgyModels,
  peekAgyTier,
  recheckAgyModels,
  resetAgyModelDiscoveryForTests,
  resolveAgySpawnModel
} from '../model-discovery'
import {
  AGY_PROBE_BACKOFF_MAX_MS,
  agyBackoffMs,
  noteAgySignedIn,
  noteAgySignedOut,
  peekAgyAccount,
  resetAgyProbeForTests
} from '../agy-probe'
import { AgyAuxError, AGY_AUX_TIMEOUT_MS, type AgyAuxJobApi } from '../agy-aux'
import { agyModelId, agyModelValue } from '../agy-session-config'
import { AcpRpcError } from '../../acp/AcpConnection'
import type { AcpNewSessionResponse } from '../../acp/acp-protocol'
import { ANTIGRAVITY_DEFAULT_MODEL } from '../../../shared/engine-meta'
import { ModelUnavailableError } from '../../../shared/model-errors'
import { sessionNewAnswer } from './agy-session-new-fixture'

/** The flattening table of spec §6.2 (confirmed against agy's live options, cap 127). */
const TABLE: Record<string, string[]> = {
  'gemini-4-neon': ['low', 'medium', 'high', 'xhigh'],
  'gemini-4-carbon': ['low', 'medium', 'high'],
  'gemini-4-hydrogen': ['low', 'medium', 'high', 'xhigh'],
  'gemini-pro-orchestrator-neon': [],
  'gemini-pro-orchestrator': [],
  'gemini-pro-orchestrator-argon': [],
  'claude-opus-5-5': ['low', 'medium', 'high'],
  'claude-sonnet-5-5': ['low', 'medium', 'high']
}

/** What the auxiliary job API answers; every spec sets `newSession`. */
let newSession: () => Promise<AcpNewSessionResponse>
const jobCalls: string[] = []

function fakeApi(): AgyAuxJobApi {
  return Object.freeze({
    init: { protocolVersion: 1 },
    listSessions: async () => {
      jobCalls.push('listSessions')
      return { sessions: [] }
    },
    loadSession: async () => {
      jobCalls.push('loadSession')
      return {}
    },
    newSession: async () => {
      jobCalls.push('newSession')
      return newSession()
    },
    onSessionUpdate: () => () => {}
  }) as AgyAuxJobApi
}

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((r) => (resolve = r))
  return { promise, resolve }
}

const modelValues = (groups: { models: { value: string }[] }[]): string[] =>
  groups.flatMap((g) => g.models.map((m) => m.value))

beforeEach(() => {
  rmSync(path.join(homedir(), '.claude', 'ui', 'agy-models.json'), { force: true })
  resetAgyModelDiscoveryForTests()
  resetAgyProbeForTests()
  locate.installed = true
  locate.version = '1.5.22'
  jobCalls.length = 0
  newSession = async () => sessionNewAnswer()
  aux.run.mockReset()
  aux.run.mockImplementation(async (job: (api: AgyAuxJobApi) => Promise<unknown>) => job(fakeApi()))
})

afterEach(() => {
  vi.useRealTimers()
  resetAgyModelDiscoveryForTests()
})

describe('flattening (spec §6.2)', () => {
  it('the capture 01 answer yields the table: each model’s levels from the legacy ids', () => {
    const catalog = agyCatalogFromState(sessionNewAnswer())!
    expect(Object.fromEntries(catalog.models.map((m) => [m.id, m.levels]))).toEqual(TABLE)
    // configOptions.model is authoritative for the base models, in its order.
    expect(catalog.models.map((m) => m.id)).toEqual(Object.keys(TABLE))
    expect(catalog.models[0]).toMatchObject({ id: 'gemini-4-neon', name: 'Gemini 4 Neon' })
    expect(catalog.tier).toEqual({
      name: 'Google AI Pro',
      id: 'g1-pro-tier',
      upgradeUri: 'https://example.test/upgrade'
    })
  })

  it('membership is exact: a model id that prefixes another never borrows its suffix', () => {
    // capture 01: `gemini-pro-orchestrator` prefixes `-neon` and `-argon`, which are models, not levels.
    expect(agyEffortLevelsOf(sessionNewAnswer(), 'gemini-pro-orchestrator')).toEqual([])
    const answer = sessionNewAnswer()
    // `gemini-pro` prefixes the orchestrators: `gemini-pro-orchestrator-high` is not `gemini-pro-high`.
    const model = answer.configOptions!.find((o) => o.id === 'model')! as { options: object[] }
    model.options.push({ value: 'gemini-pro', name: 'Gemini Pro' })
    answer.models!.availableModels.push({ modelId: 'gemini-pro-orchestrator-high', name: 'x' })
    // Not named at all, so unknown; never `high` borrowed from the longer id.
    expect(agyEffortLevelsOf(answer, 'gemini-pro')).toBeNull()
    answer.models!.availableModels.push({ modelId: 'gemini-pro', name: 'Gemini Pro' })
    expect(agyEffortLevelsOf(answer, 'gemini-pro')).toEqual([])
  })

  it('a default model with three levels does not hide another model’s xhigh', () => {
    const answer = sessionNewAnswer()
    const thought = answer.configOptions!.find((o) => o.id === 'thought_level')! as {
      options: { value: string }[]
    }
    thought.options = thought.options.filter((o) => o.value !== 'xhigh')
    expect(agyEffortLevelsOf(answer, 'gemini-4-neon')).toEqual(['low', 'medium', 'high', 'xhigh'])
    expect(agyEffortLevelsOf(answer, 'gemini-4-carbon')).toEqual(['low', 'medium', 'high'])
  })

  it('a model the legacy list does not name at all: levels unknown, never "none"', () => {
    const answer = sessionNewAnswer()
    const model = answer.configOptions!.find((o) => o.id === 'model')! as { options: object[] }
    model.options.push({ value: 'gemini-5-new', name: 'Gemini 5 New' })
    expect(agyEffortLevelsOf(answer, 'gemini-5-new')).toBeNull()
    // A bare entry is a name: that model takes no level.
    answer.models!.availableModels.push({ modelId: 'gemini-5-new', name: 'Gemini 5 New' })
    expect(agyEffortLevelsOf(answer, 'gemini-5-new')).toEqual([])
  })

  it('no legacy list: every model takes every thought_level value', () => {
    const answer = sessionNewAnswer()
    delete answer.models
    const catalog = agyCatalogFromState(answer)!
    for (const model of catalog.models)
      expect(model.levels).toEqual(['low', 'medium', 'high', 'xhigh'])
  })

  it('neither a legacy list nor a thought_level option: levels unknown, the engine-wide set shown', () => {
    const answer = sessionNewAnswer()
    delete answer.models
    answer.configOptions = answer.configOptions!.filter((o) => o.id !== 'thought_level')
    const catalog = agyCatalogFromState(answer)!
    expect(catalog.models.every((m) => m.levels === null)).toBe(true)
    expect(agyModelGroups(catalog)[0].models[0].supportedEffortLevels).toEqual([
      'low',
      'medium',
      'high',
      'xhigh'
    ])
  })

  it('no model option: no catalog', () => {
    const answer = sessionNewAnswer()
    answer.configOptions = answer.configOptions!.filter((o) => o.id !== 'model')
    expect(agyCatalogFromState(answer)).toBeNull()
    expect(agyCatalogFromState({})).toBeNull()
    expect(agyCatalogFromState(null)).toBeNull()
  })

  it('groups per vendor in first-seen order, with explicit effort flags and round-tripping values', () => {
    const groups = agyModelGroups(agyCatalogFromState(sessionNewAnswer())!)
    expect(groups.map((g) => [g.engineId, g.vendorId, g.vendorName, g.models.length])).toEqual([
      ['antigravity', 'google', 'Google', 6],
      ['antigravity', 'anthropic', 'Anthropic', 2]
    ])
    expect(groups[0].models[0]).toEqual({
      value: 'google/gemini-4-neon',
      displayName: 'Gemini 4 Neon',
      description: 'Gemini 4 Neon',
      engineId: 'antigravity',
      vendorId: 'google',
      supportsEffort: true,
      supportedEffortLevels: ['low', 'medium', 'high', 'xhigh'],
      supportsAutoMode: true,
      supportsAdaptiveThinking: false,
      vision: true,
      toolCalling: true
    })
    const orchestrator = groups[0].models.find((m) => m.value === 'google/gemini-pro-orchestrator')!
    expect(orchestrator.supportsEffort).toBe(false)
    expect(orchestrator).not.toHaveProperty('supportedEffortLevels')
    expect(groups[1].models[0].value).toBe('anthropic/claude-opus-5-5')
    for (const value of modelValues(groups)) {
      expect(agyModelValue(agyModelId(value))).toBe(value)
    }
  })

  it('records autoAvailable from modes.availableModes and reflects it in supportsAutoMode', () => {
    const withAuto = agyCatalogFromState(sessionNewAnswer())!
    expect(withAuto.autoAvailable).toBe(true)
    expect(agyModelGroups(withAuto)[0].models[0].supportsAutoMode).toBe(true)

    const noAutoAnswer = sessionNewAnswer()
    noAutoAnswer.modes!.availableModes = noAutoAnswer.modes!.availableModes.filter(
      (m) => m.id !== 'auto'
    )
    const withoutAuto = agyCatalogFromState(noAutoAnswer)!
    expect(withoutAuto.autoAvailable).toBe(false)
    expect(agyModelGroups(withoutAuto)[0].models[0].supportsAutoMode).toBe(false)

    const noModesAnswer = sessionNewAnswer()
    delete noModesAnswer.modes
    const unknownAuto = agyCatalogFromState(noModesAnswer)!
    expect(unknownAuto.autoAvailable).toBeUndefined()
    expect(agyModelGroups(unknownAuto)[0].models[0]).not.toHaveProperty('supportsAutoMode')
  })
})

function agyEffortLevelsOf(answer: AcpNewSessionResponse, id: string): string[] | null {
  return agyCatalogFromState(answer)!.models.find((m) => m.id === id)!.levels
}

describe('the persisted catalog a live session feeds', () => {
  it('lands in ClaudeUI’s own data folder, never agy’s', () => {
    expect(agyModelCachePath()).toBe(path.join(homedir(), '.claude', 'ui', 'agy-models.json'))
  })

  it('a live answer fills the catalog: reads answer at once, nothing is spawned', async () => {
    expect(peekAgyModels()).toBeNull()
    noteAgyCatalogFromSession(sessionNewAnswer(), '1.5.22')
    expect(modelValues(peekAgyModels()!)).toHaveLength(8)
    expect(agyEffortLevels('gemini-4-carbon')).toEqual(['low', 'medium', 'high'])
    expect(agyEffortLevels('gemini-pro-orchestrator')).toEqual([])
    expect(agyEffortLevels('no-such-model')).toBeNull()
    expect(peekAgyTier()).toMatchObject({ name: 'Google AI Pro' })
    expect(modelValues(await discoverAgyModels())).toHaveLength(8)
    expect(aux.run).not.toHaveBeenCalled()
  })

  it('survives a restart: the file is read back, and a same-version agy needs no probe', async () => {
    noteAgyCatalogFromSession(sessionNewAnswer(), '1.5.22')
    const saved = JSON.parse(readFileSync(agyModelCachePath(), 'utf8'))
    expect(saved).toMatchObject({ schema: 1, agyVersion: '1.5.22', autoAvailable: true })
    expect(saved.models).toHaveLength(8)
    resetAgyModelDiscoveryForTests()
    expect(modelValues(await discoverAgyModels())).toHaveLength(8)
    expect(peekAgyModels()![0].models[0].supportsAutoMode).toBe(true)
    expect(aux.run).not.toHaveBeenCalled()
  })

  it('a catalog another agy version answered is asked again (a harness change across restarts)', async () => {
    noteAgyCatalogFromSession(sessionNewAnswer(), '1.5.21')
    resetAgyModelDiscoveryForTests()
    await discoverAgyModels()
    expect(aux.run).toHaveBeenCalledTimes(1)
    expect(JSON.parse(readFileSync(agyModelCachePath(), 'utf8')).agyVersion).toBe('1.5.22')
  })

  it('an unreadable or foreign file is no catalog', async () => {
    mkdirSync(path.dirname(agyModelCachePath()), { recursive: true })
    for (const body of ['{not json', JSON.stringify({ schema: 2, models: [] })]) {
      writeFileSync(agyModelCachePath(), body)
      resetAgyModelDiscoveryForTests()
      expect(peekAgyModels()).toBeNull()
    }
  })

  it('a session answer is agy saying it is signed in; the version defaults to the agy that runs', () => {
    noteAgySignedOut('Authentication required')
    noteAgyCatalogFromSession(sessionNewAnswer())
    expect(peekAgyAccount()).toEqual({ kind: 'ok' })
    expect(JSON.parse(readFileSync(agyModelCachePath(), 'utf8')).agyVersion).toBe('1.5.22')
  })

  it('an answer that names no models changes nothing', () => {
    noteAgyCatalogFromSession(sessionNewAnswer(), '1.5.22')
    noteAgyCatalogFromSession({ configOptions: [] }, '1.5.22')
    noteAgyCatalogFromSession(undefined, '1.5.22')
    expect(modelValues(peekAgyModels()!)).toHaveLength(8)
  })

  it('the same catalog again is not rewritten and tells no one; a different one tells clients', () => {
    const told = vi.fn()
    onAgyCatalogRecovered(told)
    noteAgyCatalogFromSession(sessionNewAnswer(), '1.5.22')
    const first = readFileSync(agyModelCachePath(), 'utf8')
    noteAgyCatalogFromSession(sessionNewAnswer(), '1.5.22')
    expect(readFileSync(agyModelCachePath(), 'utf8')).toBe(first)
    expect(told).not.toHaveBeenCalled()

    const fewer = sessionNewAnswer()
    const model = fewer.configOptions!.find((o) => o.id === 'model')! as { options: object[] }
    model.options.pop()
    noteAgyCatalogFromSession(fewer, '1.5.22')
    expect(told).toHaveBeenCalledTimes(1)
    expect(modelValues(peekAgyModels()!)).toHaveLength(7)
  })
})

describe('the auxiliary probe (no catalog, stale, or re-checked)', () => {
  it('no catalog: one session/new on the auxiliary process, shared by concurrent readers', async () => {
    const answer = deferred<AcpNewSessionResponse>()
    newSession = () => answer.promise
    const a = discoverAgyModels()
    const b = discoverAgyModels()
    await vi.waitFor(() => expect(jobCalls).toEqual(['newSession']))
    answer.resolve(sessionNewAnswer())
    const [ga, gb] = await Promise.all([a, b])
    expect(modelValues(ga)).toHaveLength(8)
    expect(gb).toEqual(ga)
    expect(aux.run).toHaveBeenCalledTimes(1)
    expect(aux.run.mock.calls[0][1]).toEqual({
      label: 'model catalog',
      timeoutMs: AGY_AUX_TIMEOUT_MS.probe
    })
    // It answered a session call: agy is signed in (Part D), and the catalog is persisted.
    expect(peekAgyAccount()).toEqual({ kind: 'ok' })
    expect(existsSync(agyModelCachePath())).toBe(true)
  })

  it('no agy: [] and nothing spawned', async () => {
    locate.installed = false
    expect(await discoverAgyModels()).toEqual([])
    expect(agyModelsWithoutWaiting()).toEqual([])
    expect(aux.run).not.toHaveBeenCalled()
  })

  it('signed out: one spawn, then none however many reads, until a re-check (MAJOR 1)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] })
    aux.run.mockRejectedValue(new AcpRpcError(-32000, 'Authentication required'))
    expect(await discoverAgyModels()).toEqual([])
    expect(peekAgyAccount()).toEqual({ kind: 'signed-out', message: 'Authentication required' })
    // An hour of picker reads, one a minute: no spawn (the old 60 s TTL spawned each of them).
    for (let minute = 0; minute < 60; minute++) {
      await vi.advanceTimersByTimeAsync(60_000)
      expect(await discoverAgyModels()).toEqual([])
    }
    // A harness change restarts the back-off but believes the sign-out still.
    invalidateAgyModelCache()
    expect(await discoverAgyModels()).toEqual([])
    expect(aux.run).toHaveBeenCalledTimes(1)
    // An explicit re-check asks again.
    aux.run.mockImplementation(async (job: (api: AgyAuxJobApi) => Promise<unknown>) =>
      job(fakeApi())
    )
    recheckAgyModels()
    expect(modelValues(await discoverAgyModels())).toHaveLength(8)
    expect(aux.run).toHaveBeenCalledTimes(2)
  })

  it('signed out, then a live session reports a sign-in: the next read may probe', async () => {
    noteAgySignedOut('Authentication required')
    expect(await discoverAgyModels()).toEqual([])
    expect(aux.run).not.toHaveBeenCalled()
    noteAgySignedIn()
    expect(modelValues(await discoverAgyModels())).toHaveLength(8)
    expect(aux.run).toHaveBeenCalledTimes(1)
  })

  it('signed out with a stale catalog: the stale catalog answers (advisory), nothing spawns', async () => {
    noteAgyCatalogFromSession(sessionNewAnswer(), '1.5.21')
    noteAgySignedOut('Authentication required')
    expect(modelValues(await discoverAgyModels())).toHaveLength(8)
    expect(aux.run).not.toHaveBeenCalled()
  })

  it('failing: spawns follow the exponential back-off (5 s doubling to 30 min), one per read at most', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] })
    aux.run.mockRejectedValue(new AgyAuxError('timeout', 'timed out'))
    const start = Date.now()
    // A read every 5 s for 3 hours.
    let reads = 0
    while (Date.now() - start < 3 * 3_600_000) {
      const before = aux.run.mock.calls.length
      expect(await discoverAgyModels()).toEqual([])
      expect(aux.run.mock.calls.length - before).toBeLessThanOrEqual(1)
      reads++
      await vi.advanceTimersByTimeAsync(5_000)
    }
    // Failures at t≈0, 5, 15, 35, 75 s … the gaps double to the 30 min cap: about a dozen
    // spawns in 3 h of reads, against 2160 reads.
    expect(reads).toBe(2160)
    expect(aux.run.mock.calls.length).toBeGreaterThanOrEqual(10)
    expect(aux.run.mock.calls.length).toBeLessThanOrEqual(16)
    expect(agyBackoffMs(100)).toBe(AGY_PROBE_BACKOFF_MAX_MS)
    expect([1, 2, 3, 4].map(agyBackoffMs)).toEqual([5_000, 10_000, 20_000, 40_000])
  })

  it('failing: no background re-probe, ever (the read is the only trigger)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] })
    aux.run.mockRejectedValue(new AgyAuxError('failed', 'agy went away'))
    expect(await discoverAgyModels()).toEqual([])
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(aux.run).toHaveBeenCalledTimes(1)
  })

  it('a stale catalog that keeps failing to refresh backs off too, and keeps answering', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] })
    noteAgyCatalogFromSession(sessionNewAnswer(), '1.5.21')
    aux.run.mockRejectedValue(new AgyAuxError('failed', 'agy went away'))
    for (let i = 0; i < 12; i++) {
      expect(modelValues(await discoverAgyModels())).toHaveLength(8)
      await vi.advanceTimersByTimeAsync(5_000)
    }
    // t = 0, 5, 15, 35 s: four spawns in the minute, not twelve.
    expect(aux.run).toHaveBeenCalledTimes(4)
  })

  it('a harness change restarts the back-off; an answer resets it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] })
    aux.run.mockRejectedValue(new AgyAuxError('failed', 'agy went away'))
    for (let i = 0; i < 4; i++) {
      await discoverAgyModels()
      await vi.advanceTimersByTimeAsync(agyBackoffMs(i + 1))
    }
    expect(aux.run).toHaveBeenCalledTimes(4)
    // The fourth back-off has run out: one more spawn, then the fifth (80 s) holds.
    await discoverAgyModels()
    expect(aux.run).toHaveBeenCalledTimes(5)
    await discoverAgyModels()
    expect(aux.run).toHaveBeenCalledTimes(5)
    invalidateAgyModelCache()
    await discoverAgyModels()
    expect(aux.run).toHaveBeenCalledTimes(6)
  })

  it('an answer with no model option counts as failed (back-off)', async () => {
    newSession = async () => ({ sessionId: 'x', configOptions: [] })
    expect(await discoverAgyModels()).toEqual([])
    expect(await discoverAgyModels()).toEqual([])
    expect(aux.run).toHaveBeenCalledTimes(1)
  })

  it('a client answered [] is told when the catalog fills (a live session, or a later read)', async () => {
    const told = vi.fn()
    onAgyCatalogRecovered(told)
    aux.run.mockRejectedValueOnce(new AgyAuxError('timeout', 'timed out'))
    expect(await discoverAgyModels()).toEqual([])
    expect(told).not.toHaveBeenCalled()
    noteAgyCatalogFromSession(sessionNewAnswer(), '1.5.22')
    expect(told).toHaveBeenCalledTimes(1)
  })

  it('a re-check probes again; if that fails, the stale catalog still answers', async () => {
    noteAgyCatalogFromSession(sessionNewAnswer(), '1.5.22')
    invalidateAgyModelCache()
    aux.run.mockRejectedValueOnce(new AgyAuxError('failed', 'agy went away'))
    expect(modelValues(await discoverAgyModels())).toHaveLength(8)
    expect(aux.run).toHaveBeenCalledTimes(1)
    // A live session's answer makes it fresh again: no more probes.
    noteAgyCatalogFromSession(sessionNewAnswer(), '1.5.22')
    await discoverAgyModels()
    expect(aux.run).toHaveBeenCalledTimes(1)
  })

  it('a probe an invalidation overtook writes nothing, and its read does not spawn again', async () => {
    const first = deferred<AcpNewSessionResponse>()
    newSession = () => first.promise
    const reading = discoverAgyModels()
    await vi.waitFor(() => expect(jobCalls).toEqual(['newSession']))
    invalidateAgyModelCache()
    const stale = sessionNewAnswer()
    const model = stale.configOptions!.find((o) => o.id === 'model')! as { options: object[] }
    model.options.splice(1)
    first.resolve(stale)
    expect(await reading).toEqual([])
    expect(peekAgyModels()).toBeNull()
    expect(aux.run).toHaveBeenCalledTimes(1)
  })
})

describe('agyModelsWithoutWaiting (the all-engines read, MINOR 6)', () => {
  it('a fresh catalog: answered, nothing spawned', () => {
    noteAgyCatalogFromSession(sessionNewAnswer(), '1.5.22')
    expect(modelValues(agyModelsWithoutWaiting())).toHaveLength(8)
    expect(aux.run).not.toHaveBeenCalled()
  })

  it('no catalog: [] at once; the read in the background tells clients when it lands', async () => {
    const told = vi.fn()
    onAgyCatalogRecovered(told)
    const answer = deferred<AcpNewSessionResponse>()
    newSession = () => answer.promise
    expect(agyModelsWithoutWaiting()).toEqual([])
    await vi.waitFor(() => expect(jobCalls).toEqual(['newSession']))
    expect(told).not.toHaveBeenCalled()
    answer.resolve(sessionNewAnswer())
    await vi.waitFor(() => expect(told).toHaveBeenCalledTimes(1))
    expect(modelValues(agyModelsWithoutWaiting())).toHaveLength(8)
    expect(aux.run).toHaveBeenCalledTimes(1)
  })

  it('a stale catalog: answered at once, refreshed in the background', async () => {
    noteAgyCatalogFromSession(sessionNewAnswer(), '1.5.21')
    expect(modelValues(agyModelsWithoutWaiting())).toHaveLength(8)
    await vi.waitFor(() => expect(aux.run).toHaveBeenCalledTimes(1))
  })
})

describe('resolveAgySpawnModel (ADR-059), which never probes', () => {
  it('nothing requested: agy’s own default', async () => {
    await expect(resolveAgySpawnModel(undefined)).resolves.toBeUndefined()
    await expect(resolveAgySpawnModel('')).resolves.toBeUndefined()
  })

  it('a model the catalog lists: its canonical value', async () => {
    noteAgyCatalogFromSession(sessionNewAnswer(), '1.5.22')
    await expect(resolveAgySpawnModel('google/gemini-4-hydrogen')).resolves.toBe(
      'google/gemini-4-hydrogen'
    )
    await expect(resolveAgySpawnModel(ANTIGRAVITY_DEFAULT_MODEL)).resolves.toBe(
      ANTIGRAVITY_DEFAULT_MODEL
    )
  })

  it('values are compared by agy’s model id: a bare id is the same model (MINOR 5)', async () => {
    noteAgyCatalogFromSession(sessionNewAnswer(), '1.5.22')
    await expect(resolveAgySpawnModel('gemini-4-carbon')).resolves.toBe('google/gemini-4-carbon')
    await expect(resolveAgySpawnModel('claude-opus-5-5')).resolves.toBe('anthropic/claude-opus-5-5')
  })

  it('an explicit model a fresh catalog lacks is refused, never swapped', async () => {
    noteAgyCatalogFromSession(sessionNewAnswer(), '1.5.22')
    await expect(resolveAgySpawnModel('google/gemini-3-retired')).rejects.toBeInstanceOf(
      ModelUnavailableError
    )
    await expect(resolveAgySpawnModel('openai/gpt-5.5')).rejects.toThrow(/antigravity/)
  })

  it('a stale catalog is advisory: a model it lacks passes to agy (MINOR 5)', async () => {
    noteAgyCatalogFromSession(sessionNewAnswer(), '1.5.21')
    await expect(resolveAgySpawnModel('google/gemini-5-new')).resolves.toBe('google/gemini-5-new')
    noteAgyCatalogFromSession(sessionNewAnswer(), '1.5.22')
    invalidateAgyModelCache()
    await expect(resolveAgySpawnModel('google/gemini-5-new')).resolves.toBe('google/gemini-5-new')
    expect(aux.run).not.toHaveBeenCalled()
  })

  it('the built-in default the account lacks falls back to agy’s own, silently', async () => {
    const answer = sessionNewAnswer()
    const model = answer.configOptions!.find((o) => o.id === 'model')! as {
      options: { value: string }[]
    }
    model.options = model.options.filter((o) => o.value !== 'gemini-4-neon')
    noteAgyCatalogFromSession(answer, '1.5.22')
    await expect(resolveAgySpawnModel(ANTIGRAVITY_DEFAULT_MODEL)).resolves.toBeUndefined()
    await expect(resolveAgySpawnModel('gemini-4-neon')).resolves.toBeUndefined()
  })

  it('no catalog yet: agy judges the request (its own answer fills the catalog)', async () => {
    await expect(resolveAgySpawnModel('google/gemini-4-hydrogen')).resolves.toBe(
      'google/gemini-4-hydrogen'
    )
    await expect(resolveAgySpawnModel(ANTIGRAVITY_DEFAULT_MODEL)).resolves.toBeUndefined()
    expect(aux.run).not.toHaveBeenCalled()
  })
})
