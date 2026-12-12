/**
 * Model capability matrix, authoritative via SDK-provided `ModelInfo` fields
 * (`supportsEffort`, `supportedEffortLevels`, `supportsAdaptiveThinking`)
 * with a model-id heuristic fallback for cases where the SDK omits them.
 *
 * SDK fields are preferred because ClaudeUI model values are aliases
 * (`default`, `sonnet`, `sonnet[1m]`, `haiku`) rather than canonical ids —
 * regex-based id matching cannot answer capability questions about an alias.
 *
 * See docs/model-capabilities.md for the customer-facing reference and the
 * appendix on how to re-derive the heuristic from cli.js when the SDK ships
 * a new model but omits the capability fields.
 */

export type ThinkingMode = 'adaptive' | 'enabled' | 'disabled'
export type EffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

/**
 * Minimal ModelInfo shape this module needs. Intentionally structural so
 * callers can pass either the shared `ModelInfo` or the renderer's
 * `ModelDisplay` (which extends it).
 */
export interface ModelCapabilityInput {
  value: string
  /** See `ModelInfo.resolvedModel` — the concrete id an alias resolves to.
   *  Preferred over `value` for every id-keyed derivation below. */
  resolvedModel?: string
  supportsEffort?: boolean
  supportedEffortLevels?: readonly EffortLevel[]
  supportsAdaptiveThinking?: boolean
}

export const THINKING_MODES: readonly ThinkingMode[] = ['adaptive', 'enabled', 'disabled'] as const
export const EFFORT_LEVELS: readonly EffortLevel[] = [
  'low',
  'medium',
  'high',
  'xhigh',
  'max'
] as const

/**
 * Normalise a model identifier the same way cli.js does: strip date suffixes
 * (`-20250805`), version suffixes (`-v1`, `-v1:0`), and lowercase.
 */
function normaliseModelId(model: string | undefined | null): string {
  if (!model) return ''
  const lower = model.toLowerCase()
  const match = lower.match(/claude-[a-z0-9-]+/)
  let id = match ? match[0] : lower
  id = id.replace(/-v\d+(:\d+)?$/, '')
  id = id.replace(/-\d{8}$/, '')
  return id
}

/**
 * Map a model picker value to its canonical id. Mirrors cli.js's baked model
 * catalog aliases at the time of writing (2.1.321):
 *   `opus` → `claude-opus-5-5` (default provider), `sonnet` → `claude-sonnet-5-5`,
 *   `haiku` → `claude-haiku-5-5`, `fable` → `claude-fable-5-2`. (`fable` had no
 *   case until 2.1.321: the unknown-family defaults matched Fable 5.1, but Fable
 *   5.2's `default_effort` is `medium`, so the alias needs its target.)
 *
 * The `default` alias intentionally has no mapping — it resolves at the cli.js
 * layer to whatever the user (or environment) has configured. Returns the
 * input unchanged for canonical ids that don't need translation.
 *
 * Only a fallback: cli.js resolves aliases against a catalog served per account,
 * which can move an alias without a release (ADR-100), so whatever cli.js reports
 * (`resolvedModel`, `system/init.model`) wins over this table.
 */
export function canonicalizeModelValue(value: string | undefined | null): string {
  if (!value) return ''
  switch (value) {
    case 'opus':
      return 'claude-opus-5-5'
    case 'opus[1m]':
      return 'claude-opus-5-5'
    case 'sonnet':
      return 'claude-sonnet-5-5'
    case 'sonnet[1m]':
      return 'claude-sonnet-5-5'
    case 'haiku':
      return 'claude-haiku-5-5'
    case 'fable':
    case 'fable[1m]':
      return 'claude-fable-5-2'
    default:
      return normaliseModelId(value) || value
  }
}

/** A Claude picker row, as far as effort keying needs one. */
export interface ClaudeEffortRowInput {
  value: string
  resolvedModel?: string
}

const CLAUDE_FAMILY_ALIASES = new Set(['opus', 'sonnet', 'haiku', 'fable'])

/** The family alias a picker value names (`opus[1m]` → `opus`), else null. */
function claudeFamilyAlias(value: string): string | null {
  const bare = value.toLowerCase().replace(/\[1m\]$/, '')
  return CLAUDE_FAMILY_ALIASES.has(bare) ? bare : null
}

/**
 * Does a Claude picker value name one specific Anthropic model (`claude-opus-4-8`,
 * `claude-fable-5-1[1m]`)? ClaudeUI offers Claude models by alias where one
 * exists (ADR-100): see {@link claudePickerModels}.
 */
export function isConcreteClaudeModel(value: string): boolean {
  return value.toLowerCase().startsWith('claude-')
}

/** The family a concrete Claude id names (`claude-mythos-5-2[1m]` → `mythos`), else null. */
function claudeModelFamily(value: string): string | null {
  return /^claude-([a-z]+)-/.exec(value.toLowerCase())?.[1] ?? null
}

/**
 * cli.js's model rows as ClaudeUI offers them (ADR-100): a concrete row is dropped
 * when an alias row in the same list covers its family (`claude-opus-4-8` goes while
 * `opus` is listed), and kept when none does: a family the server serves without an
 * alias (Mythos) is reachable only by its concrete ids. A concrete row is also dropped
 * when cli.js marks it `disabled` (ModelInfo cannot show that, and the turn would
 * fail) or when its id has no `claude-<family>-` form (`claude-3-5-haiku-…`, retired).
 * `default`, the family aliases and anything else cli.js offers (a gateway's own
 * model option) are kept.
 */
export function claudePickerModels<T extends { value: string }>(models: readonly T[]): T[] {
  const aliased = new Set<string>()
  for (const m of models) {
    const alias = claudeFamilyAlias(m.value)
    if (alias) aliased.add(alias)
  }
  return models.filter((m) => {
    if (!isConcreteClaudeModel(m.value)) return true
    const family = claudeModelFamily(m.value)
    const disabled = (m as { disabled?: unknown }).disabled === true
    return family !== null && !aliased.has(family) && !disabled
  })
}

/** Is this Claude picker value an alias cli.js resolves: `default` or a family alias? */
export function isClaudeModelAlias(value: string): boolean {
  return value === 'default' || claudeFamilyAlias(value) !== null
}

/**
 * The family alias in `catalog` that resolves to the concrete model `value`
 * names (`claude-sonnet-5-5-20260901` → `sonnet` while `sonnet` runs Sonnet 5.5),
 * preferring the `[1m]` alias for a `[1m]` value when the catalog lists one.
 * Anything else comes back unchanged: an alias already, `default`'s target (it is
 * never the answer — `default` means "follow the recommendation", a different
 * intent), a model no alias reaches, or an empty catalog. Idempotent.
 */
export function claudeAliasForModel(
  value: string,
  catalog: readonly ClaudeEffortRowInput[]
): string {
  if (!isConcreteClaudeModel(value)) return value
  const id = normaliseModelId(value)
  const reaching = catalog.filter(
    (m) => claudeFamilyAlias(m.value) !== null && claudeResolvedModelId(m) === id
  )
  const is1m = (v: string): boolean => /\[1m\]$/i.test(v)
  const match = reaching.find((m) => is1m(m.value) === is1m(value)) ?? reaching[0]
  return match?.value ?? value
}

/** The fields of `engines/claude.json` that hold Claude picker values. */
interface ClaudeModelPicks {
  claudeConfig?: { defaultModel?: string }
  dispatch?: { defaultModel?: string; allowedModels?: string[] }
}

/**
 * `config` with every saved Claude pick in it moved to its alias
 * ({@link claudeAliasForModel}): the default model, and cross-engine dispatch's
 * default and allowlist. Returns the SAME object when nothing moved, so the
 * caller knows whether there is anything to save.
 */
export function claudeConfigWithAliases<T extends ClaudeModelPicks>(
  config: T,
  catalog: readonly ClaudeEffortRowInput[]
): T {
  const alias = (v: string | undefined): string | undefined =>
    v === undefined ? v : claudeAliasForModel(v, catalog)
  const defaultModel = alias(config.claudeConfig?.defaultModel)
  const dispatchDefault = alias(config.dispatch?.defaultModel)
  const allowed = config.dispatch?.allowedModels
  // Two saved ids can meet on one alias; the list keeps it once.
  const nextAllowed = allowed && [...new Set(allowed.map((v) => claudeAliasForModel(v, catalog)))]
  const allowedMoved =
    !!allowed &&
    (nextAllowed!.length !== allowed.length || nextAllowed!.some((v, i) => v !== allowed[i]))
  if (
    defaultModel === config.claudeConfig?.defaultModel &&
    dispatchDefault === config.dispatch?.defaultModel &&
    !allowedMoved
  ) {
    return config
  }
  const next = { ...config }
  if (config.claudeConfig) next.claudeConfig = { ...config.claudeConfig, defaultModel }
  if (config.dispatch) {
    next.dispatch = {
      ...config.dispatch,
      defaultModel: dispatchDefault,
      allowedModels: nextAllowed
    }
  }
  return next
}

