/**
 * Antigravity's model catalog (S6 Part E; ADR-092 "One catalog request per engine" for the
 * dispatch point, ADR-059 for the spawn ladder). agy has no models call: every `session/new` (and
 * `session/resume`) answer carries the account's catalog (cap 01, cap 149), so the catalog is a
 * PERSISTED cache that every agy answer refreshes (`noteAgyCatalogFromSession`: a live session's
 * `session/new`/`session/resume`, a cold load's `session/load`), at
 * `~/.claude/ui/agy-models.json` (ClaudeUI's own data folder, beside its other caches; never
 * agy's).
 *
 * An auxiliary `session/new` probe (`agy-aux.ts`) runs only when no catalog exists, after an
 * explicit re-check (`invalidateAgyModelCache`) or after the agy that runs changed (a harness
 * change, or a cached catalog from another agy version). Each probe costs a process that starts
 * all the user's MCP servers (P-X3) and leaves one hidden empty conversation in agy's data (P-M2,
 * an accepted residual: it is agy's to delete). A picker read, a peek and the spawn ladder never
 * probe on a warm catalog.
 *
 * Flattening (spec §6.2, checked against agy's live per-model options for all 8 models, cap 127):
 * `configOptions.model` lists the base models and is authoritative; the legacy
 * `models.availableModels` (model×effort flattened ids) only says which thinking levels each model
 * takes. Model `M` takes level `L` iff the legacy list holds exactly `M-L` (no suffix parsing:
 * `gemini-pro-orchestrator` is a prefix of `gemini-pro-orchestrator-neon`). The candidate levels
 * are the `thought_level` option's values in its order, then any other level ClaudeUI knows: the
 * answer's `thought_level` lists the DEFAULT model's levels only (configOptions are per model,
 * P-M4), so a 3-level default must not hide another model's `xhigh`. No legacy list: every model
 * takes every `thought_level` value. No model option: no catalog (a failed probe).
 *
 * Spawn discipline (S6 fix round, review MAJOR 1; P-X3: every auxiliary spawn starts all the
 * user's MCP servers, and UI reads come often):
 *  - one read spawns at most once: it joins the probe in flight or starts one, and never retries;
 *  - nothing probes while agy is believed signed out (`peekAgyAccount`, `agy-probe.ts`): a live
 *    session reporting a sign-in, the resolved transition or an explicit re-check
 *    (`recheckAgyModels`) lets the next read ask;
 *  - a failure backs off exponentially (`agyBackoffMs`: 5 s doubling to 30 min), reset by an
 *    answer or an invalidation (a harness change, a sign-in); there is no background re-probe;
 *  - the all-engines models read never waits on a probe (`agyModelsWithoutWaiting`).
 * A generation bumped by every invalidation keeps a probe it overtook from writing.
 * `onAgyCatalogRecovered` tells clients to read again when the catalog fills after a client was
 * answered `[]`, or changes under clients holding another one.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { EngineModelGroup, ModelInfo } from '../../shared/types'
import {
  ANTIGRAVITY_EFFORT_LEVELS,
  EFFORT_LEVELS,
  type EffortLevel
} from '../../shared/model-capabilities'
import { ANTIGRAVITY_DEFAULT_MODEL } from '../../shared/engine-meta'
import { ModelUnavailableError } from '../../shared/model-errors'
import type {
  AcpSessionConfigOption,
  AcpSessionConfigSelect,
  AcpSessionConfigSelectOption,
  AcpSessionStateResponse
} from '../acp/acp-protocol'
import { logger } from '../services/logger'
import { writeJsonAtomic } from '../services/write-json-atomic'
import { AGY_AUX_TIMEOUT_MS, agyAuxHost } from './agy-aux'
import { agyBinaryAvailable, locateAgy } from './agy-locate'
import {
  agyBackoffMs,
  agyProbeResultOf,
  invalidateAgyProbe,
  noteAgySignedIn,
  noteAgySignedOut,
  peekAgyAccount
} from './agy-probe'
import {
  AGY_EFFORT_OPTION,
  AGY_MODEL_OPTION,
  agyModelId,
  agyModelValue,
  agyVendorFor
} from './agy-session-config'

const LOG = 'AgyModels'

/** The persisted file's schema; a file with another one reads as no catalog. */
const SNAPSHOT_SCHEMA = 1

