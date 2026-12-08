/**
 * Pure permission-mode cycling logic shared between the renderer's Shift+Tab
 * handler and its tests. No main-process imports — safe to use from either
 * the renderer or a test runner.
 */

import type { AutonomyMode } from './model-capabilities'
import type { ClaudePermissions, EngineId, ModelInfo, PermissionMode } from './types'

export const PERMISSION_MODE_CYCLE = ['default', 'acceptEdits', 'plan', 'auto'] as const

/** Display labels for the mode-pill vocabulary (InputBox View, MobileConfigSheet). */
export const PERMISSION_MODE_LABELS: Record<PermissionMode, string> = {
  default: 'Default',
  acceptEdits: 'Accept Edits',
  plan: 'Plan',
  auto: 'Auto'
}

// ---------------------------------------------------------------------------
// AutonomyMode ↔ PermissionMode
// ---------------------------------------------------------------------------
//
// The Settings dialog speaks AutonomyMode (an outcome-shaped vocabulary shared
// across engines); sessions and `permissions.defaultMode` on disk speak
// PermissionMode. Single source of truth for both directions — the picker, the
// session store's defaultMode hydration, and the mapping test all import these.

export const AUTONOMY_TO_PERMISSION: Record<AutonomyMode, PermissionMode> = {
  plan: 'plan',
  ask: 'default',
  autoEdit: 'acceptEdits',
  full: 'auto'
}

export const PERMISSION_TO_AUTONOMY: Record<string, AutonomyMode> = {
  plan: 'plan',
  default: 'ask',
  acceptEdits: 'autoEdit',
  auto: 'full'
}

export const AUTONOMY_LABELS: Record<AutonomyMode, string> = {
  plan: 'Read-only (Plan)',
  ask: 'Ask',
  autoEdit: 'Auto-edit files',
  // "Auto mode", not "Full auto": the mode is classifier-gated, not a blanket
  // approve-everything (that would be `bypassPermissions`, which ClaudeUI has no
  // session-level equivalent for). The `full` KEY is the AutonomyMode vocabulary
  // and stays as-is; only the human-facing string changed.
  full: 'Auto mode (default)'
}

/**
 * The autonomy mode new sessions start in when the user has expressed no
 * preference — `full`, i.e. the classifier-gated `auto` PermissionMode, for
 * EVERY engine.
 *
 * This mirrors Claude Code's 2026-08-14 change making auto mode the default on
 * Pro/Max/Team, including its "pinned defaults are preserved" rule: a user who
 * had already chosen a mode keeps it (see the seeding logic in session-store),
 * and only profiles with nothing set adopt this.
 *
 * It is NOT unconditional. {@link autoModeAvailableForEngine} gates it for a
 * Claude session, by what the account can run and by Claude Code's own
 * settings-level `disableAutoMode`; a Claude session that cannot have auto falls
 * back to 'default'. An Antigravity session has auto only when agy offers it
 * (ADR-125). opencode and pi have no such gate.
 */
export const DEFAULT_AUTONOMY_MODE: AutonomyMode = 'full'

/**
 * Coerce a `permissions.defaultMode` string from settings.json into a renderer
 * PermissionMode. Anything ClaudeUI has no session-level equivalent for —
 * absent, `bypassPermissions`, a future upstream mode — reads as 'default',
 * the only mode that is never gated.
 */
export function toPermissionMode(raw: string | undefined | null): PermissionMode {
  return PERMISSION_MODE_CYCLE.includes(raw as (typeof PERMISSION_MODE_CYCLE)[number])
    ? (raw as PermissionMode)
    : 'default'
}

/**
 * Advance one step through PERMISSION_MODE_CYCLE, wrapping around. Modes
 * gated off by `gates` are skipped over (kept advancing) rather than landed
 * on. Bounded by the cycle length so that even with every gate closed the
 * loop always terminates on an allowed mode (worst case: 'default', which is
 * never gated).
 */
export function nextPermissionMode(
  current: PermissionMode,
  gates: { canPlan: boolean; autoAvailable: boolean }
): PermissionMode {
  const cycle = PERMISSION_MODE_CYCLE
  let index = cycle.indexOf(current as (typeof cycle)[number])
  // Unknown/legacy current mode — treat as 'default'.
  if (index === -1) index = cycle.indexOf('default')

  for (let step = 0; step < cycle.length; step++) {
    index = (index + 1) % cycle.length
    const candidate = cycle[index]
    if (candidate === 'plan' && !gates.canPlan) continue
    if (candidate === 'auto' && !gates.autoAvailable) continue
    return candidate
  }
  return 'default'
}