/**
 * The concrete model a Claude picker row runs on: what cli.js says it resolves
 * to (`default` → `claude-opus-5[1m]` → `claude-opus-5`; a dated `haiku`
 * target loses its date), else `canonicalizeModelValue`'s baked alias table,
 * which cannot follow an account whose `opus` resolves somewhere else and has
 * no answer for `default` at all.
 */
export function claudeResolvedModelId(model: ClaudeEffortRowInput | undefined | null): string {
  if (!model) return ''
  const resolved = normaliseModelId(model.resolvedModel)
  if (resolved.startsWith('claude-')) return resolved
  return canonicalizeModelValue(model.value)
}

/**
 * The `modelEffortDefaults` key for a Claude picker row (ADR-074 §8) — the ONE
 * rule both the settings table that writes the key and the composer that reads
 * it at spawn use, so the row a user edits is the row a session reads.
 *
 * A family alias keys on the alias (`opus`, `opus[1m]` → `opus`), so the
 * setting follows the alias when cli.js moves it to a new model. `default`
 * shares the key of the alias in `catalog` that resolves to the same model, as
 * it names no family of its own. Any other row names one specific model and
 * keys on that model's id.
 */
export function claudeEffortKey(
  model: ClaudeEffortRowInput | undefined | null,
  catalog: readonly ClaudeEffortRowInput[] = []
): string {
  if (!model) return ''
  const alias = claudeFamilyAlias(model.value)
  if (alias) return alias
  const resolved = claudeResolvedModelId(model)
  if (model.value === 'default') {
    const via = catalog.find(
      (m) => claudeFamilyAlias(m.value) !== null && claudeResolvedModelId(m) === resolved
    )
    if (via) return claudeFamilyAlias(via.value)!
  }
  return resolved
}

/**
 * The key a row's effort was saved under before ADR-074 §8 keyed aliases by
 * name (v3.5: the resolved model id), when it differs from today's key and no
 * row in `catalog` owns it. A value saved there still applies until the row is
 * edited, which rewrites it under the new key.
 */
export function claudeLegacyEffortKey(
  model: ClaudeEffortRowInput | undefined | null,
  catalog: readonly ClaudeEffortRowInput[] = []
): string | undefined {
  const key = claudeEffortKey(model, catalog)
  const legacy = claudeResolvedModelId(model)
  if (!legacy || legacy === key) return undefined
  if (catalog.some((m) => claudeEffortKey(m, catalog) === legacy)) return undefined
  return legacy
}

/** The effort saved for a Claude picker row, under its key or its legacy key. */
export function claudeSavedEffort(
  efforts: Partial<Record<string, EffortLevel>> | undefined,
  model: ClaudeEffortRowInput | undefined | null,
  catalog: readonly ClaudeEffortRowInput[] = []
): EffortLevel | undefined {
  if (!efforts || !model) return undefined
  const legacy = claudeLegacyEffortKey(model, catalog)
  return efforts[claudeEffortKey(model, catalog)] ?? (legacy ? efforts[legacy] : undefined)
}

/**
 * Models known NOT to support `effort: 'max'`. Mirrors cli.js `c8z` set.
 * Note: Haiku before 5.x is excluded by name elsewhere (it never supports `max`).
 */
const NO_MAX_EFFORT = new Set([
  'claude-3-opus',
  'claude-3-sonnet',
  'claude-3-5-sonnet',
  'claude-3-7-sonnet',
  'claude-sonnet-4',
  'claude-sonnet-4-0',
  'claude-sonnet-4-5',
  'claude-opus-4',
  'claude-opus-4-0',
  'claude-opus-4-1',
  'claude-opus-4-5'
])

// ---------------------------------------------------------------------------
// SDK-aware accessors — these are the preferred entry points. They take a
// full ModelInfo (or any object with the capability fields) and return SDK
// values directly; the id-based heuristics below are the fallback.
// ---------------------------------------------------------------------------

export function modelSupportsAdaptiveThinking(
  model: ModelCapabilityInput | undefined | null
): boolean {
  if (!model) return false
  if (typeof model.supportsAdaptiveThinking === 'boolean') return model.supportsAdaptiveThinking
  return supportsAdaptiveThinking(model.value)
}

export function modelSupportsEffort(model: ModelCapabilityInput | undefined | null): boolean {
  if (!model) return false
  if (typeof model.supportsEffort === 'boolean') return model.supportsEffort
  return supportsEffort(model.value)
}

export function modelSupportedEffortLevels(
  model: ModelCapabilityInput | undefined | null
): EffortLevel[] {
  if (!model) return []
  if (model.supportedEffortLevels && model.supportedEffortLevels.length > 0) {
    return [...model.supportedEffortLevels]
  }
  if (model.supportsEffort === false) return []
  return supportedEffortLevels(model.value)
}

export function modelDefaultEffort(model: ModelCapabilityInput | undefined | null): EffortLevel {
  const allowed = modelSupportedEffortLevels(model)
  // Use the id-based default first, judged on the model the row resolves to:
  // `opus` and `default` are opaque to the heuristic, and cli.js defaults Opus
  // 5.5 to 'medium'. A blanket "xhigh allowed ⇒ xhigh default" rule would
  // over-select for every model but Opus 4.7.
  const fallback = defaultEffort(model?.resolvedModel || model?.value)
  if (allowed.includes(fallback)) return fallback
  if (allowed.includes('high')) return 'high'
  return allowed[allowed.length - 1] ?? 'high'
}

export function modelDefaultThinkingMode(
  model: ModelCapabilityInput | undefined | null
): ThinkingMode {
  return modelSupportsAdaptiveThinking(model) ? 'adaptive' : 'enabled'
}

export function modelResolveThinkingMode(
  model: ModelCapabilityInput | undefined | null,
  desired: ThinkingMode
): ThinkingMode {
  if (desired === 'disabled') return 'disabled'
  if (desired === 'adaptive' && !modelSupportsAdaptiveThinking(model)) return 'enabled'
  return desired
}

export function modelResolveEffort(
  model: ModelCapabilityInput | undefined | null,
  desired: EffortLevel
): EffortLevel | null {
  if (!modelSupportsEffort(model)) return null
  const allowed = modelSupportedEffortLevels(model)
  if (allowed.includes(desired)) return desired
  return modelDefaultEffort(model)
}

/**
 * `efforts` with one row's starting effort written (or cleared, `next ===
 * undefined`). Writing moves a v3.5 value off its legacy key so it cannot
 * resurface. The ONE writer of `modelEffortDefaults`: the Settings table and the
 * composer's remembered pick both go through it, so they cannot disagree about
 * which key a row lives under.
 */
export function withSavedEffort(
  efforts: Partial<Record<string, EffortLevel>> | undefined,
  row: { key: string; legacyKey?: string },
  next: EffortLevel | undefined
): Partial<Record<string, EffortLevel>> {
  const map = { ...efforts }
  if (row.legacyKey) delete map[row.legacyKey]
  if (next === undefined) delete map[row.key]
  else map[row.key] = next
  return map
}

/**
 * The settings slice the per-model starting effort lives in. Two maps, because
 * two namespaces: Claude's `modelEffortDefaults` is keyed by `claudeEffortKey`
 * (alias / resolved id, with v3.5 legacy keys), while every other remembering
 * engine uses `engineEffortDefaults[engineId][modelValue]` — the picker value
 * VERBATIM (pi's `provider/model` is already unique per provider). Keeping them
 * apart is what stops pi's `anthropic/claude-opus-5-5` from landing on the key
 * Claude's own `opus` row owns.
 */
export interface EffortDefaultsSlice {
  modelEffortDefaults?: Partial<Record<string, EffortLevel>>
  engineEffortDefaults?: Partial<Record<string, Partial<Record<string, EffortLevel>>>>
  /** `AppSettings.newSessionModel`; see {@link carriesPicksIntoNewSessions}. */
  newSessionModel?: string
}

/** The two maps themselves: what {@link rememberEffortPatch} returns to be merged into settings. */
export type EffortDefaultsPatch = Pick<
  EffortDefaultsSlice,
  'modelEffortDefaults' | 'engineEffortDefaults'
>

/**
 * Do composer picks carry into NEW sessions? The `newSessionModel` rule as a
 * predicate (`'last-picked'`, or absent, does; `'configured-default'` does not).
 * THE one statement of it: the model pick follows it (`seedingModelPicks`), the
 * composer's remembered effort follows it (the write gate in the composer and the
 * read gate in {@link savedEffortFor}), and the Settings note reads it, so a user
 * who chose "new sessions start on the configured default" is handed neither the
 * last model nor the last effort they picked.
 */
export function carriesPicksIntoNewSessions(settings: { newSessionModel?: string }): boolean {
  return settings.newSessionModel !== 'configured-default'
}

/**
 * Does this engine remember a per-model starting effort? Claude and pi. opencode
 * models take no effort (reasoning variants instead), so it does not remember. The ONE predicate:
 * {@link savedEffortFor} (the resolver's middle rung) and
 * {@link rememberEffortPatch} (the composer's write) both gate on it.
 */