const VENDOR_NAMES: Record<string, string> = { google: 'Google', anthropic: 'Anthropic' }

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** The account's plan, from `_meta.antigravity.tier` (cap 01: "Google AI Pro"). */
export interface AgyTier {
  name: string
  id?: string
  upgradeUri?: string
}

/** One base model; `levels` null: its thinking levels are not known. */
export interface AgyCatalogModel {
  id: string
  name: string
  description?: string
  levels: EffortLevel[] | null
}

/** What one `session/new`/`session/resume` answer says about the account. */
export interface AgyCatalog {
  models: AgyCatalogModel[]
  tier: AgyTier | null
  /** Whether `modes.availableModes` included `auto` (omitted when `modes` was absent). */
  autoAvailable?: boolean
}

interface AgyCatalogSnapshot extends AgyCatalog {
  schema: typeof SNAPSHOT_SCHEMA
  /** The agy version that answered (null: unknown, an environment override). */
  agyVersion: string | null
  capturedAt: number
}

/** The persisted catalog. Resolved at call time, so a redirected home (tests) is honoured. */
export function agyModelCachePath(): string {
  return path.join(os.homedir(), '.claude', 'ui', 'agy-models.json')
}

// ---------------------------------------------------------------------------
// Flattening (pure)
// ---------------------------------------------------------------------------

const KNOWN_LEVELS: ReadonlySet<string> = new Set(EFFORT_LEVELS)

function isEffortLevel(value: unknown): value is EffortLevel {
  return typeof value === 'string' && KNOWN_LEVELS.has(value)
}

function findSelect(
  options: readonly AcpSessionConfigOption[] | null | undefined,
  id: string
): AcpSessionConfigSelect | null {
  if (!Array.isArray(options)) return null
  const found =
    options.find((o) => o?.id === id && o.type === 'select') ??
    options.find((o) => o?.category === id && o.type === 'select')
  return found && found.type === 'select' ? found : null
}

/** A select's values, flat or grouped. */
function selectValues(option: AcpSessionConfigSelect): AcpSessionConfigSelectOption[] {
  const out: AcpSessionConfigSelectOption[] = []
  for (const entry of Array.isArray(option.options) ? option.options : []) {
    if (entry && Array.isArray((entry as { options?: unknown }).options)) {
      for (const inner of (entry as { options: AcpSessionConfigSelectOption[] }).options) {
        if (inner && typeof inner.value === 'string' && inner.value !== '') out.push(inner)
      }
    } else if (
      entry &&
      typeof (entry as AcpSessionConfigSelectOption).value === 'string' &&
      (entry as AcpSessionConfigSelectOption).value !== ''
    ) {
      out.push(entry as AcpSessionConfigSelectOption)
    }
  }
  return out
}

function tierOf(meta: unknown): AgyTier | null {
  const tier = (meta as { antigravity?: { tier?: unknown } } | null | undefined)?.antigravity?.tier
  if (!tier || typeof tier !== 'object') return null
  const { name, id, upgradeUri } = tier as Record<string, unknown>
  if (typeof name !== 'string' || name.trim() === '') return null
  return {
    name,
    ...(typeof id === 'string' && id ? { id } : {}),
    ...(typeof upgradeUri === 'string' && upgradeUri ? { upgradeUri } : {})
  }
}

/**
 * The catalog one `session/new` (or `session/resume`) answer states, or null when it names no
 * models (no `model` option).
 */
