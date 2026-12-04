/**
 * Harnesses ClaudeUI does not run on a host at all, whatever their source
 * (ClaudeUI's copy, a System install or the environment override):
 *
 *   Antigravity on Windows  its approval hook (ADR-126) has no Windows
 *                           variant yet, so an `agy` session there would run
 *                           without ClaudeUI's permission ladder.
 *
 * The resolver refuses such a harness with this reason, detection does not
 * look for it, and it is not installable (`installable.ts`). A leaf module:
 * the resolver, detection and the installer all read it.
 */
import type { HarnessId } from '../../shared/harness-types'

export const ANTIGRAVITY_WINDOWS_REASON = 'Antigravity in ClaudeUI is not available on Windows yet'

/** Why ClaudeUI does not run `id` on `platform`, or null when it does. */
export function harnessHostRefusal(
  id: HarnessId,
  platform: string = process.platform
): string | null {
  return id === 'antigravity' && platform === 'win32' ? ANTIGRAVITY_WINDOWS_REASON : null
}