export function engineRemembersEffort(engineId: string | undefined): boolean {
  const id = engineId ?? 'claude'
  return id === 'claude' || id === 'pi'
}

/**
 * The starting effort saved for a model, or undefined. THE reader of both maps:
 * Claude through `modelEffortDefaults` and `claudeEffortKey` (legacy keys
 * included), pi through `engineEffortDefaults.pi[modelValue]`. Not clamped here:
 * the spawn clamp ({@link resolveSpawnEffort}) holds a saved value to the model's
 * levels.
 */
export function savedEffortFor(
  settings: EffortDefaultsSlice | undefined,
  engineId: string | undefined,
  model: ModelCapabilityInput | undefined | null,
  engineModels: readonly ClaudeEffortRowInput[]
): EffortLevel | undefined {
  if (!settings || !model || !engineRemembersEffort(engineId)) return undefined
  const id = engineId ?? 'claude'
  // Claude's map IS the configured table (the Settings page edits it), so it
  // applies in both modes. Everything in `engineEffortDefaults` is a remembered
  // composer pick with no table to see or clear it, so it applies only while
  // composer picks carry into new sessions — otherwise a pick made earlier would
  // keep applying after the user chose "the configured default".
  if (id === 'claude') return claudeSavedEffort(settings.modelEffortDefaults, model, engineModels)
  if (!carriesPicksIntoNewSessions(settings)) return undefined
  return settings.engineEffortDefaults?.[id]?.[model.value]
}

/**
 * The settings PATCH that remembers `level` as the model's starting effort, or
 * undefined — write nothing — for an engine that does not remember, or a model
 * not in the catalog (no row to key it under; a pick must not be filed under
 * `''`). THE writer, the twin of {@link savedEffortFor}: `{modelEffortDefaults}`
 * for Claude (through {@link withSavedEffort}, so a legacy key moves to the new
 * one), `{engineEffortDefaults}` for the rest.
 */
export function rememberEffortPatch(
  settings: EffortDefaultsSlice | undefined,
  engineId: string | undefined,
  model: ModelCapabilityInput | undefined | null,
  engineModels: readonly ClaudeEffortRowInput[],
  level: EffortLevel
): EffortDefaultsPatch | undefined {
  if (!model || !engineRemembersEffort(engineId)) return undefined
  const id = engineId ?? 'claude'
  if (id === 'claude') {
    return {
      modelEffortDefaults: withSavedEffort(
        settings?.modelEffortDefaults,
        {
          key: claudeEffortKey(model, engineModels),
          legacyKey: claudeLegacyEffortKey(model, engineModels)
        },
        level
      )
    }
  }
  const all = settings?.engineEffortDefaults ?? {}
  return { engineEffortDefaults: { ...all, [id]: { ...all[id], [model.value]: level } } }
}

/**
 * The effort a non-native-effort session (Claude / opencode / pi) WANTS, before
 * any clamp to the model's levels: its own explicit pick, else — for an engine
 * that remembers (Claude, pi; {@link savedEffortFor}) — the user's per-model
 * starting effort, else cli.js's own heuristic default.
 *
 * The ONE statement of that ladder. The composer's pill and every spawn site
 * (first send, respawn after a pick, retry, plan "start fresh", review) read it,
 * so what the pill says is what the process is started with by construction. A
 * display that skipped the middle rung showed `medium` on a session that really
 * ran the user's configured `high`.
 */
export function resolveDesiredEffort(args: {
  /** The session's own pick (`session.effort`); `null`/absent = unset. */
  explicit: string | null | undefined
  /** The session's engine; absent = Claude. */
  engineId?: string
  modelInfo: ModelCapabilityInput | undefined | null
  /** The catalog the row's `claudeEffortKey` is judged against (its engine's). */
  engineModels: readonly ClaudeEffortRowInput[]
  effortDefaults: EffortDefaultsSlice | undefined
}): EffortLevel {
  // Not the native branch: the only values a non-native session's pick can hold
  // are the Claude rungs, the only ones its picker offers.
  return (
    (args.explicit as EffortLevel | null | undefined) ??
    savedEffortFor(args.effortDefaults, args.engineId, args.modelInfo, args.engineModels) ??
    modelDefaultEffort(args.modelInfo)
  )
}

/**
 * {@link resolveDesiredEffort} clamped to what the model accepts — the value a
 * spawn sends and the pill shows. A model that takes no effort at all (`null`
 * from the clamp) keeps the desired value, as the spawn always has.
 */
export function resolveSpawnEffort(args: Parameters<typeof resolveDesiredEffort>[0]): EffortLevel {
  const desired = resolveDesiredEffort(args)
  return modelResolveEffort(args.modelInfo, desired) ?? desired
}

/**
 * The model row an AUTOMATION is judged on — its run and its config screen both:
 * `modelValue` (`automation.model || 'default'`) in the Claude `catalog` the caller
 * has (the renderer's undeduped picker models; the host's last
 * `supportedModels()`), else a row built from the model the value NAMES.
 *
 * The fallback matters because a bare alias judged by its raw value is opaque to
 * the id heuristics (`opus` → "no effort, no adaptive thinking"). So the missing
 * row's capabilities come from {@link canonicalizeModelValue}'s model, while its
 * `value` stays the alias, which is what the starting-effort key is derived from.
 * For a canonical id nothing changes (it canonicalises to itself); `default` has no
 * mapping and stays heuristic-judged, as before.
 */
export function automationModelRow(
  modelValue: string,
  catalog: readonly (ModelCapabilityInput & ClaudeEffortRowInput)[]
): ModelCapabilityInput & ClaudeEffortRowInput {
  const found = catalog.find((m) => m.value === modelValue)
  if (found) return found
  const canonical = canonicalizeModelValue(modelValue)
  return {
    value: modelValue,
    resolvedModel: canonical,
    supportsEffort: supportsEffort(canonical),
    supportedEffortLevels: supportedEffortLevels(canonical),
    supportsAdaptiveThinking: supportsAdaptiveThinking(canonical)
  }
}

/**
 * The effort an AUTOMATION runs at — and the config screen shows: the
 * automation's own effort, else Claude's saved starting effort for the model
 * (`modelEffortDefaults` through {@link savedEffortFor}), else the model's
 * default, clamped to what the model accepts; `null` when it takes none (the run
 * then sends no `effort`, and the screen shows no effort control). The sessions'
 * ladder ({@link resolveSpawnEffort}) for a headless Claude run, in ONE function
 * so the screen and the run cannot disagree. The model is judged on
 * {@link automationModelRow}.
 */
export function resolveAutomationEffort(args: {
  /** `automation.effort`; unset = follow the ladder. */
  explicit: string | null | undefined
  /** `automation.model || 'default'` — the value the run passes to sdkQuery. */
  modelValue: string
  catalog: readonly (ModelCapabilityInput & ClaudeEffortRowInput)[]
  modelEffortDefaults: Partial<Record<string, EffortLevel>> | undefined
}): EffortLevel | null {
  const row = automationModelRow(args.modelValue, args.catalog)
  const desired = resolveDesiredEffort({
    explicit: args.explicit,
    engineId: 'claude',
    modelInfo: row,
    engineModels: args.catalog,
    effortDefaults: { modelEffortDefaults: args.modelEffortDefaults }
  })
  return modelResolveEffort(row, desired)
}

/**
 * The thinking mode an AUTOMATION runs with — and the config screen shows. An
 * unset pick is `'enabled'` (not the model's adaptive default), and any pick is
 * coerced to what the model supports, on {@link automationModelRow}.
 */
export function resolveAutomationThinking(args: {
  explicit: ThinkingMode | null | undefined
  modelValue: string
  catalog: readonly (ModelCapabilityInput & ClaudeEffortRowInput)[]
}): ThinkingMode {
  return modelResolveThinkingMode(
    automationModelRow(args.modelValue, args.catalog),
    args.explicit ?? 'enabled'
  )
}

// ---------------------------------------------------------------------------
// Id-based heuristics — used when SDK capability fields are absent.
// Kept exported for tests and for future models the SDK hasn't labelled yet.
// ---------------------------------------------------------------------------

/**
 * Mirrors cli.js `kh8` (2.1.261: registry `capabilities` incl. "adaptive_thinking";
 * Haiku 5.5 since 2.1.293). `haiku-5` is matched on purpose: `claude-haiku-4-5`
 * does not contain it, so Haiku 4.x/3.x still fall to the legacy-family branch.
 */
export function supportsAdaptiveThinking(model: string | undefined | null): boolean {
  const id = normaliseModelId(model)
  if (
    id.includes('opus-5') ||
    id.includes('opus-4-8') ||
    id.includes('opus-4-7') ||
    id.includes('opus-4-6') ||
    id.includes('sonnet-4-6') ||
    id.includes('sonnet-5') ||
    id.includes('haiku-5')
  )
    return true
  if (id.includes('opus') || id.includes('sonnet') || id.includes('haiku')) return false
  // Unknown family — assume modern, allow adaptive.
  return true
}

