/**
 * Can ClaudeUI install its own copy of a harness on this host (ADR-082 §4, §8)?
 *
 *   opencode     the manifest has a package for the host's platform key
 *                (`opencodePlatformKey`: Windows on arm64 runs the x64 build);
 *   pi           the manifest has a release asset for the host's platform key
 *                (`piPlatformKey`);
 *   Antigravity  the manifest has a release asset for the host's platform key
 *                (`antigravityPlatformKey`: macOS and Linux only; ClaudeUI
 *                does not run it on Windows yet, `host-support.ts`);
 *   Claude Code  never: it is bundled, not downloaded.
 *
 * The one answer the state snapshot (`HarnessStateEntry.installable`), the
 * upgrade sheet's candidates, the installer's up-front refusal and
 * `scripts/ensure-harness.mjs` share. No filesystem or network work.
 */
import type { HarnessId } from '../../shared/harness-types'
import { harnessHostRefusal } from './host-support'
import { antigravityPlatformKey, opencodePlatformKey, piPlatformKey } from './install/sources'
import { harnessManifest } from './manifests'

/**
 * Why ClaudeUI will not install `id` here, for the user (`label` names the
 * harness): the host refusal when there is one, else the platform.
 */
export function notInstallableReason(
  id: HarnessId,
  label: string,
  platform: string = process.platform
): string {
  return (
    harnessHostRefusal(id, platform) ?? `${label} cannot be installed by ClaudeUI on this platform`
  )
}

function manifestHas(id: HarnessId, key: string | null): boolean {
  return key !== null && Object.hasOwn(harnessManifest(id).platforms, key)
}

export function harnessInstallable(
  id: HarnessId,
  platform: string = process.platform,
  arch: string = process.arch
): boolean {
  if (harnessHostRefusal(id, platform) !== null) return false
  switch (id) {
    case 'claude':
      return false
    case 'opencode':
      return manifestHas(id, opencodePlatformKey(platform, arch))
    case 'pi':
      return manifestHas(id, piPlatformKey(platform, arch))
    case 'antigravity':
      return manifestHas(id, antigravityPlatformKey(platform, arch))
  }
}