export function agyCatalogFromState(
  state: AcpSessionStateResponse | null | undefined
): AgyCatalog | null {
  const modelOption = findSelect(state?.configOptions, AGY_MODEL_OPTION)
  if (!modelOption) return null
  const bases: AcpSessionConfigSelectOption[] = []
  for (const option of selectValues(modelOption)) {
    if (!bases.some((base) => base.value === option.value)) bases.push(option)
  }
  if (bases.length === 0) return null

  const thoughtOption = findSelect(state?.configOptions, AGY_EFFORT_OPTION)
  const thought = thoughtOption ? selectValues(thoughtOption).map((o) => o.value) : null
  const available = state?.models?.availableModels
  const legacy = Array.isArray(available)
    ? new Set(available.map((m) => m?.modelId).filter((id): id is string => typeof id === 'string'))
    : null
  if (!legacy) logger.debug(LOG, 'no legacy model list: every model takes every thinking level')
  const candidates: EffortLevel[] = []
  for (const level of [...(thought ?? []), ...EFFORT_LEVELS]) {
    if (isEffortLevel(level) && !candidates.includes(level)) candidates.push(level)
  }

  const models = bases.map((base): AgyCatalogModel => {
    // A model the legacy list does not name at all (neither bare nor with a level) is not known
    // there: its levels are unknown, never "none" (the legacy field is unstable).
    const named =
      legacy &&
      (legacy.has(base.value) || candidates.some((level) => legacy.has(`${base.value}-${level}`)))
    const levels = legacy
      ? named
        ? candidates.filter((level) => legacy.has(`${base.value}-${level}`))
        : null
      : thought
        ? thought.filter(isEffortLevel)
        : null
    return {
      id: base.value,
      name: typeof base.name === 'string' && base.name !== '' ? base.name : base.value,
      ...(typeof base.description === 'string' && base.description
        ? { description: base.description }
        : {}),
      levels
    }
  })
  const availableModes = state?.modes?.availableModes
  const autoAvailable = Array.isArray(availableModes)
    ? availableModes.some((mode) => mode?.id === 'auto')
    : undefined
  return {
    models,
    tier: tierOf(state?._meta),
    ...(autoAvailable !== undefined ? { autoAvailable } : {})
  }
}

/** The picker rows of a catalog: one group per vendor, in first-seen order. */
export function agyModelGroups(catalog: AgyCatalog): EngineModelGroup[] {
  const byVendor = new Map<string, ModelInfo[]>()
  for (const model of catalog.models) {
    const vendorId = agyVendorFor(model.id)
    const levels = model.levels ?? [...ANTIGRAVITY_EFFORT_LEVELS]
    const rows = byVendor.get(vendorId) ?? []
    rows.push({
      value: agyModelValue(model.id),
      displayName: model.name,
      description: model.description ?? model.name,
      engineId: 'antigravity',
      vendorId,
      // Explicit flags, so no Claude id heuristic paints a control agy does not take.
      supportsEffort: levels.length > 0,
      ...(levels.length > 0 ? { supportedEffortLevels: [...levels] } : {}),
      ...(catalog.autoAvailable !== undefined ? { supportsAutoMode: catalog.autoAvailable } : {}),
      supportsAdaptiveThinking: false,
      // agy takes image prompts (`promptCapabilities.image`), and every model it offers calls tools.
      vision: true,
      toolCalling: true
    })
    byVendor.set(vendorId, rows)
  }
  return [...byVendor.entries()].map(([vendorId, models]) => ({
    engineId: 'antigravity' as const,
    vendorId,
    vendorName: VENDOR_NAMES[vendorId] ?? vendorId,
    models
  }))
}

// ---------------------------------------------------------------------------
// The persisted snapshot
// ---------------------------------------------------------------------------

/** undefined: not read yet this process; null: none. */
let snapshot: AgyCatalogSnapshot | null | undefined
let groups: EngineModelGroup[] | null = null
/** Set by an invalidation: the next read probes (the snapshot still answers peeks). */
let staleFlag = false
let generation = 0
let pending: { promise: Promise<ProbeOutcome>; generation: number } | null = null
/** Consecutive failed probes, and when the last one failed: the back-off (`agyBackoffMs`). */
let failures = 0
let failedAtMs = 0
/**
 * Some caller was answered `[]` that is not "no agy" (a failure, a sign-out, a read that did not
 * wait). The next time the catalog fills, {@link onAgyCatalogRecovered}'s listeners are told.
 */
let servedEmpty = false
const recoveredListeners = new Set<() => void>()

function sanitizeModel(value: unknown): AgyCatalogModel | null {
  if (!value || typeof value !== 'object') return null
  const { id, name, description, levels } = value as Record<string, unknown>
  if (typeof id !== 'string' || id === '' || typeof name !== 'string') return null
  if (levels !== null && !(Array.isArray(levels) && levels.every(isEffortLevel))) return null
  return {
    id,
    name,
    ...(typeof description === 'string' && description ? { description } : {}),
    levels: levels === null ? null : [...(levels as EffortLevel[])]
  }
}