/** Mirrors cli.js `QI` (2.1.261: registry `capabilities` incl. "effort"; Haiku 5.5 since 2.1.293). */
export function supportsEffort(model: string | undefined | null): boolean {
  const id = normaliseModelId(model)
  if (
    id.includes('opus-5') ||
    id.includes('opus-4-8') ||
    id.includes('opus-4-7') ||
    id.includes('opus-4-6') ||
    id.includes('sonnet-4-6') ||
    id.includes('sonnet-5') ||
    id.includes('haiku-5')
  )
    return true
  if (id.includes('opus') || id.includes('sonnet') || id.includes('haiku')) return false
  return true
}

/**
 * Mirrors cli.js's xhigh gate (2.1.197): explicit true for fable-5, mythos-5,
 * opus-4-8, opus-4-7, sonnet-5 and (2.1.293) haiku-5; explicit false for
 * sonnet-4-6 / haiku-4-5 (covered here by the legacy-family branch). Unknown
 * families are assumed modern and allowed, consistent with `supportsEffort`.
 */
export function supportsXhighEffort(model: string | undefined | null): boolean {
  const id = normaliseModelId(model)
  if (
    id.includes('opus-5') ||
    id.includes('opus-4-7') ||
    id.includes('opus-4-8') ||
    id.includes('fable-5') ||
    id.includes('mythos-5') ||
    id.includes('sonnet-5') ||
    id.includes('haiku-5')
  ) {
    return true
  }
  if (id.includes('opus') || id.includes('sonnet') || id.includes('haiku')) return false
  return true
}

/**
 * Mirrors cli.js `Ct6`. Haiku before 5.x never supports max (Haiku 5.5 carries
 * `max_effort`, 2.1.293); legacy models in NO_MAX_EFFORT don't either.
 */
export function supportsMaxEffort(model: string | undefined | null): boolean {
  const id = normaliseModelId(model)
  if (id.includes('haiku') && !id.includes('haiku-5')) return false
  return !NO_MAX_EFFORT.has(id)
}

/** Returns the set of effort levels this model accepts. Empty array means no picker. */
export function supportedEffortLevels(model: string | undefined | null): EffortLevel[] {
  if (!supportsEffort(model)) return []
  return EFFORT_LEVELS.filter((level) => {
    if (level === 'xhigh') return supportsXhighEffort(model)
    if (level === 'max') return supportsMaxEffort(model)
    return true
  })
}

/**
 * Mirrors the catalog's `default_effort` (cli.js 2.1.321): `xhigh` for Opus
 * 4.7, `medium` for Opus 5.5, Sonnet 5.5, Haiku 5.5, Fable 5.2 and Mythos 5.2,
 * `high` for everything else. Picker aliases are resolved through the baked alias table first.
 */
export function defaultEffort(model: string | undefined | null): EffortLevel {
  const id = normaliseModelId(canonicalizeModelValue(model))
  if (id.includes('opus-4-7')) return 'xhigh'
  if (
    id.includes('opus-5-5') ||
    id.includes('sonnet-5-5') ||
    id.includes('haiku-5-5') ||
    id.includes('fable-5-2') ||
    id.includes('mythos-5-2')
  )
    return 'medium'
  return 'high'
}

/**
 * Default thinking mode for a model: adaptive when supported, otherwise enabled.
 * Falls back to `disabled` only if the caller explicitly chooses it later.
 */
export function defaultThinkingMode(model: string | undefined | null): ThinkingMode {
  return supportsAdaptiveThinking(model) ? 'adaptive' : 'enabled'
}

/**
 * Coerce a user-chosen thinking mode into one the current model accepts.
 * `adaptive` falls back to `enabled` on legacy models. `disabled` is universal.
 */
export function resolveThinkingMode(
  model: string | undefined | null,
  desired: ThinkingMode
): ThinkingMode {
  if (desired === 'disabled') return 'disabled'
  if (desired === 'adaptive' && !supportsAdaptiveThinking(model)) return 'enabled'
  return desired
}

/** The `thinking` option a Claude Code process is spawned with (see {@link claudeThinkingRequest}). */
export type ClaudeThinkingRequest =
  | { type: 'adaptive'; display: 'summarized' }
  | { type: 'enabled'; display: 'summarized' }
  | { type: 'disabled' }

/**
 * The thinking a Claude Code process is spawned with for `desired` on `model`: the mode
 * coerced to one the model accepts, always with `display: 'summarized'`. Without it Opus 4.7+
 * returns its thinking as a signature with no text, and a non-interactive cli.js forces a
 * subagent's thinking to `omitted` (docs/protocol-cc/02-cli-flags.md, `--thinking-display`).
 * A session and a dispatch target use this; an automation builds its own (with a budget).
 */
export function claudeThinkingRequest(
  model: string | undefined | null,
  desired: ThinkingMode
): ClaudeThinkingRequest {
  const resolved = resolveThinkingMode(model, desired)
  if (resolved === 'disabled') return { type: 'disabled' }
  return { type: resolved === 'adaptive' ? 'adaptive' : 'enabled', display: 'summarized' }
}

/**
 * Coerce a user-chosen effort into one the current model accepts. Unsupported
 * tiers fall back to the model's default. Returns `null` if the model has no
 * effort control at all.
 */
export function resolveEffort(
  model: string | undefined | null,
  desired: EffortLevel
): EffortLevel | null {
  if (!supportsEffort(model)) return null
  const allowed = supportedEffortLevels(model)
  if (allowed.includes(desired)) return desired
  return defaultEffort(model)
}

// ---------------------------------------------------------------------------
// Max output tokens
// ---------------------------------------------------------------------------

/**
 * Maximum output tokens a model can produce. Mirrors cli.js `N0e(e)`, which
 * returns `{default, upperLimit}` per base model; we expose the `upperLimit`
 * (the model's true output ceiling, achievable with the max-tokens override /
 * beta) so it lines up with the opencode side's `limit.output` semantic.
 *
 * Values are keyed on the canonical base id, so picker aliases are resolved
 * first (`haiku` → claude-haiku-5-5 → 128000; Haiku 4.5 is 64000). Unknown /
 * future ids fall back to cli.js's `tLd` default of 128000.
 */
export function maxOutputTokens(model: string | undefined | null): number {
  const id = normaliseModelId(canonicalizeModelValue(model))
  // 128K ceiling — Fable/Mythos 5, Sonnet 5, Haiku 5, Opus 4.6/4.7/4.8/5, Sonnet 4.6
  if (
    id.includes('opus-5') ||
    id.includes('fable-5') ||
    id.includes('mythos-5') ||
    id.includes('sonnet-5') ||
    id.includes('haiku-5') ||
    id.includes('opus-4-8') ||
    id.includes('opus-4-7') ||
    id.includes('opus-4-6') ||
    id.includes('sonnet-4-6')
  )
    return 128_000
  // 64K — Opus 4.5, Sonnet 4.0/4.5, Haiku 4.5, Claude 3.7 Sonnet
  if (
    id.includes('opus-4-5') ||
    id.includes('sonnet-4-5') ||
    id.includes('sonnet-4-0') ||
    id.includes('haiku-4-5') ||
    id.includes('3-7-sonnet')
  )
    return 64_000
  // 32K — Opus 4.1 / 4.0
  if (id.includes('opus-4-1') || id.includes('opus-4-0')) return 32_000
  // Legacy 3.x
  if (id.includes('3-5-sonnet') || id.includes('3-5-haiku') || id.includes('claude-3-sonnet'))
    return 8_192
  if (id.includes('claude-3-opus') || id.includes('claude-3-haiku')) return 4_096
  // Unknown / future — cli.js's tLd default.
  return 128_000
}

// ---------------------------------------------------------------------------
// Context window
// ---------------------------------------------------------------------------

export const CONTEXT_WINDOW_1M = 1_000_000
export const CONTEXT_WINDOW_DEFAULT = 200_000

/**
 * Base models that get a 1M window without a "[1m]" suffix — cli.js's
 * per-model capabilities registry (`context:{window:1e6,native_1m:!0}`
 * entries; hardcoded `UE()` list before 2.1.261). Matched by substring like
 * cli.js's normaliser, so dated ids, point releases (claude-fable-5-2,
 * claude-mythos-5-2) and provider-prefixed ids (Bedrock) resolve too.
 */
const IMPLICIT_1M_BASE_MODELS = [
  'claude-fable-5',
  'claude-haiku-5',
  'claude-mythos-5',
  'claude-mythos-preview',
  'claude-opus-4-7',
  'claude-opus-4-8',
  'claude-opus-5',
  'claude-sonnet-5'
]

/**
 * Model ids cli.js recognises at a 200K window: the baked catalog's records without
 * `native_1m` and the legacy Claude 3 ids it still recognises (`YT()`), matched the way its
 * canonicaliser (`P1`, cli.js 2.1.326) matches them — exact catalog ids and substrings, and `claude-opus-4` /
 * `claude-sonnet-4` followed by anything but a one-digit minor (`claude-opus-4-20250514`) as the
 * 4.0 records. Every id cli.js does not recognise is assumed 1M since 2.1.323.
 */
