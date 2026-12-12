/**
 * What upstream has released (ADR-082 §4, §6), for "Latest" and the version
 * dropdown:
 *
 *   opencode  the npm registry's abbreviated document of this host's platform
 *             package (`@opencode/cli-<os>-<arch>`), so every version listed has a
 *             binary for this host; deprecated versions are skipped
 *   pi        GitHub's release list for `earendil-works/pi` (the newest 100),
 *             not drafts or prereleases, and only releases that carry this
 *             host's asset and `SHA256SUMS`
 *   Antigravity  GitHub's release list for `google-antigravity/antigravity-cli`
 *             (the newest 100; tags are bare versions), not drafts or
 *             prereleases, and only releases whose API record gives this
 *             host's asset a SHA-256 digest (the installer's publisher check)
 *   Claude Code  the npm registry's abbreviated document of
 *             `@anthropic-ai/claude-code` (ADR-127): its `latest` dist-tag is
 *             the newest offered (a version only on `next` is not), and its
 *             non-deprecated versions up to that are the list; the binaries
 *             themselves come from `downloads.claude.ai`
 *
 * A harness ClaudeUI cannot install on this host (`harnessInstallable`) is
 * answered with nothing at once: no request, no warning.
 *
 * Only stable versions (`x.y.z`) at or above the floor and below the ceiling
 * are listed, newest first. Answers are cached in memory for an hour, and a
 * failure for five minutes; a caller may ask for a younger answer (`maxAgeMs`). Errors are logged and answered with null or an
 * empty list; nothing here throws.
 */
import type { HarnessId, HarnessManifest } from '../../../shared/harness-types'
import { logger } from '../../services/logger'
import { pickNetFetch } from '../../services/net-fetch'
import { harnessInstallable } from '../installable'
import { harnessManifest } from '../manifests'
import { compareVersions } from '../store'
import {
  GITHUB_API,
  GITHUB_API_HEADERS,
  GITHUB_RATE_LIMIT_REASON,
  NPM_REGISTRY,
  fetchJson,
  isGithubRateLimit
} from './download'
import {
  ANTIGRAVITY_REPO,
  CLAUDE_NPM_PACKAGE,
  OPENCODE_PLATFORM_PACKAGE,
  antigravityPlatformKey,
  npmPackageUrl,
  opencodePlatformKey,
  piPlatformKey,
  releaseAssetDigest
} from './sources'

export const UPSTREAM_TTL_MS = 60 * 60 * 1000
export const UPSTREAM_FAILURE_TTL_MS = 5 * 60 * 1000
const MAX_METADATA_BYTES = 64 * 1024 * 1024

const STABLE = /^\d+\.\d+\.\d+$/

export interface UpstreamDeps {
  fetch?: () => Promise<typeof fetch>
  manifest?: (id: HarnessId) => HarnessManifest
  now?: () => number
  platform?: string
  arch?: string
  /** Can ClaudeUI install `id` here (default: `harnessInstallable` for `platform`/`arch`)? */
  installable?: (id: HarnessId) => boolean
}

export interface UpstreamReadOptions {
  /**
   * Accept a cached answer only when it is younger than this (and than the
   * usual TTLs). The update checker's "Check now" passes a minute, so a user
   * check reaches upstream without letting repeated clicks hammer it.
   */
  maxAgeMs?: number
}

export interface Upstream {
  /** The newest installable version, or null when it cannot be told. */
  latestVersion(id: HarnessId, opts?: UpstreamReadOptions): Promise<string | null>
  /** Installable versions, newest first, at most `limit`. */
  availableVersions(id: HarnessId, limit?: number): Promise<string[]>
}

function inRange(manifest: HarnessManifest, version: string): boolean {
  return (
    STABLE.test(version) &&
    compareVersions(version, manifest.floor) >= 0 &&
    compareVersions(version, manifest.ceiling) < 0
  )
}

function newestFirst(manifest: HarnessManifest, versions: Iterable<string>): string[] {
  return [...new Set(versions)]
    .filter((v) => inRange(manifest, v))
    .sort((a, b) => compareVersions(b, a))
}