function sanitizeSnapshot(value: unknown): AgyCatalogSnapshot | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  if (raw.schema !== SNAPSHOT_SCHEMA || !Array.isArray(raw.models)) return null
  if (raw.agyVersion !== null && typeof raw.agyVersion !== 'string') return null
  if (typeof raw.capturedAt !== 'number') return null
  const models: AgyCatalogModel[] = []
  for (const entry of raw.models) {
    const model = sanitizeModel(entry)
    if (!model) return null
    models.push(model)
  }
  if (models.length === 0) return null
  return {
    schema: SNAPSHOT_SCHEMA,
    agyVersion: raw.agyVersion,
    capturedAt: raw.capturedAt,
    models,
    tier: tierOf({ antigravity: { tier: raw.tier } }),
    ...(typeof raw.autoAvailable === 'boolean' ? { autoAvailable: raw.autoAvailable } : {})
  }
}

/** The snapshot, read from disk once per process. A missing or malformed file is none. */
function current(): AgyCatalogSnapshot | null {
  if (snapshot !== undefined) return snapshot
  snapshot = null
  try {
    snapshot = sanitizeSnapshot(JSON.parse(fs.readFileSync(agyModelCachePath(), 'utf8')))
    if (!snapshot) logger.warn(LOG, `ignoring an unreadable ${agyModelCachePath()}`)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      logger.warn(LOG, `could not read the model catalog cache: ${String(err)}`)
    }
  }
  return snapshot
}

function currentGroups(): EngineModelGroup[] | null {
  const snap = current()
  if (!snap) return null
  groups ??= agyModelGroups(snap)
  return groups
}

/** The version of the agy that runs now (null: none, or an override that states none). */
function runningAgyVersion(): string | null {
  try {
    return locateAgy()?.version ?? null
  } catch {
    return null
  }
}

function isStale(snap: AgyCatalogSnapshot): boolean {
  return staleFlag || snap.agyVersion !== runningAgyVersion()
}

const sameCatalog = (a: AgyCatalog | null, b: AgyCatalog): boolean =>
  !!a &&
  JSON.stringify([a.models, a.tier, a.autoAvailable ?? null]) ===
    JSON.stringify([b.models, b.tier, b.autoAvailable ?? null])

/** A catalog agy stated is the truth now: kept, persisted when it changed, clients told. */
function commit(catalog: AgyCatalog, agyVersion: string | null): void {
  const previous = current()
  const unchanged = sameCatalog(previous, catalog) && previous?.agyVersion === agyVersion
  const next: AgyCatalogSnapshot = {
    schema: SNAPSHOT_SCHEMA,
    agyVersion,
    capturedAt: unchanged && previous ? previous.capturedAt : Date.now(),
    models: catalog.models.map((m) => ({ ...m, levels: m.levels ? [...m.levels] : null })),
    tier: catalog.tier ? { ...catalog.tier } : null,
    ...(catalog.autoAvailable !== undefined ? { autoAvailable: catalog.autoAvailable } : {})
  }
  snapshot = next
  groups = null
  staleFlag = false
  failures = 0
  failedAtMs = 0
  if (!unchanged) {
    try {
      writeJsonAtomic(agyModelCachePath(), next, { indent: 2, dirMode: 0o700 })
    } catch (err) {
      logger.warn(LOG, `could not save the model catalog cache: ${String(err)}`)
    }
  }
  // Clients answered [] want the catalog now; clients holding another catalog want this one.
  const tell = servedEmpty || (!!previous && !sameCatalog(previous, catalog))
  servedEmpty = false
  if (tell) {
    logger.info(LOG, "Antigravity's model catalog changed: telling clients")
    notifyRecovered()
  }
}

/**
 * Feed one agy session answer: a live session's `session/new` or `session/resume`
 * (`AntigravitySession`), or a cold load's `session/load` (the session list). Each carries the
 * account's catalog and plan as agy states them now (caps 01, 148, 149). An answer is also agy
 * saying it is signed in (`noteAgySignedIn`, first: a sign-in's re-check is then satisfied by this
 * very answer). `agyVersion` is the version that answered, by default the one that runs now.
 * Never spawns; never throws.
 */