const KNOWN_200K_BASE_MODELS = [
  'claude-3-5-haiku',
  'claude-3-5-sonnet',
  'claude-3-7-sonnet',
  'claude-3-haiku',
  'claude-3-opus',
  'claude-3-sonnet',
  'claude-haiku-4-5',
  'claude-opus-4-0',
  'claude-opus-4-1',
  'claude-opus-4-5',
  'claude-opus-4-6',
  'claude-sonnet-4-0',
  'claude-sonnet-4-5',
  'claude-sonnet-4-6'
]
const KNOWN_200K_PATTERNS = [/claude-opus-4(?!-\d(?!\d))/, /claude-sonnet-4(?!-\d(?!\d))/]

/**
 * Picker aliases cli.js recognises that the alias table below does not size at 1M: a raw
 * `opusplan` or `best` resolves to a recognised model, so cli.js does not treat it as unknown,
 * and its own resolver reads 200K for the raw value (the resolved model it runs is what a
 * caller should pass).
 */
const RECOGNISED_200K_ALIASES = new Set(['best', 'opusplan'])

/**
 * Picker aliases that cli.js's baked catalog resolves to an implicit-1M base model:
 * "fable" → claude-fable-5-2 (as of 2.1.321; claude-fable-5-1 before), "opus" → claude-opus-5-5 (as of 2.1.280),
 * "sonnet" → claude-sonnet-5-5 (as of 2.1.285; Sonnet has been native-1M since 2.1.197),
 * "haiku" → claude-haiku-5-5 (as of 2.1.293). `default` follows the plan's
 * recommendation — Opus on Max, Sonnet on Pro, both native-1M — so it sizes at
 * 1M too; before this a reloaded `default` session read 200K until its first
 * system/init. Only the fallback before cli.js reports what an alias resolves
 * to for this account (ADR-100); re-verify this set on claudeCliVersion bumps.
 */
const IMPLICIT_1M_ALIASES = new Set(['default', 'fable', 'haiku', 'opus', 'sonnet'])

/**
 * Resolve a model value (picker alias or full id) to its context-window size,
 * mirroring cli.js's `DR(model, betas)`. Does NOT honour the
 * `CLAUDE_CODE_DISABLE_1M_CONTEXT` env override — that's a main-process concern
 * applied by `getContextWindowSize` in services/context-window.ts. The renderer
 * has no access to that env var, so it calls this directly.
 *
 * Crucially, resolution is keyed on the model VALUE, not the SDK-provided
 * description: implicit-1M models (Fable 5, Opus 4.8) carry no "1m" marker in
 * their description, so a description heuristic silently caps them at 200K.
 *
 * Aliases are the flip side of that: only cli.js knows what `default` or a
 * family alias points at for this account, so the alias table above is a
 * fallback. A caller holding a `ModelInfo` should pass `resolvedModel`
 * (`default` → `claude-opus-5-5`) rather than `value` so the window follows
 * what cli.js actually runs.
 */
export function resolveContextWindow(modelValue: string | undefined | null): number {
  if (!modelValue) return CONTEXT_WINDOW_DEFAULT
  const value = modelValue.toLowerCase().trim()
  if (value.includes('[1m]')) return CONTEXT_WINDOW_1M
  if (IMPLICIT_1M_BASE_MODELS.some((base) => value.includes(base))) return CONTEXT_WINDOW_1M
  if (IMPLICIT_1M_ALIASES.has(value)) return CONTEXT_WINDOW_1M
  return isUnrecognisedModel(value) ? CONTEXT_WINDOW_1M : CONTEXT_WINDOW_DEFAULT
}

/**
 * Whether cli.js would not recognise this model value (no catalog record, legacy id or alias
 * behind it): since 2.1.323 it assumes a 1M window for such an id, and since 2.1.325
 * `CLAUDE_CODE_MAX_CONTEXT_TOKENS` sets it (applied by `getContextWindowSize` in
 * services/context-window.ts). A gateway's `claude-sonnet-latest` or a custom model id is the
 * usual case. An empty value is not a model and counts as recognised.
 */
export function isUnrecognisedModel(modelValue: string | undefined | null): boolean {
  if (!modelValue) return false
  const value = modelValue
    .toLowerCase()
    .trim()
    .replace(/\[[12]m\]$/, '')
  if (value === '') return false
  if (IMPLICIT_1M_ALIASES.has(value) || RECOGNISED_200K_ALIASES.has(value)) return false
  if (IMPLICIT_1M_BASE_MODELS.some((base) => value.includes(base))) return false
  if (KNOWN_200K_BASE_MODELS.some((base) => value.includes(base))) return false
  return !KNOWN_200K_PATTERNS.some((re) => re.test(value))
}

// ---------------------------------------------------------------------------
// V2 Capability Model (Phase 2)
// ---------------------------------------------------------------------------

/** Supported autonomy modes per engine. */
export type AutonomyMode = 'plan' | 'ask' | 'autoEdit' | 'full'

/** Static per-engine capabilities (vendor-independent). */
export interface EngineCapabilities {
  voice: boolean
  hostedMcp: boolean
  backgroundTasks: boolean
  subagents: boolean
  plan: boolean
  fork: boolean
  forkFromMessage: boolean
  steer: boolean
  queue: boolean
  slashCommands: boolean
  skills: boolean
  sideQuestion: boolean
  interactiveApprovals: boolean
  /** Engine launch-param config surfaces (gate the Settings sections of the same
   *  name). `sandbox`/`proxy` are Claude cli.js launch params; opencode doesn't
   *  use them (it has its own provider config), so its flags are false and the
   *  Settings tab hides those sections. See ROADMAP #12. */
  sandbox: boolean
  proxy: boolean
  autonomyModes: AutonomyMode[]
  /**
   * `canDriveLogin` — the app can start this engine's sign-in itself.
   * `multiAccount`  — the engine's own store holds several accounts at once.
   */
  auth: { canDriveLogin: boolean; multiAccount: boolean }
  /**
   * ADR-033 (cross-engine dispatch) + ADR-030 (capability honesty): "this
   * engine can host the `dispatch_agent` tool AND at least one OTHER engine is
   * installed as a possible target." Both static constants below are `true`
   * (both directions' full path — tool visible → gated → dispatch → stream →
   * result — is shipped and live-verified per ADR-033's M1/M2 notes). The
   * HONEST per-session value is runtime-computed (target-engine-installed is
   * inherently asymmetric) — see `crossEngineDispatchAvailable()` in
   * `cross-engine-dispatcher.ts`, ANDed into `SessionStatus.capabilities` by
   * each engine session, not derived here (this module is shared/renderer-safe
   * and must not import main-process-only modules like OpencodeServerManager).
   */
  crossEngineDispatch: boolean
}

/**
 * Reasoning is TWO independent axes. A model may have both (Claude: thinking
 * modes AND effort tiers), one, or neither. Not a single-kind union.
 * ThinkingMode/EffortLevel come from this module (the single source of truth).
 */
export interface ReasoningCapability {
  /** Thinking mode picker (adaptive|enabled|disabled). Present when model supports thinking. */
  thinking?: { modes: readonly ThinkingMode[]; supportsBudget?: boolean }
  /** Effort tier picker. Present when model supports effort levels. */
  effort?: { levels: EffortLevel[] }
}

/** Per (engine, vendor, model) capabilities. */
export interface ModelCapabilities {
  reasoning: ReasoningCapability
  vision: boolean
  toolCalling: boolean
  contextWindow: number
  maxOutput: number
  promptCaching: boolean
}

/** What the UI consumes — merge of engine + model caps with AND-derived gates. */
export interface ResolvedCapabilities extends EngineCapabilities {
  reasoning: ReasoningCapability
  vision: boolean
  toolCalling: boolean
  contextWindow: number
  maxOutput: number
  promptCaching: boolean
  // AND-of-both derived gates
  canUseMcp: boolean // hostedMcp && toolCalling
  canUseSubagents: boolean // subagents && toolCalling
  isAgentCapable: boolean // toolCalling
}

/** Claude engine capabilities — all true, full autonomy modes. */
export const CLAUDE_ENGINE_CAPABILITIES: EngineCapabilities = {
  voice: true,
  hostedMcp: true,
  backgroundTasks: true,
  subagents: true,
  plan: true,
  fork: true,
  forkFromMessage: true,
  steer: true,
  queue: true,
  slashCommands: true,
  skills: true,
  sideQuestion: true,
  interactiveApprovals: true,
  sandbox: true,
  proxy: true,
  autonomyModes: ['plan', 'ask', 'autoEdit', 'full'],
  auth: { canDriveLogin: true, multiAccount: true },
  crossEngineDispatch: true
}

/**
 * Derive ModelCapabilities for a Claude model from the existing capability
 * helpers. This is the single normalizer — do not re-derive thinking/effort
 * in any other module.
 *
 * reasoning.thinking: present when modelSupportsAdaptiveThinking (THINKING_MODES with budget).
 * reasoning.effort: present when modelSupportsEffort (supported levels from modelSupportedEffortLevels).
 * Both may be present simultaneously (e.g. claude-opus-4-8 and claude-sonnet-4-6).
 */