export function createUpstream(deps: UpstreamDeps = {}): Upstream {
  const getFetch = deps.fetch ?? (() => pickNetFetch())
  const manifestOf = deps.manifest ?? harnessManifest
  const now = deps.now ?? Date.now
  const platform = deps.platform ?? process.platform
  const arch = deps.arch ?? process.arch
  const installable =
    deps.installable ?? ((id: HarnessId) => harnessInstallable(id, platform, arch))

  const cache = new Map<HarnessId, { at: number; versions: string[] | null }>()
  const inflight = new Map<HarnessId, Promise<string[] | null>>()

  /** An npm package's abbreviated document: its non-deprecated versions and dist-tags. */
  async function npmVersions(
    pkg: string
  ): Promise<{ versions: string[]; tags: Record<string, unknown> }> {
    const doc = await fetchJson(npmPackageUrl(pkg), {
      fetch: await getFetch(),
      policy: NPM_REGISTRY,
      headers: { Accept: 'application/vnd.npm.install-v1+json' },
      maxBytes: MAX_METADATA_BYTES
    })
    const { versions, 'dist-tags': tags } = (doc ?? {}) as {
      versions?: unknown
      'dist-tags'?: unknown
    }
    if (!versions || typeof versions !== 'object') throw new Error(`${pkg} lists no versions`)
    return {
      versions: Object.entries(versions as Record<string, unknown>)
        .filter(([, meta]) => !(meta as { deprecated?: unknown } | null)?.deprecated)
        .map(([version]) => version),
      tags: tags && typeof tags === 'object' ? (tags as Record<string, unknown>) : {}
    }
  }

  async function opencodeVersions(manifest: HarnessManifest): Promise<string[]> {
    const key = opencodePlatformKey(platform, arch)
    const pkg =
      key && Object.hasOwn(manifest.platforms, key) ? manifest.platforms[key].package : null
    if (typeof pkg !== 'string' || !OPENCODE_PLATFORM_PACKAGE.test(pkg))
      throw new Error(`no opencode package for ${platform}-${arch}`)
    return (await npmVersions(pkg)).versions
  }

  /** Up to npm's `latest`: a version published ahead of it (only on `next`) is not offered. */
  async function claudeVersions(): Promise<string[]> {
    const { versions, tags } = await npmVersions(CLAUDE_NPM_PACKAGE)
    const latest = tags.latest
    if (typeof latest !== 'string' || !STABLE.test(latest)) {
      throw new Error(`${CLAUDE_NPM_PACKAGE} has no latest version`)
    }
    return versions.filter((v) => STABLE.test(v) && compareVersions(v, latest) <= 0)
  }

  /** A GitHub repository's newest 100 releases, without drafts and prereleases. */
  async function githubReleases(repo: string): Promise<Array<Record<string, unknown>>> {
    let releases: unknown
    try {
      releases = await fetchJson(`https://api.github.com/repos/${repo}/releases?per_page=100`, {
        fetch: await getFetch(),
        policy: GITHUB_API,
        headers: { ...GITHUB_API_HEADERS },
        maxBytes: MAX_METADATA_BYTES
      })
    } catch (err) {
      if (isGithubRateLimit(err)) throw new Error(GITHUB_RATE_LIMIT_REASON, { cause: err })
      throw err
    }
    if (!Array.isArray(releases)) throw new Error('the GitHub release list is not a list')
    return (releases as Array<Record<string, unknown> | null>).filter(
      (r): r is Record<string, unknown> => !!r && r.draft === false && r.prerelease === false
    )
  }

  async function piVersions(manifest: HarnessManifest): Promise<string[]> {
    const key = piPlatformKey(platform, arch)
    const asset = Object.hasOwn(manifest.platforms, key) ? manifest.platforms[key].asset : null
    if (typeof asset !== 'string') throw new Error(`no pi asset for ${key}`)
    const versions: string[] = []
    for (const r of await githubReleases('earendil-works/pi')) {
      const tag = r.tag_name
      if (typeof tag !== 'string' || !tag.startsWith('v')) continue
      const names = Array.isArray(r.assets)
        ? (r.assets as Array<{ name?: unknown } | null>).map((a) => a?.name)
        : []
      if (names.includes(asset) && names.includes('SHA256SUMS')) versions.push(tag.slice(1))
    }
    return versions
  }

  async function antigravityVersions(manifest: HarnessManifest): Promise<string[]> {
    const key = antigravityPlatformKey(platform, arch)
    const asset =
      key && Object.hasOwn(manifest.platforms, key) ? manifest.platforms[key].asset : null
    if (typeof asset !== 'string') throw new Error(`no Antigravity asset for ${platform}-${arch}`)
    const versions: string[] = []
    for (const r of await githubReleases(ANTIGRAVITY_REPO)) {
      // The tag is the bare version, and it is what the download URL names.
      const tag = r.tag_name
      if (typeof tag !== 'string' || !STABLE.test(tag)) continue
      if (releaseAssetDigest(r, asset)) versions.push(tag)
    }
    return versions
  }

  async function load(id: HarnessId): Promise<string[] | null> {
    // Nothing to offer, so nothing to ask (or to warn about) on this host.
    if (!installable(id)) return []
    const manifest = manifestOf(id)
    try {
      if (id === 'opencode') return newestFirst(manifest, await opencodeVersions(manifest))
      if (id === 'pi') return newestFirst(manifest, await piVersions(manifest))
      if (id === 'antigravity') return newestFirst(manifest, await antigravityVersions(manifest))
      if (id === 'claude') return newestFirst(manifest, await claudeVersions())
      return []
    } catch (err) {
      logger.warn(
        'harness',
        `could not read ${id}'s upstream versions: ${err instanceof Error ? err.message : String(err)}`
      )
      return null
    }
  }

  function versions(id: HarnessId, maxAgeMs = Infinity): Promise<string[] | null> {
    const hit = cache.get(id)
    if (hit) {
      const ttl = Math.min(
        hit.versions === null ? UPSTREAM_FAILURE_TTL_MS : UPSTREAM_TTL_MS,
        maxAgeMs
      )
      if (now() - hit.at < ttl) return Promise.resolve(hit.versions)
    }
    const pending = inflight.get(id)
    if (pending) return pending
    const next = load(id).then((result) => {
      cache.set(id, { at: now(), versions: result })
      inflight.delete(id)
      return result
    })
    inflight.set(id, next)
    return next
  }

  return {
    async latestVersion(id, opts) {
      return (await versions(id, opts?.maxAgeMs))?.[0] ?? null
    },
    async availableVersions(id, limit = 20) {
      return ((await versions(id)) ?? []).slice(0, Math.max(0, limit))
    }
  }
}

const defaultUpstream = createUpstream()

/** The newest installable upstream version of `id`, or null. Never throws. */
export function latestVersion(id: HarnessId, opts?: UpstreamReadOptions): Promise<string | null> {
  return defaultUpstream.latestVersion(id, opts)
}

/** Installable upstream versions of `id`, newest first. Never throws. */
export function availableVersions(id: HarnessId, limit?: number): Promise<string[]> {
  return defaultUpstream.availableVersions(id, limit)
}