export function noteAgyCatalogFromSession(
  response: AcpSessionStateResponse | null | undefined,
  agyVersion: string | null = runningAgyVersion()
): void {
  try {
    if (response) noteAgySignedIn()
    const catalog = agyCatalogFromState(response)
    if (!catalog) {
      logger.debug(LOG, 'a session answer named no models: the catalog is unchanged')
      return
    }
    commit(catalog, agyVersion)
  } catch (err) {
    logger.warn(LOG, `could not take the catalog from a session answer: ${String(err)}`)
  }
}

// ---------------------------------------------------------------------------
// The probe
// ---------------------------------------------------------------------------

type ProbeOutcome = 'ok' | 'signed-out' | 'failed' | 'backing-off' | 'not-installed'

function notifyRecovered(): void {
  for (const listener of [...recoveredListeners]) {
    try {
      listener()
    } catch (err) {
      logger.warn(LOG, 'a catalog recovery listener failed', err)
    }
  }
}

/**
 * Subscribe to "the catalog filled after a client was answered `[]`, or changed under clients
 * holding another one": the cue for clients to read models again (`engine:models-changed`).
 * Returns the unsubscribe function.
 */
export function onAgyCatalogRecovered(listener: () => void): () => void {
  recoveredListeners.add(listener)
  return () => {
    recoveredListeners.delete(listener)
  }
}

/**
 * At most one auxiliary `session/new` for the current generation, shared by concurrent callers.
 * Spawns nothing while agy is believed signed out, during a failure's back-off, or with no agy.
 */
function probeCatalog(): Promise<ProbeOutcome> {
  if (!agyBinaryAvailable()) return Promise.resolve('not-installed')
  if (pending && pending.generation === generation) return pending.promise
  if (peekAgyAccount()?.kind === 'signed-out') return Promise.resolve('signed-out')
  if (failures > 0 && Date.now() - failedAtMs < agyBackoffMs(failures)) {
    return Promise.resolve('backing-off')
  }
  const started = generation
  const failed = (): ProbeOutcome => {
    // Not for a probe an invalidation overtook: its failure says nothing about the new state.
    if (started !== generation) return 'failed'
    failures++
    failedAtMs = Date.now()
    return 'failed'
  }
  const promise = (async (): Promise<ProbeOutcome> => {
    try {
      const state = await agyAuxHost.run((api) => api.newSession(), {
        label: 'model catalog',
        timeoutMs: AGY_AUX_TIMEOUT_MS.probe
      })
      // agy answered a session call: whatever the catalog says, the account is signed in.
      noteAgySignedIn()
      const catalog = agyCatalogFromState(state)
      if (!catalog) {
        logger.warn(LOG, 'agy answered session/new without a model option: no catalog')
        return failed()
      }
      if (started !== generation) return 'failed'
      commit(catalog, runningAgyVersion())
      return 'ok'
    } catch (err) {
      const result = agyProbeResultOf(err)
      if (result.kind === 'signed-out') {
        noteAgySignedOut(result.message)
        return 'signed-out'
      }
      if (result.kind === 'not-installed') return 'not-installed'
      logger.debug(LOG, `model catalog probe failed: ${errorMessage(err)}`)
      return failed()
    }
  })().finally(() => {
    if (pending?.promise === promise) pending = null
  })
  pending = { promise, generation: started }
  return promise
}

// ---------------------------------------------------------------------------
// Public reads
// ---------------------------------------------------------------------------

/**
 * agy's models grouped by vendor, for the engine-aware picker (`session:get-engine-models`). A
 * fresh catalog answers at once. With none, or a stale one, this read asks agy at most once (it
 * joins a probe in flight or starts one; see the header for when it may not), then answers the
 * catalog as it stands: fresh, else the stale one (advisory), else `[]`. No agy: `[]`, nothing
 * spawned.
 */
export async function discoverAgyModels(): Promise<EngineModelGroup[]> {
  if (!agyBinaryAvailable()) return []
  const snap = current()
  if (snap && !isStale(snap)) return currentGroups() ?? []
  const outcome = await probeCatalog()
  if (outcome === 'not-installed') return []
  const answer = currentGroups()
  if (answer) return answer
  servedEmpty = true
  return []
}

