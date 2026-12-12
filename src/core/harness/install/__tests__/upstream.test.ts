/**
 * @vitest-environment node
 *
 * Upstream versions (ADR-082 §4, §6): stable only, within [floor, ceiling),
 * newest first, cached; errors answer null / [] and never throw. `fetch` is a
 * fake.
 */
import { describe, expect, it, vi } from 'vitest'
import type { HarnessId, HarnessManifest } from '../../../../shared/harness-types'
import { logger } from '../../../services/logger'
import { harnessInstallable } from '../../installable'
import { harnessManifest } from '../../manifests'
import { UPSTREAM_FAILURE_TTL_MS, UPSTREAM_TTL_MS, createUpstream } from '../upstream'
import { fakeFetch, type Route } from './fixtures'

const OPENCODE: HarnessManifest = {
  id: 'opencode',
  tested: '2.0.24',
  floor: '2.0.20',
  ceiling: '3.0.0',
  platforms: { 'linux-x64': { package: '@opencode/cli-linux-x64' } }
}
const PI: HarnessManifest = {
  id: 'pi',
  tested: '0.87.1',
  floor: '0.87.1',
  ceiling: '1.0.0',
  platforms: { 'linux-x64': { asset: 'pi-linux-x64.tar.gz' } }
}
const CLAUDE: HarnessManifest = {
  id: 'claude',
  tested: '2.1.346',
  floor: '2.1.334',
  ceiling: '3.0.0',
  platforms: { 'linux-x64': { binarySha256: 'a'.repeat(64), size: 1 } }
}
// npm's escaped form of a scoped package name.
const REGISTRY = 'https://registry.npmjs.org/@opencode%2fcli-linux-x64'
const CLAUDE_REGISTRY = 'https://registry.npmjs.org/@anthropic-ai%2fclaude-code'
const RELEASES = 'https://api.github.com/repos/earendil-works/pi/releases?per_page=100'

function upstream(routes: Record<string, Route>, now = { t: 0 }) {
  const f = fakeFetch(routes)
  const u = createUpstream({
    fetch: async () => f.fetch,
    manifest: (id: HarnessId) =>
      id === 'opencode'
        ? OPENCODE
        : id === 'pi'
          ? PI
          : id === 'claude'
            ? CLAUDE
            : harnessManifest(id),
    now: () => now.t,
    platform: 'linux',
    arch: 'x64',
    // The fixture manifests list linux-x64; the real Claude Code one may not yet.
    installable: (id: HarnessId) => id === 'claude' || harnessInstallable(id, 'linux', 'x64')
  })
  return { u, f, now }
}

const opencodeDoc = {
  body: JSON.stringify({
    versions: {
      '1.18.34': {},
      '2.0.18': {},
      '2.0.20': {},
      '2.0.24': {},
      '2.0.25': {},
      '2.0.26': { deprecated: 'broken' },
      '2.1.0-beta.1': {},
      '0.0.0-dev-20640': {},
      '3.0.0': {},
      '3.1.0': {}
    }
  })
}

function release(tag: string, extra: Record<string, unknown> = {}) {
  return {
    tag_name: tag,
    draft: false,
    prerelease: false,
    assets: [{ name: 'pi-linux-x64.tar.gz' }, { name: 'SHA256SUMS' }],
    ...extra
  }
}

describe('opencode', () => {
  it('lists stable, non-deprecated versions in [floor, ceiling), newest first', async () => {
    const { u, f } = upstream({ [REGISTRY]: opencodeDoc })
    expect(await u.latestVersion('opencode')).toBe('2.0.25')
    expect(await u.availableVersions('opencode')).toEqual(['2.0.25', '2.0.24', '2.0.20'])
    expect(await u.availableVersions('opencode', 2)).toEqual(['2.0.25', '2.0.24'])
    // One request serves every call within the hour.
    expect(f.calls).toEqual([REGISTRY])
  })

  it('asks for the abbreviated registry document', async () => {
    let accept: string | null = null
    const { u } = upstream({
      [REGISTRY]: (init) => {
        accept = new Headers(init?.headers).get('accept')
        return new Response(opencodeDoc.body)
      }
    })
    await u.latestVersion('opencode')
    expect(accept).toBe('application/vnd.npm.install-v1+json')
  })
})

