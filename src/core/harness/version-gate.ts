/**
 * Which versions of a harness ClaudeUI accepts (ADR-082 §3), from its release
 * manifest (`./manifests.ts`):
 *
 *   tested        equals the manifest's `tested`
 *   untested      floor ≤ v < ceiling and not tested; older-than-tested
 *                 versions at or above the floor are untested too
 *   too-old       below the floor
 *   incompatible  at or above the ceiling (the next major), or not a version
 *
 * The ceiling compares the release core only, so a pre-release of the next
 * major (`3.0.0-beta.1`) is incompatible rather than "just below 3.0.0". The
 * floor keeps full semver order, so a pre-release of the floor is too old.
 *
 * Pure: no filesystem, no process.
 */
import type { HarnessId } from '../../shared/harness-types'
import { harnessManifest } from './manifests'
import { HARNESS_VERSION_RE } from './selection-store'
import { compareVersions } from './store'

export type HarnessVersionClass = 'tested' | 'untested' | 'too-old' | 'incompatible'

/** `1.2.3-beta+build` → `1.2.3`. */
function releaseCore(version: string): string {
  return version.split('+')[0].split('-')[0]
}

/**
 * At or above the ceiling: a version a NEWER ClaudeUI may use. The managed
 * store is shared by every ClaudeUI build on the machine, so such a version
 * is never this build's to run as "Latest" or to garbage-collect.
 */
export function aboveCeiling(manifest: { ceiling: string }, version: string): boolean {
  return compareVersions(releaseCore(version), manifest.ceiling) >= 0
}

/** floor ≤ version < ceiling against `manifest`: what this build can run. */
export function withinRange(
  manifest: { floor: string; ceiling: string },
  version: string
): boolean {
  return (
    HARNESS_VERSION_RE.test(version) &&
    !aboveCeiling(manifest, version) &&
    compareVersions(version, manifest.floor) >= 0
  )
}

export function classifyVersion(id: HarnessId, version: string): HarnessVersionClass {
  if (!HARNESS_VERSION_RE.test(version)) return 'incompatible'
  const { tested, floor, ceiling } = harnessManifest(id)
  if (aboveCeiling({ ceiling }, version)) return 'incompatible'
  if (compareVersions(version, floor) < 0) return 'too-old'
  return compareVersions(version, tested) === 0 ? 'tested' : 'untested'
}

/** Can ClaudeUI run this version at all (tested or untested)? */
export function versionAccepted(id: HarnessId, version: string): boolean {
  const verdict = classifyVersion(id, version)
  return verdict === 'tested' || verdict === 'untested'
}

const LABELS: Record<HarnessId, string> = {
  claude: 'Claude Code',
  opencode: 'opencode',
  pi: 'pi',
  antigravity: 'Antigravity'
}

/**
 * Why a version is labelled as it is, for the user (detection, the Installed
 * page, a System fallback); undefined for `tested`. One wording everywhere, and
 * always from the manifest this build carries.
 */
export function versionReason(
  id: HarnessId,
  version: string,
  verdict: HarnessVersionClass
): string | undefined {
  const { tested, floor, ceiling } = harnessManifest(id)
  const label = LABELS[id]
  switch (verdict) {
    case 'too-old': {
      // A whole major behind (opencode 1.x on PATH under a 2.x floor) is a
      // different product line, not a stale build: say so.
      const major = (v: string): number => Number(v.split('.')[0])
      if (major(version) < major(floor)) {
        return `${label} ${version} is from the ${major(version)}.x line; ClaudeUI uses ${label} ${major(floor)}.x (${floor} or newer)`
      }
      return `${label} ${version} is older than ${floor}, the oldest ClaudeUI supports`
    }
    case 'incompatible':
      return `${label} ${version} is not supported: ClaudeUI needs a version from ${floor} up to, not including, ${ceiling}`
    case 'untested':
      return `ClaudeUI was tested with ${label} ${tested}`
    default:
      return undefined
  }
}