/**
 * Whether Claude's 'auto' permission mode is usable given the currently
 * known model list. Default-available posture: auto mode ships enabled by
 * default on subscription accounts, so this is a NEGATIVE gate only — it
 * returns false only when the launch-time model fetch affirmatively says no
 * Claude model supports it. Empty lists, not-yet-loaded models, and absent
 * flags (older CLIs that don't report `supportsAutoMode`) all read as
 * available. This is fed by the launch-time master-session model fetch
 * (`fetchModels()` in session.ipc.ts); the main-process init-sync broadcast
 * and the live `setPermissionMode('auto')` rejection fallback remain the
 * authoritative safety net if this pre-spawn signal turns out to be wrong.
 */
export function claudeAutoModeAvailable(
  models: Pick<ModelInfo, 'engineId' | 'supportsAutoMode'>[]
): boolean {
  const claudeModels = models.filter((m) => (m.engineId ?? 'claude') === 'claude')
  if (claudeModels.length === 0) return true
  return !claudeModels.every((m) => m.supportsAutoMode === false)
}

/**
 * Whether Claude Code's `disableAutoMode` setting is on in the user settings
 * file (`loadClaudePermissions` folds the top-level key into the nested field).
 * The one comparison behind `autoModeDisabledBySettings` (ADR-050).
 */
export function claudeAutoModeDisabled(
  permissions: Pick<ClaudePermissions, 'disableAutoMode'> | null | undefined
): boolean {
  return permissions?.disableAutoMode === 'disable'
}

/**
 * Whether Antigravity's 'auto' permission mode is usable given the cached model
 * catalog. Negative gate before spawn (matching Claude's posture): returns false
 * only when the catalog affirmatively reports `supportsAutoMode === false` on
 * every Antigravity model (i.e. `agy` did not list `auto` in `availableModes`).
 * Empty lists, cold caches, and older snapshots without the flag read as
 * available; `AgyRunner.applyMode()` remains the authoritative safety net and
 * degrades cleanly to `default` (Ask) if `agy` does not offer `auto` at spawn.
 */
export function antigravityAutoModeAvailable(
  models: Pick<ModelInfo, 'engineId' | 'supportsAutoMode'>[]
): boolean {
  const agyModels = models.filter((m) => m.engineId === 'antigravity')
  if (agyModels.length === 0) return true
  return !agyModels.every((m) => m.supportsAutoMode === false)
}

/**
 * Whether a session on the given engine may be in 'auto' permission mode. The
 * engine is part of the question: Claude's gates are Claude's, Antigravity's
 * is agy's, and a session on opencode or pi, whose auto mode is ClaudeUI's own,
 * is always allowed.
 *
 * For a Claude session, two negative gates:
 *
 * - `claudeDisabledBySettings`: Claude Code's own setting `disableAutoMode:
 *   "disable"` in its settings.json (the store's `autoModeDisabledBySettings`,
 *   ADR-050). It is cli.js's setting and cli.js refuses auto while it is set, so
 *   it binds Claude sessions and nothing else. Required, so every caller hands
 *   the setting over and this function, not the caller, decides whom it binds.
 * - The account gate: `claudeAutoModeAvailable`'s model-fetch-derived answer.
 *
 * For an Antigravity session (ADR-125): its auto mode is agy's own, which agy
 * offers only on some accounts and platforms. Once a live session has reported
 * its capabilities (`liveAutonomyModes`), that live report is authoritative
 * (`includes('full')`). Before spawn (`liveAutonomyModes` omitted), it uses
 * `antigravityAutoModeAvailable(models)` so the user's default Auto mode is
 * honoured unless the cached catalog affirmatively reports no auto support; if
 * `agy` refuses `auto` on spawn, `AgyRunner.applyMode()` degrades to Ask.
 *
 * Every site that seeds or offers a mode asks this: the mode a run starts in
 * (`bootstrapPermissionMode`), the engine switch, the Shift+Tab cycle and the
 * mobile mode picker.
 */
export function autoModeAvailableForEngine(
  engineId: EngineId | undefined,
  models: Pick<ModelInfo, 'engineId' | 'supportsAutoMode'>[],
  claudeDisabledBySettings: boolean,
  liveAutonomyModes?: readonly AutonomyMode[]
): boolean {
  const engine = engineId ?? 'claude'
  if (engine === 'antigravity') {
    if (liveAutonomyModes !== undefined) return liveAutonomyModes.includes('full')
    return antigravityAutoModeAvailable(models)
  }
  if (engine !== 'claude') return true
  return !claudeDisabledBySettings && claudeAutoModeAvailable(models)
}