describe('opencode package names', () => {
  it('reads only an @opencode/cli-* platform package (never 1.x’s opencode-<plat>)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const f = fakeFetch({})
    const u = createUpstream({
      fetch: async () => f.fetch,
      manifest: (id: HarnessId) =>
        id === 'opencode'
          ? { ...OPENCODE, platforms: { 'linux-x64': { package: 'opencode-linux-x64' } } }
          : harnessManifest(id),
      platform: 'linux',
      arch: 'x64'
    })
    expect(await u.latestVersion('opencode')).toBeNull()
    expect(f.calls).toEqual([])
    warn.mockRestore()
  })
})

describe('pi', () => {
  it('skips drafts, prereleases and releases without this host’s asset', async () => {
    const { u } = upstream({
      [RELEASES]: {
        body: JSON.stringify([
          release('v1.0.0'),
          release('v0.99.2', { prerelease: true }),
          release('v0.99.1', { draft: true }),
          release('v0.99.0', { assets: [{ name: 'SHA256SUMS' }] }),
          release('v0.98.0'),
          release('v0.87.1'),
          release('v0.86.0'),
          release('nightly')
        ])
      }
    })
    expect(await u.latestVersion('pi')).toBe('0.98.0')
    expect(await u.availableVersions('pi')).toEqual(['0.98.0', '0.87.1'])
  })
})

describe('Antigravity', () => {
  const AGY: HarnessManifest = {
    id: 'antigravity',
    tested: '1.5.22',
    floor: '1.5.22',
    ceiling: '2.0.0',
    platforms: { 'linux-x64': { asset: 'agy_cli_linux_x64.tar.gz' } }
  }
  const AGY_RELEASES =
    'https://api.github.com/repos/google-antigravity/antigravity-cli/releases?per_page=100'
  const digest = `sha256:${'a'.repeat(64)}`
  const agyRelease = (tag: string, extra: Record<string, unknown> = {}) => ({
    tag_name: tag,
    draft: false,
    prerelease: false,
    assets: [{ name: 'agy_cli_linux_x64.tar.gz', digest }],
    ...extra
  })

  function agyUpstream(routes: Record<string, Route>, platform = 'linux') {
    const f = fakeFetch(routes)
    const u = createUpstream({
      fetch: async () => f.fetch,
      manifest: (id: HarnessId) => (id === 'antigravity' ? AGY : harnessManifest(id)),
      now: () => 0,
      platform,
      arch: 'x64'
    })
    return { u, f }
  }

  it("lists bare-tag releases whose record gives this host's asset a digest", async () => {
    let agent: string | null = null
    const { u } = agyUpstream({
      [AGY_RELEASES]: (init) => {
        agent = new Headers(init?.headers).get('user-agent')
        return new Response(
          JSON.stringify([
            agyRelease('1.6.0-rc.1'),
            agyRelease('1.5.30'),
            agyRelease('1.5.29', { prerelease: true }),
            agyRelease('1.5.28', { draft: true }),
            // No digest: the installer could not check it.
            agyRelease('1.5.27', { assets: [{ name: 'agy_cli_linux_x64.tar.gz', digest: null }] }),
            // Only another build of this host.
            agyRelease('1.5.26', {
              assets: [{ name: 'agy_cli_linux_x64_musl.tar.gz', digest }]
            }),
            // A `v` tag would not be the download URL's version.
            agyRelease('v1.5.25'),
            agyRelease('1.5.22'),
            agyRelease('1.5.21'),
            agyRelease('2.0.0')
          ])
        )
      }
    })
    expect(await u.latestVersion('antigravity')).toBe('1.5.30')
    expect(await u.availableVersions('antigravity')).toEqual(['1.5.30', '1.5.22'])
    expect(agent).toBe('ClaudeUI')
  })

  it('asks nothing, and warns of nothing, where ClaudeUI cannot install it (FreeBSD)', async () => {
    const warn = vi.spyOn(logger, 'warn')
    const { u, f } = agyUpstream({ [AGY_RELEASES]: { body: '[]' } }, 'freebsd')
    expect(await u.latestVersion('antigravity')).toBeNull()
    expect(await u.availableVersions('antigravity')).toEqual([])
    expect(f.calls).toEqual([])
    expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it("says GitHub's API rate limit was reached, and answers null", async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const { u } = agyUpstream({
      [AGY_RELEASES]: { status: 403, headers: { 'x-ratelimit-remaining': '0' }, body: '{}' }
    })
    expect(await u.latestVersion('antigravity')).toBeNull()
    expect(warn).toHaveBeenCalledWith(
      'harness',
      "could not read antigravity's upstream versions: GitHub's API rate limit was reached; try again later"
    )
    warn.mockRestore()
  })
})

describe('Claude Code (ADR-127)', () => {
  const claudeDoc = (latest: unknown) => ({
    body: JSON.stringify({
      'dist-tags': { latest, next: '2.1.350', stable: '2.1.332' },
      versions: {
        '2.1.332': {},
        '2.1.334': {},
        '2.1.339': {},
        '2.1.340': { deprecated: 'pulled' },
        '2.1.346': {},
        // On `next` only: not offered until it is `latest`.
        '2.1.350': {},
        '2.1.351-dev.1': {}
      }
    })
  })

  it("lists npm's versions in range up to its latest dist-tag, newest first", async () => {
    const { u, f } = upstream({ [CLAUDE_REGISTRY]: claudeDoc('2.1.346') })
    expect(await u.latestVersion('claude')).toBe('2.1.346')
    expect(await u.availableVersions('claude')).toEqual(['2.1.346', '2.1.339', '2.1.334'])
    expect(f.calls).toEqual([CLAUDE_REGISTRY])
  })

  it('answers null, with a warning, when npm names no latest', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const { u } = upstream({ [CLAUDE_REGISTRY]: claudeDoc(undefined) })
    expect(await u.latestVersion('claude')).toBeNull()
    expect(warn.mock.calls[0]?.[1]).toMatch(/has no latest version/)
    warn.mockRestore()
  })

  it('asks nothing where ClaudeUI cannot install it', async () => {
    const f = fakeFetch({})
    const u = createUpstream({
      fetch: async () => f.fetch,
      manifest: () => CLAUDE,
      platform: 'freebsd',
      arch: 'x64'
    })
    expect(await u.latestVersion('claude')).toBeNull()
    expect(f.calls).toEqual([])
  })
})