export function claudeModelCapabilities(
  model: ModelCapabilityInput | undefined | null
): ModelCapabilities {
  const reasoning: ReasoningCapability = {}
  if (modelSupportsAdaptiveThinking(model)) {
    reasoning.thinking = { modes: THINKING_MODES, supportsBudget: true }
  }
  if (modelSupportsEffort(model)) {
    reasoning.effort = { levels: modelSupportedEffortLevels(model) }
  }
  return {
    reasoning,
    vision: true,
    toolCalling: true,
    // Both figures are keyed on a model ID, and `value` may be an opaque alias
    // (`default`) that no id-based resolver can see through. cli.js hands us the
    // concrete target in `resolvedModel` — prefer it, fall back to `value` for
    // every engine whose catalog has no such field.
    contextWindow: resolveContextWindow(model?.resolvedModel ?? model?.value ?? null),
    maxOutput: maxOutputTokens(model?.resolvedModel ?? model?.value ?? null),
    promptCaching: true
  }
}

/**
 * Merge engine + model capabilities into ResolvedCapabilities.
 * Called on session start and on every model switch.
 */
export function resolveCapabilities(
  engine: EngineCapabilities,
  model: ModelCapabilities
): ResolvedCapabilities {
  return {
    // Engine fields (spread individually for explicit typing)
    voice: engine.voice,
    hostedMcp: engine.hostedMcp,
    backgroundTasks: engine.backgroundTasks,
    subagents: engine.subagents,
    plan: engine.plan,
    fork: engine.fork,
    forkFromMessage: engine.forkFromMessage,
    steer: engine.steer,
    queue: engine.queue,
    slashCommands: engine.slashCommands,
    skills: engine.skills,
    sideQuestion: engine.sideQuestion,
    interactiveApprovals: engine.interactiveApprovals,
    sandbox: engine.sandbox,
    proxy: engine.proxy,
    autonomyModes: engine.autonomyModes,
    auth: engine.auth,
    crossEngineDispatch: engine.crossEngineDispatch,
    // Model fields
    reasoning: model.reasoning,
    vision: model.vision,
    toolCalling: model.toolCalling,
    contextWindow: model.contextWindow,
    maxOutput: model.maxOutput,
    promptCaching: model.promptCaching,
    // AND-derived gates
    canUseMcp: engine.hostedMcp && model.toolCalling,
    canUseSubagents: engine.subagents && model.toolCalling,
    isAgentCapable: model.toolCalling
  }
}

/**
 * Convenience: compute ResolvedCapabilities for a Claude session by model value string.
 * Primary entry point for ClaudeSession, store seeds, and test factories.
 *
 * Canonicalizes the incoming value before building caps so that aliases like
 * 'sonnet' resolve to their current canonical id ('claude-sonnet-5') and the
 * id-based heuristics (effort, thinking, context window) key on that id rather
 * than the alias string. The 'default' alias has no canonicalization, preserving
 * its pass-through behaviour.
 *
 * `resolvedModel` is the concrete id cli.js reports in system/init (ClaudeSession
 * tracks it as `resolvedModelId`). Pass it whenever it is known: `default`
 * canonicalizes to nothing useful, so without it a `default` session's
 * `contextWindow` is the 200K fallback even when the session is really running a
 * 1M model.
 *
 * It is deliberately NOT canonicalized. `canonicalizeModelValue` routes an
 * unknown id through `normaliseModelId`, whose `/claude-[a-z0-9-]+/` match stops
 * at the bracket and DROPS a `[1m]` suffix that `resolveContextWindow` needs:
 * verified `canonicalizeModelValue('claude-opus-5[1m]') === 'claude-opus-5'`.
 * That is harmless for the 2.1.268 catalog (opus-5 and fable-5-1 are
 * implicit-1M anyway) but not in general — `claude-sonnet-4-6[1m]` resolves to
 * 1M raw and 200K canonicalized, a silent 5x undersize. The wire id is already
 * concrete; it needs no alias translation.
 */
export function resolveClaudeCapabilities(
  modelValue?: string | null,
  resolvedModel?: string | null
): ResolvedCapabilities {
  const raw = modelValue ?? 'default'
  const canonical = canonicalizeModelValue(raw) || raw
  return resolveCapabilities(
    CLAUDE_ENGINE_CAPABILITIES,
    claudeModelCapabilities({ value: canonical, resolvedModel: resolvedModel ?? undefined })
  )
}

/**
 * opencode engine capabilities — 8d.
 * hostedMcp:true (Phase 5c) means "this engine hosts ClaudeUI's injected tools"
 * (render_mermaid / create_mockup / show_mockup via the auto-loaded plugin). It
 * does NOT mean opencode exposes Claude's `.mcp.json` server-config UI — that
 * dialog (McpDialog) is scoped to engineId==='claude' in TopBar.tsx, so this flip
 * only enables our hosted tools, not the Claude MCP config surface.
 * queue+steer:true — opencode 2.x's native inbox (ADR-097 §9): a prompt sent
 * while busy is posted at once under a ClaudeUI id as a `steer` (folded in at the
 * next step boundary, ADR-053 §1) and stays cancellable until delivered, so
 * take-back is a real dequeue.
 * voice:true — on-device speech-to-text (ADR-101), the same worker as pi;
 * OpencodeSession ANDs the host's `voicePackPlatformKey() !== null`.
 * subagents:true (Phase 8d) — opencode's `subagent` tool (2.x; `task` in 1.x) spawns
 * child sessions whose transcripts stream on the shared SSE; the event-mapper routes
 * them to session:subagent-* events keyed by the parent call's id.
 * backgroundTasks:true — the gate `handlers-core.stopTask` checks: a per-child Stop on
 * every subagent card, row and detail panel (`OpencodeSession.stopTask` interrupts the
 * child and its live descendants). "Send to background" is deliberately NOT offered
 * (no `backgroundTask`): since opencode 2.3.0 every subagent already runs in the background
 * (`isBackgrounded: true` on every run; a parent Stop leaves children running, ADR-111 §4),
 * and `POST /session/:id/background` moves a WHOLE SESSION's blocking work (shells and
 * commands too), not one call. Runs are tracked by task lifecycle events; the watch/read-range
 * members stay absent (their handlers no-op).
 * fork:false / forkFromMessage:false — the end-to-end path is unwired:
 * `OpencodeClient.forkSession()` exists but has no production caller,
 * `OpencodeSession` ignores its `_resumeSessionAt`/`_forkSession` spawn params,
 * and fork-anchor resolution (`resolveForkAnchor`) is Claude-JSONL-only. See
 * engine-hardening-plan.md Item 1 / ADR-030 (capability honesty).
 */
export const OPENCODE_ENGINE_CAPABILITIES: EngineCapabilities = {
  voice: true,
  hostedMcp: true,
  backgroundTasks: true,
  subagents: true,
  plan: true,
  fork: false,
  forkFromMessage: false,
  steer: true,
  queue: true,
  slashCommands: true,
  skills: true,
  sideQuestion: true,
  interactiveApprovals: true,
  sandbox: false,
  proxy: false,
  autonomyModes: ['plan', 'ask', 'full'],
  auth: { canDriveLogin: true, multiAccount: false },
  crossEngineDispatch: true
}

/**
 * Derive ModelCapabilities for an opencode model from its discovered caps.
 * reasoning: empty object (opencode reasoning is a per-model boolean, not a
 * modes/levels control — no thinking/effort picker in 5b; follow-up phase).
 */
export function opencodeModelCapabilities(m?: {
  // Local structural type (a subset of opencode's protocol ModelCapabilities)
  // so shared/ stays self-contained — no import from main/.
  capabilities?: {
    attachment?: boolean
    toolcall?: boolean
    reasoning?: boolean
    input?: { image?: boolean }
  }
  limit?: { context?: number; output?: number }
  cost?: { cache?: { read: number; write: number } }
}): ModelCapabilities {
  const caps = m?.capabilities
  const limit = m?.limit
  const cost = m?.cost
  return {
    reasoning: {},
    vision: !!(caps?.attachment || caps?.input?.image),
    toolCalling: !!caps?.toolcall,
    contextWindow: limit?.context ?? 200_000,
    maxOutput: limit?.output ?? 8192,
    promptCaching: !!cost?.cache
  }
}

/**
 * Convenience: compute ResolvedCapabilities for an opencode session.
 */
export function resolveOpencodeCapabilities(
  m?: Parameters<typeof opencodeModelCapabilities>[0]
): ResolvedCapabilities {
  return resolveCapabilities(OPENCODE_ENGINE_CAPABILITIES, opencodeModelCapabilities(m))
}

/**
 * Seed ResolvedCapabilities for an opencode session from a discovered ModelInfo's
 * flat capability flags (renderer pre-spawn gating, before status.capabilities
 * becomes authoritative on connect). ModelInfo carries no limit/cost, so
 * contextWindow/promptCaching fall back to defaults until the session connects.
 */