/**
 * For a caller that must not wait on agy (the all-engines models read, `engine-models.ts`): the
 * catalog as it is now (fresh or stale; `[]` with none), and, when it is not fresh, one read in
 * the background whose result reaches clients through {@link onAgyCatalogRecovered}.
 */
export function agyModelsWithoutWaiting(): EngineModelGroup[] {
  if (!agyBinaryAvailable()) return []
  const snap = current()
  const answer = currentGroups()
  if (snap && !isStale(snap)) return answer ?? []
  if (!answer) servedEmpty = true
  discoverAgyModels().catch((err: unknown) =>
    logger.debug(LOG, `background catalog read failed: ${errorMessage(err)}`)
  )
  return answer ?? []
}

/** The catalog's groups, never spawning (null: no catalog yet). */
export function peekAgyModels(): EngineModelGroup[] | null {
  return currentGroups()
}

/**
 * The thinking levels agy's model `modelId` (bare, `gemini-4-neon`) takes, from the catalog;
 * `[]` for a model that takes none; null when not known (no catalog, a model it does not list, or
 * one the legacy list does not name). Never spawns.
 */
export function agyEffortLevels(modelId: string): EffortLevel[] | null {
  const levels = current()?.models.find((m) => m.id === modelId)?.levels
  return levels ? [...levels] : null
}

/** The account's plan from the last catalog agy stated (null: not known). Never spawns. */
export function peekAgyTier(): AgyTier | null {
  const tier = current()?.tier
  return tier ? { ...tier } : null
}

/**
 * The model to start agy with (ADR-059), checked against the catalog WITHOUT probing: the live
 * session's own `session/new` answer refills the catalog, so a probe here would only spawn a
 * second agy (P-X3). Values are compared by agy's model id (`google/gemini-4-neon`,
 * `gemini-4-neon`: the same model); a match answers the canonical value.
 *
 *  1. nothing requested → undefined (agy's own default);
 *  2. in the catalog (fresh or stale) → the canonical value;
 *  3. the BUILT-IN default (`ANTIGRAVITY_DEFAULT_MODEL`) not in it, or no catalog → undefined:
 *     a heuristic default carries no promise, so agy runs its own (spec §6.4);
 *  4. no catalog, or a stale one (another agy may offer more) → as requested: agy judges it, and
 *     the session reports a refusal;
 *  5. a fresh catalog without it → {@link ModelUnavailableError} (an explicit reference never
 *     resolves to a silent substitute).
 */
export async function resolveAgySpawnModel(requested?: string): Promise<string | undefined> {
  if (!requested) return undefined
  const modelId = agyModelId(requested)
  const snap = current()
  if (snap?.models.some((m) => m.id === modelId)) return agyModelValue(modelId)
  if (agyModelValue(modelId) === ANTIGRAVITY_DEFAULT_MODEL) return undefined
  if (!snap || isStale(snap)) return requested
  throw new ModelUnavailableError('antigravity', requested)
}

/**
 * The next read asks agy again (a harness change, a sign-in after a sign-out): the failure
 * back-off restarts, and a probe in flight writes nothing. The catalog still answers peeks and
 * the spawn ladder meanwhile, and stays the answer if the probe fails. A believed sign-out still
 * holds (agy's sign-in is the keyring's): see {@link recheckAgyModels}.
 */
export function invalidateAgyModelCache(): void {
  generation++
  staleFlag = true
  failures = 0
  failedAtMs = 0
  pending = null
}

/**
 * An explicit re-check ("Check again"): forget a believed sign-out and every back-off too, so the
 * next read asks agy whatever it last said.
 */
export function recheckAgyModels(): void {
  invalidateAgyProbe()
  invalidateAgyModelCache()
}

/** Test seam: forget everything in memory (the file stays; listeners are dropped). */
export function resetAgyModelDiscoveryForTests(): void {
  snapshot = undefined
  groups = null
  staleFlag = false
  generation++
  pending = null
  failures = 0
  failedAtMs = 0
  servedEmpty = false
  recoveredListeners.clear()
}
