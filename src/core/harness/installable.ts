/**
 * Can ClaudeUI install its own copy of a harness on this host (ADR-082 §4, §8)?
 *
 *   opencode     the manifest has a package for the host's platform key
 *                (`opencodePlatformKey`: Windows on arm64 runs the x64 build);
 *   pi           the manifest has a release asset for the host's platform key
 *                (`piPlatformKey`);
 *   Antigravity  the manifest has a release asset for the host's platform key
 *                (`antigravityPlatformKey`: macOS, Linux and Windows);
 *   Claude Code  the manifest lists the host's platform key
 *                (`claudePlatformKey`: macOS, glibc Linux, Windows; ADR-127).
 *
 * The one answer the state snapshot (`HarnessStateEntry.installable`), the
 * upgrade sheet's candidates, the installer's up-front refusal and
 * `scripts/ensure-harness.mjs` share. No filesystem or network work.
 */
import type { HarnessId } from '../../shared/harness-types'
import {
  antigravityPlatformKey,
  claudePlatformKey,
  opencodePlatformKey,
  piPlatformKey
} from './install/sources'
import { harnessManifest } from './manifests'

/** Why ClaudeUI will not install a harness here, for the user (`label` names it). */
export function notInstallableReason(label: string): string {
  return `${label} cannot be installed by ClaudeUI on this platform`
}

function manifestHas(id: HarnessId, key: string | null): boolean {
  return key !== null && Object.hasOwn(harnessManifest(id).platforms, key)
}

export function harnessInstallable(
  id: HarnessId,
  platform: string = process.platform,
  arch: string = process.arch
): boolean {
  switch (id) {
    case 'claude':
      return manifestHas(id, claudePlatformKey(platform, arch))
    case 'opencode':
      return manifestHas(id, opencodePlatformKey(platform, arch))
    case 'pi':
      return manifestHas(id, piPlatformKey(platform, arch))
    case 'antigravity':
      return manifestHas(id, antigravityPlatformKey(platform, arch))
  }
}