export function resolveOpencodeCapabilitiesFromModel(m?: {
  vision?: boolean
  toolCalling?: boolean
}): ResolvedCapabilities {
  return resolveOpencodeCapabilities(
    m ? { capabilities: { attachment: m.vision, toolcall: m.toolCalling } } : undefined
  )
}

/**
 * pi engine capabilities (ADR-030 capability honesty: every flag is false
 * except what a shipped milestone fully wires end-to-end). Flip plan for
 * later milestones (see the M1 kickoff spec's milestone list):
 *   - interactiveApprovals:true, autonomyModes: ['ask','autoEdit','full'] →
 *     SHIPPED in M2a via the approval-bridge extension (`pi.on('tool_call',
 *     …)`, verified in M0; PiBridgeHost + permission-engine.ts).
 *   - plan:true, autonomyModes includes 'plan' → SHIPPED in M5a: extension-
 *     enforced read-only autonomy. Unlike opencode's built-in `plan` agent,
 *     pi has no native plan mode — ClaudeUI's bridge extension
 *     (pi-bridge-source.ts) toggles pi's own active-tool set on
 *     `/cui-plan-enter`/`/cui-plan-exit` (dropping edit/write, adding a
 *     locally-executed `exit_plan` tool) while permission-engine.ts's
 *     `planModeBaseDecision` independently gates bash to a read-only
 *     allowlist and denies everything else — defense in depth, not either
 *     layer alone. The autonomy↔permission-mode mapping (settings-sections.tsx)
 *     already mapped 'plan'↔'plan' for every engine before this flip (verified
 *     against src/shared/__tests__/autonomy-mode.test.ts) — only the
 *     capability flags and the pi-side implementation were missing.
 *   - steer:true → SHIPPED in M2b: PiSession.run()'s busy path now sends
 *     `streamingBehavior:'steer'` (delivered after the current tool calls
 *     finish, before the next LLM call — verified, docs/protocol-pi/README.md).
 *     `queue` stays true alongside it: the two flags gate the SAME
 *     send-while-busy affordance (InputBox's queueEnabled derives from
 *     `capabilities.queue` only — `capabilities.steer` is read nowhere in the
 *     renderer, it is a pure ADR-030 honesty/documentation flag), and the
 *     renderer's queued-message UI resolves identically either way via the
 *     engine-neutral queue of record (ADR-053: core holds the item and forwards
 *     it as a `steer` at the next sub-turn boundary, then broadcasts the
 *     `consumed` transition on `session:queue-changed`).
 *   - slashCommands:true, skills:true → SHIPPED in M2b via `get_commands`
 *     (doStart(), once per spawn): emits `session:slash-commands` (all
 *     non-temporary-scope entries, '/'-prefixed) plus the shared Claude
 *     skill catalog's user-invocable entries. `PiSession.discoverSkills`
 *     returns the catalog plus pi's own skills (`source: 'engine'`). The
 *     Claude skills reach pi's system prompt through the bridge
 *     extension's `before_agent_start` handler (`CLAUDEUI_PI_SKILLS`, served
 *     by the bridge host's `/skills`).
 *   - auth.canDriveLogin → flipped true in M6c. The "TUI-only, permanently
 *     false" note above is now obsolete for ONE vendor: `openai-codex`
 *     (ChatGPT). ClaudeUI's own auth vault (M6a AuthVault + M6b
 *     CredentialSync) now drives that vendor's OAuth login end-to-end —
 *     PiAuthProvider.oauthAuthorize/oauthCallback/cancelVendorOauth delegate
 *     to credentialSync.beginLogin/completeLogin/cancelLogin — and PiVendors.tsx
 *     surfaces a real in-app "Connect ChatGPT" flow (shared with opencode,
 *     same `authorizeVendorOAuth` store action) instead of a run-in-a-terminal
 *     hint. pi's OTHER subscription vendors (anthropic, github-copilot, google-ai-ultra, xai,
 *     radius — PiAuthProvider.ts's PI_SUBSCRIPTION_VENDOR_IDS) remain
 *     undriven: `pi /login` in a terminal is still the only path for those,
 *     and PiVendors.tsx keeps the terminal hint for them. This flag itself
 *     has no renderer consumer (grepped: only this file, EngineAuthProvider.ts's
 *     doc comments, and PiAuthProvider.ts's doc comment reference it) — it is
 *     ADR-030 capability-honesty bookkeeping, not a UI gate. The actual
 *     per-vendor UI decision in PiVendors.tsx is a hardcoded
 *     `vendorId === 'openai-codex'` check, not a read of this flag, so
 *     flipping it does NOT wrongly enable driven login for pi's other
 *     subscription vendors.
 *   - hostedMcp → SHIPPED in M4a: the hosted render_mermaid/create_mockup/
 *     show_mockup tools are bridged through pi's extension API
 *     (pi.registerTool() in pi-bridge-source.ts, calling back over
 *     PiBridgeHost's POST /hosted-tool route to PiSession.handleHostedTool),
 *     auto-allowed via permission-engine.ts's PI_AUTO_ALLOW_HOSTED_TOOLS.
 *   - sideQuestion → SHIPPED: pi has no in-session, non-persisting "ask" RPC
 *     (prompt/steer/followUp all persist to the active branch) and no
 *     equivalent of Claude's in-session `side_question` control_request, so
 *     `/btw` is answered by a TRANSCRIPT-FED EPHEMERAL pi process instead of
 *     a blank one — PiSession.askSideQuestion builds a bounded context string
 *     from THIS session's own retained `messageHistory`, spawns an isolated
 *     `pi --mode rpc --no-session` process (the same bare spawn shape
 *     model-discovery.ts uses — no bridge/subagent/hosted env, so this
 *     ephemeral gets none of the live session's tool-call gating), sends one
 *     framing prompt telling the model it is observing and must not act, and
 *     reads `get_last_assistant_text` once `agent_settled` fires. Bounded
 *     overall timeout; null on any failure (binary missing, spawn error,
 *     rejected prompt, timeout) — the UI already handles null gracefully. See
 *     askSideQuestion's own doc comment for the full mechanism and the
 *     documented fidelity limitation (visible transcript only, never pi's
 *     in-flight internal state).
 *   - fork/forkFromMessage → SHIPPED in M5c: pi's `clone`/`fork` RPCs stand in
 *     for cli.js's `--resume-session-at`/`--fork-session` flags. `fork` has no
 *     stable id ClaudeUI can match a renderer message against (a live
 *     assistant ChatMessage.id is a uuid event-mapper.ts synthesizes, never
 *     persisted), so `resolveForkAnchor`'s pi branch (session-history.ts,
 *     delegating to pi-session-list.ts's `resolvePiForkAnchor`) resolves by
 *     POSITION instead — the store's `idx` into its own `messages` array,
 *     which is the SAME sequence pi/history.ts's `convertPiSessionEntries`
 *     produces from disk. PiSession.doStart, when `forkSession`, resumes the
 *     SOURCE then (BEFORE any set_model/effort application, so configuring
 *     the fork never mutates the source) either `fork {entryId}` (drop that
 *     user entry + everything after — verified against the real binary: this
 *     ALONE already creates a new file and leaves the source untouched, no
 *     preceding `clone` needed) or, when forking the LATEST message (no
 *     later user entry to drop), `clone` alone (duplicate the active branch
 *     at its current position). Either way it adopts the resulting NEW
 *     sessionId before continuing, and skips the stored-history replay (the
 *     renderer already has the correct truncated view from the store's own
 *     optimistic seed) — mirrors ClaudeSession's identical "forks excluded"
 *     cost-seeding posture.
 *   - backgroundTasks → true since ADR-089 S2: it is the gate
 *     `handlers-core.stopTask` checks, and a host-run subagent's TaskCard has
 *     a per-agent Stop (`PiSession.stopTask`). pi also sends `isBackgrounded`
 *     and implements `backgroundTask`: a child's foreground `agent` run (the
 *     root's runs are always background) offers "Send to background".
 *   - voice → true since ADR-101: pi has no transcription of its own, so the
 *     session starts the host's on-device worker (`BaseSession.voiceStartServer`)
 *     and PiSession's `capabilities` getter ANDs `voicePackPlatformKey() !== null`
 *     (installed or not — the first press offers the download).
 *   - subagents → HOST-RUN (ADR-089, superseding M5b's in-pi extension): the
 *     bridge's own `agent` tool (pi-bridge-source.ts v9, gated on
 *     CLAUDEUI_PI_AGENT_TOOL) calls back over `/hosted-tool`, and PiSession's
 *     `PiSubagentManager` spawns one `pi --mode rpc` child per call
 *     (`PiChildRunner`) for any agent type in ClaudeUI's registry (built-ins,
 *     `~/.pi/agent/agents/*.md`, project `.pi/agents/*.md`). Every child tool
 *     call is gated by the parent session's live mode and judge, and the
 *     child streams through the SAME `session:subagent-*`/TaskCard pipeline
 *     the cross-engine dispatch target uses. pi has no NATIVE subagent
 *     concept; this is entirely a ClaudeUI construct, same posture as
 *     hostedMcp/crossEngineDispatch above.
 *   - sandbox, proxy → Claude cli.js launch-param concepts; pi has neither
 *     (see EngineCapabilities' own doc comment) — likely permanently false.
 *   - crossEngineDispatch → SHIPPED both directions: pi as a dispatch SOURCE
 *     (M4b — `dispatch_agent`, same registerTool mechanism as hostedMcp above,
 *     PiSession.handleDispatchAgent calling crossEngineDispatcher.dispatch()
 *     directly — NOT via MCP) AND pi as a dispatch TARGET (M4c —
 *     cross-engine-dispatcher.ts's engine guard accepts 'pi' as `req.engine`
 *     and routes it through `resolveAndRunPi`). The static `true` here is
 *     ANDed with the runtime `crossEngineDispatchAvailable('pi')` check at
 *     PiSession's `capabilities` getter (mirrors ClaudeSession/
 *     OpencodeSession's identical AND at session build — ADR-030/033 M4-A).
 */