describe('caching and failures', () => {
  it('refreshes after an hour', async () => {
    const { u, f, now } = upstream({ [REGISTRY]: opencodeDoc })
    await u.latestVersion('opencode')
    now.t += UPSTREAM_TTL_MS - 1
    await u.latestVersion('opencode')
    expect(f.calls).toHaveLength(1)
    now.t += 1
    await u.latestVersion('opencode')
    expect(f.calls).toHaveLength(2)
  })

  it('a caller may ask for a younger answer (Check now), which also refreshes the cache', async () => {
    const { u, f, now } = upstream({ [REGISTRY]: opencodeDoc })
    await u.latestVersion('opencode')
    now.t += 30_000
    await u.latestVersion('opencode', { maxAgeMs: 60_000 })
    expect(f.calls).toHaveLength(1)
    now.t += 30_000
    await u.latestVersion('opencode', { maxAgeMs: 60_000 })
    expect(f.calls).toHaveLength(2)
    // The fresh answer serves later callers for the usual hour.
    now.t += UPSTREAM_TTL_MS - 1
    await u.latestVersion('opencode')
    expect(f.calls).toHaveLength(2)
  })

  it('shares one request between concurrent calls', async () => {
    const { u, f } = upstream({ [REGISTRY]: opencodeDoc })
    await Promise.all([u.latestVersion('opencode'), u.availableVersions('opencode')])
    expect(f.calls).toHaveLength(1)
  })

  it('answers null on an error, logs why, and retries after five minutes', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { u, f, now } = upstream({ [REGISTRY]: { status: 503, body: 'down' } })
    expect(await u.latestVersion('opencode')).toBeNull()
    expect(await u.availableVersions('opencode')).toEqual([])
    expect(f.calls).toHaveLength(1)
    now.t += UPSTREAM_FAILURE_TTL_MS
    f.routes.set(REGISTRY, opencodeDoc)
    expect(await u.latestVersion('opencode')).toBe('2.0.25')
    warn.mockRestore()
  })

  it('never throws on a malformed answer', async () => {
    const { u } = upstream({ [REGISTRY]: { body: '[]' }, [RELEASES]: { body: '{}' } })
    await expect(u.latestVersion('opencode')).resolves.toBeNull()
    await expect(u.latestVersion('pi')).resolves.toBeNull()
  })
})
