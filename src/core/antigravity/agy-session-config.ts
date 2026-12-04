/**
 * What an Antigravity (`agy acp`) session's settings are called on the wire, and how ClaudeUI's
 * own vocabulary maps onto them (protocol findings, `agy` 1.5.22). Pure: no I/O.
 *
 * - Permission modes (ADR-125): ClaudeUI's `default`, `plan` and `auto` are agy's session modes
 *   `default`, `plan` and `auto`, set with `session/set_mode`. ClaudeUI's `acceptEdits` runs agy in
 *   its `default` mode: the permission gate (ADR-126) answers every call itself in the asking modes
 *   and supplies the accept-edits semantics, and agy's own `accept-edits` mode would only cost the
 *   gate its `force_ask` on the root's edits (captures 96/98: agy ignores it there). `auto` is
 *   agy's own auto mode, offered only when agy lists it (not for every account or platform);
 *   without it the session runs in `default` and reports Ask. ClaudeUI's judge never stands in for
 *   it.
 * - Model and effort: config options `model` (a bare model id, `gemini-4-neon`) and
 *   `thought_level` (`low` … `xhigh`), set with `session/set_config_option`. ClaudeUI's model value
 *   is `"<vendor>/<model>"` (`engineMeta('antigravity')`); the vendor follows the model id.
 */
import { engineMeta } from '../../shared/engine-meta'
import type { PermissionMode } from '../../shared/types'

/** How ClaudeUI starts agy for a session: the ACP server, no telemetry. */
export const AGY_ACP_ARGS: readonly string[] = ['acp', '--disable-telemetry']

/** agy's config option ids. */
export const AGY_MODEL_OPTION = 'model'
export const AGY_EFFORT_OPTION = 'thought_level'

/**
 * The sign-in provider an auth failure names (`session:auth-required`). No shared provider owns
 * it, so the row opens settings until Antigravity's sign-in exists.
 */
export const AGY_AUTH_PROVIDER_ID = 'antigravity:google'

const AGY_MODE_FOR: Record<PermissionMode, string> = {
  default: 'default',
  acceptEdits: 'default',
  plan: 'plan',
  auto: 'auto'
}

/**
 * ClaudeUI's permission mode for one of agy's session modes, read on its own (`default` is Ask);
 * null for a mode ClaudeUI never puts agy in (`accept-edits`). The session reads a report against
 * the mode it asked for first (`acceptEdits` runs as `default`).
 */
export function permissionModeForAgyMode(modeId: string): PermissionMode | null {
  for (const [mode, agyMode] of Object.entries(AGY_MODE_FOR)) {
    if (agyMode === modeId) return mode as PermissionMode
  }
  return null
}

/** How strict a ClaudeUI mode is for the gate: plan, then Ask (and anything unknown), acceptEdits, auto. */
const STRICTNESS: Record<string, number> = { plan: 3, default: 2, acceptEdits: 1, auto: 0, full: 0 }

/**
 * The stricter of two ClaudeUI modes (the first on a tie): what the permission gate decides by, so
 * the picker never shows a stricter mode than the gate enforces (R1).
 */
export function stricterPermissionMode(a: string, b: string): string {
  const rank = (mode: string): number => STRICTNESS[mode] ?? STRICTNESS.default
  return rank(b) > rank(a) ? b : a
}

/**
 * The agy session mode a ClaudeUI permission mode runs as, given the modes agy offers. `auto`
 * runs only when agy lists it; otherwise it degrades to `default` (`degraded: true`: the session
 * reports Ask, ADR-125). A mode ClaudeUI does not know runs as `default`.
 */
export function agyModeFor(
  permissionMode: string,
  availableModeIds: readonly string[]
): { modeId: string; permissionMode: PermissionMode; degraded: boolean } {
  const wanted = Object.hasOwn(AGY_MODE_FOR, permissionMode)
    ? (permissionMode as PermissionMode)
    : 'default'
  if (wanted === 'auto' && !availableModeIds.includes(AGY_MODE_FOR.auto)) {
    return { modeId: AGY_MODE_FOR.default, permissionMode: 'default', degraded: true }
  }
  return { modeId: AGY_MODE_FOR[wanted], permissionMode: wanted, degraded: false }
}

/** The vendor of an agy model id: Claude models are Anthropic's, everything else Google's. */
export function agyVendorFor(modelId: string): 'google' | 'anthropic' {
  return modelId.startsWith('claude-') ? 'anthropic' : 'google'
}

/** ClaudeUI's model value for an agy model id (`gemini-4-neon` → `google/gemini-4-neon`). */
export function agyModelValue(modelId: string): string {
  return `${agyVendorFor(modelId)}/${modelId}`
}

/** agy's model id for a ClaudeUI model value (`google/gemini-4-neon` → `gemini-4-neon`). */
export function agyModelId(modelValue: string): string {
  return engineMeta('antigravity').decodeModelValue(modelValue).modelId
}