export const PI_ENGINE_CAPABILITIES: EngineCapabilities = {
  voice: true,
  hostedMcp: true,
  backgroundTasks: true,
  subagents: true,
  plan: true,
  fork: true,
  forkFromMessage: true,
  steer: true,
  queue: true,
  slashCommands: true,
  skills: true,
  sideQuestion: true,
  interactiveApprovals: true,
  sandbox: false,
  proxy: false,
  autonomyModes: ['ask', 'autoEdit', 'full', 'plan'],
  auth: { canDriveLogin: true, multiAccount: false },
  crossEngineDispatch: true
}

/**
 * Derive ModelCapabilities for a pi model. pi's reasoning is TWO things that
 * must not be conflated: `thinkingLevel` is a SESSION-WIDE off/low/…/max dial
 * (`set_thinking_level`), not a per-model thinking-MODE axis like Claude's
 * adaptive/enabled/disabled — so `reasoning.thinking` is never populated here
 * (no Adaptive picker for any pi model, ever). `reasoning.effort` DOES flip
 * per-model (M2b): when the catalog's `reasoning` fact is true, the model
 * accepts `set_thinking_level`. The caller may pass `effortLevels` (derived
 * by `model-discovery.ts`'s `effortLevelsFromModel` from the catalog's
 * `thinkingLevelMap` — verified probe, 2026-07-20: the map's keys ARE
 * xhigh/max support) to expose the model's actual tiers, including xhigh/max
 * where supported; omitting it falls back to the conservative low/medium/high
 * set (back-compat for callers that haven't traced a PiModel through yet).
 * toolCalling is always true — every pi model that can be selected has tool
 * support (pi has no text-only-model concept exposed via get_available_models).
 */
export function piModelCapabilities(m?: {
  vision?: boolean
  contextWindow?: number
  maxOutput?: number
  reasoning?: boolean
  effortLevels?: EffortLevel[]
}): ModelCapabilities {
  return {
    reasoning: m?.reasoning
      ? { effort: { levels: m.effortLevels ?? ['low', 'medium', 'high'] } }
      : {},
    vision: !!m?.vision,
    toolCalling: true,
    contextWindow: m?.contextWindow ?? 200_000,
    maxOutput: m?.maxOutput ?? 8192,
    promptCaching: true
  }
}

/**
 * Convenience: compute ResolvedCapabilities for a pi session from the fuller
 * PiModel-derived shape (vision/contextWindow/maxOutput) — PiSession's own
 * call site, once connected and the model catalog is warm.
 */
export function resolvePiCapabilities(
  m?: Parameters<typeof piModelCapabilities>[0]
): ResolvedCapabilities {
  return resolveCapabilities(PI_ENGINE_CAPABILITIES, piModelCapabilities(m))
}

/**
 * Seed ResolvedCapabilities for a pi session from a discovered ModelInfo's flat
 * capability flags (renderer pre-spawn gating, before status.capabilities
 * becomes authoritative on connect). ModelInfo carries no structured
 * contextWindow/maxOutput (model-discovery.ts encodes context size into the
 * description string instead), so those fall back to piModelCapabilities'
 * defaults until PiSession resolves the full PiModel post-connect. `reasoning`
 * is likewise not a ModelInfo field — PI_META.seedCapabilities derives it from
 * ModelInfo.supportsEffort (the flag model-discovery.ts already sets per the
 * catalog's `reasoning` fact) before calling this, and passes ModelInfo's own
 * `supportedEffortLevels` through as `effortLevels` (already carrying
 * xhigh/max per model via `effortLevelsFromModel` — model-discovery.ts) so
 * the pre-spawn seed and PiSession's post-connect resolve agree.
 */
export function resolvePiCapabilitiesFromModel(
  m?: Parameters<typeof piModelCapabilities>[0]
): ResolvedCapabilities {
  return resolvePiCapabilities(m)
}

/**
 * Antigravity (`agy acp`, ADR-124). A flag is true only when its end-to-end path
 * works (ADR-030); each of the others turns true with the slice that builds it.
 *
 * - `interactiveApprovals`: agy's `session/request_permission` is a ClaudeUI
 *   card and the answer goes back as agy's allow-once or deny option.
 * - `queue`, `steer`: a prompt sent while a turn runs is held (ADR-053) and
 *   forwarded as a second `session/prompt` when one of the agent's own tool
 *   calls ends; agy folds it into the running turn at its next step.
 * - `plan` and `autonomyModes`: ClaudeUI's Plan, Ask and Auto-edit are agy's
 *   `plan`, `default` and `accept-edits` session modes. `full` is agy's own
 *   auto mode (ADR-125), offered only by a session whose agy lists it, so it is
 *   absent here and added by the session (`AntigravitySession.capabilities`).
 * - Effort is the model's `reasoning.effort` (agy's `thought_level`), applied
 *   live.
 *
 * Subagent tasks are observable, not independently stoppable. Voice and dispatch
 * additionally depend on the host platform and available targets, respectively.
 */
export const ANTIGRAVITY_ENGINE_CAPABILITIES: EngineCapabilities = {
  voice: true,
  hostedMcp: true,
  backgroundTasks: false,
  subagents: true,
  plan: true,
  fork: false,
  forkFromMessage: false,
  steer: true,
  queue: true,
  slashCommands: true,
  skills: true,
  sideQuestion: false,
  interactiveApprovals: true,
  sandbox: false,
  proxy: false,
  autonomyModes: ['plan', 'ask', 'autoEdit'],
  // true: the provider drives agy's own `agy acp --login` in the background (signIn/submitCode/
  // cancelSignIn/signInStatus, `src/core/antigravity/agy-sign-in.ts`; owner ruling 2026-12-04).
  auth: { canDriveLogin: true, multiAccount: false },
  crossEngineDispatch: true
}

/**
 * `agy`'s reasoning dial: its `thought_level` session option, separate from the model. The
 * engine-wide set, used while a model's own levels are not known (a cold catalog).
 */
export const ANTIGRAVITY_EFFORT_LEVELS: readonly EffortLevel[] = ['low', 'medium', 'high', 'xhigh']

/**
 * Model capabilities for an Antigravity model. `agy` advertises image prompts
 * (`promptCapabilities.image`) and every model it offers calls tools. The effort
 * tiers are the model's own `thought_level` values when the model catalog knows
 * them (`src/core/antigravity/model-discovery.ts`; `[]` for a model with none,
 * the orchestrators), else the engine-wide set. `contextWindow` is the size
 * `agy`'s `usage_update` reported for a Gemini model (a live session reports
 * its own); `maxOutput` is a placeholder (agy reports none).
 */
export function antigravityModelCapabilities(levels?: readonly EffortLevel[]): ModelCapabilities {
  const effort = levels ?? ANTIGRAVITY_EFFORT_LEVELS
  return {
    reasoning: effort.length > 0 ? { effort: { levels: [...effort] } } : {},
    vision: true,
    toolCalling: true,
    contextWindow: 1_048_576,
    maxOutput: 8192,
    promptCaching: false
  }
}

/**
 * ResolvedCapabilities for an Antigravity session or a pre-spawn seed: `levels` are the model's
 * thinking levels when known, omitted for the engine-wide set.
 */
export function resolveAntigravityCapabilities(
  levels?: readonly EffortLevel[]
): ResolvedCapabilities {
  return resolveCapabilities(ANTIGRAVITY_ENGINE_CAPABILITIES, antigravityModelCapabilities(levels))
}

/**
 * Seed ResolvedCapabilities for an Antigravity session from a discovered ModelInfo (renderer
 * pre-spawn gating, before the session's own report). The catalog states each model's effort
 * explicitly (`supportsEffort`, `supportedEffortLevels`); a row that states nothing, or no row,
 * seeds the engine-wide set.
 */
export function resolveAntigravityCapabilitiesFromModel(m?: {
  supportsEffort?: boolean
  supportedEffortLevels?: readonly EffortLevel[]
}): ResolvedCapabilities {
  if (m?.supportsEffort === false) return resolveAntigravityCapabilities([])
  return resolveAntigravityCapabilities(m?.supportsEffort ? m.supportedEffortLevels : undefined)
}
