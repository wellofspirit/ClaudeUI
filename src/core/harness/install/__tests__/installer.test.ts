/**
 * @vitest-environment node
 *
 * The managed harness installer end to end (ADR-082 §4), against a fake
 * `fetch` serving archives built in the test, a fake `--version` probe, and a
 * temp store (`CLAUDEUI_HARNESS_STORE`). The manifests are the real ones with
 * this host's digests replaced by the fixtures', so the reviewed-digest
 * checks run exactly as in production.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { HarnessId, HarnessLaunch, HarnessManifest } from '../../../../shared/harness-types'
import { setHostPaths } from '../../../host'
import type { ProbeResult } from '../../detect/probe'
import { harnessManifest } from '../../manifests'
import { invalidateHarness, resolveHarness } from '../../resolve'
import { harnessesConfigPath } from '../../selection-store'
import { HARNESS_STORE_ENV, LAST_USED_FILE, readInstallRecord } from '../../store'
import { createInstaller, type InstallerDeps, type InstallProgress } from '../installer'
import { verifyCodeSignature, type CodesignOptions, type CodesignResult } from '../macos-codesign'
import { ClaudeCannotRunError, type PatchRecord } from '../claude-patch'
import {
  ANTHROPIC_TEAM_ID,
  ANTIGRAVITY_TEAM_ID,
  CLAUDE_RELEASES,
  antigravityPlatformKey,
  claudePlatformKey,
  npmPackageUrl,
  opencodePlatformKey,
  piPlatformKey,
  releaseAssetDigest
} from '../sources'
import { STAGING_DIR, TRASH_DIR, commitStaging } from '../store-writer'
import {
  fakeFetch,
  hangingBody,
  sha256,
  sha512b64,
  tarEntry,
  tgz,
  zip,
  type FakeFetch
} from './fixtures'

const WIN = process.platform === 'win32'
const exe = (base: string): string => (WIN ? `${base}.exe` : base)

let tmp: string
let store: string
let savedStore: string | undefined

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-install-'))
  store = path.join(tmp, 'store')
  savedStore = process.env[HARNESS_STORE_ENV]
  process.env[HARNESS_STORE_ENV] = store
  // An app root with no vendored harnesses, so the resolver's fallback is empty.
  setHostPaths({ getAppPath: () => path.join(tmp, 'app') })
  fs.rmSync(harnessesConfigPath(), { force: true })
  invalidateHarness()
})

afterEach(() => {
  setHostPaths(null)
  if (savedStore === undefined) delete process.env[HARNESS_STORE_ENV]
  else process.env[HARNESS_STORE_ENV] = savedStore
  fs.rmSync(harnessesConfigPath(), { force: true })
  fs.rmSync(tmp, { recursive: true, force: true })
  invalidateHarness()
})

/** The next patch release after `version`: in range, not tested. */
function untested(version: string): string {
  const [major, minor, patch] = version.split('.').map(Number)
  return `${major}.${minor}.${patch + 7}`
}

function okProbe(version: string): { calls: HarnessLaunch[]; probe: InstallerDeps['probe'] } {
  const calls: HarnessLaunch[] = []
  return {
    calls,
    probe: async (_id, launch): Promise<ProbeResult> => {
      calls.push(launch)
      return { status: 'ok', version }
    }
  }
}

/** The store's directories other than `.staging`/`.trash`, and what those two hold. */
function storeState(): { versions: string[]; staging: string[]; trash: string[] } {
  const list = (dir: string): string[] => {
    try {
      return fs.readdirSync(dir).sort()
    } catch {
      return []
    }
  }
  const versions: string[] = []
  for (const id of list(store)) {
    if (id === STAGING_DIR || id === TRASH_DIR) continue
    for (const v of list(path.join(store, id))) versions.push(`${id}/${v}`)
  }
  return {
    versions,
    staging: list(path.join(store, STAGING_DIR)),
    trash: list(path.join(store, TRASH_DIR))
  }
}

function withPlatforms(id: HarnessId, platforms: HarnessManifest['platforms']): HarnessManifest {
  return { ...harnessManifest(id), platforms }
}

// ── opencode ──────────────────────────────────────────────────────────────────

const OC_KEY = opencodePlatformKey(process.platform, process.arch)
const OC_PKG = OC_KEY ? (harnessManifest('opencode').platforms[OC_KEY]?.package as string) : ''
const OC_TESTED = harnessManifest('opencode').tested

interface OpencodeFixture {
  f: FakeFetch
  manifest: HarnessManifest
  bin: Buffer
  tarball: Buffer
  tarballUrl: string
}

function opencodeFixture(
  version: string,
  opts: { reviewedIntegrity?: string; reviewedBinary?: string; npmIntegrity?: string } = {}
): OpencodeFixture {
  const bin = Buffer.from(`opencode ${version} binary`)
  const tarball = tgz([
    tarEntry('package/package.json', '{}'),
    tarEntry(`package/bin/${exe('opencode')}`, bin, { mode: 0o755 })
  ])
  const integrity = `sha512-${sha512b64(tarball)}`
  // npm's layout for a scoped package: `/@opencode/cli-<plat>/-/cli-<plat>-<version>.tgz`.
  const tarballUrl = `https://registry.npmjs.org/${OC_PKG}/-/${OC_PKG.split('/')[1]}-${version}.tgz`
  const f = fakeFetch({
    [`${npmPackageUrl(OC_PKG)}/${version}`]: {
      body: JSON.stringify({
        dist: { tarball: tarballUrl, integrity: opts.npmIntegrity ?? integrity }
      })
    },
    [tarballUrl]: { body: tarball }
  })
  const manifest = withPlatforms('opencode', {
    [OC_KEY as string]: {
      package: OC_PKG,
      integrity: opts.reviewedIntegrity ?? integrity,
      binarySha256: opts.reviewedBinary ?? sha256(bin)
    }
  })
  return { f, manifest, bin, tarball, tarballUrl }
}

/**
 * A signature check no test expects to run: a test that reaches it (an
 * Antigravity version that is not the pin) passes its own.
 */
const unexpectedCodesign: NonNullable<InstallerDeps['verifyCodeSignature']> = async () => ({
  status: 'refused',
  reason: 'unexpected signature check'
})

function installerForAny(
  fixture: { f: FakeFetch; manifest: HarnessManifest },
  version: string,
  extra: Partial<InstallerDeps> = {}
): ReturnType<typeof createInstaller> {
  return createInstaller({
    fetch: async () => fixture.f.fetch,
    manifest: (id) => (id === fixture.manifest.id ? fixture.manifest : harnessManifest(id)),
    probe: okProbe(version).probe,
    invalidate: () => {},
    verifyCodeSignature: unexpectedCodesign,
    ...extra
  })
}

const installerFor = installerForAny

describe.skipIf(!OC_KEY)('opencode', () => {
  it('installs the tested version as reviewed, in the resolver layout, with install.json', async () => {
    const fx = opencodeFixture(OC_TESTED)
    const probe = okProbe(OC_TESTED)
    const invalidated: HarnessId[] = []
    const installer = installerFor(fx, OC_TESTED, {
      probe: probe.probe,
      invalidate: (id) => invalidated.push(id)
    })
    const result = await installer.installHarness('opencode', 'tested')
    expect(result).toEqual({
      status: 'installed',
      id: 'opencode',
      version: OC_TESTED,
      verified: 'reviewed'
    })

    const dir = path.join(store, 'opencode', OC_TESTED)
    expect(fs.readdirSync(dir).sort()).toEqual([exe('opencode'), 'install.json'].sort())
    expect(fs.readFileSync(path.join(dir, exe('opencode')))).toEqual(fx.bin)
    expect(readInstallRecord('opencode', OC_TESTED)).toMatchObject({ verified: 'reviewed' })
    expect(storeState()).toEqual({
      versions: [`opencode/${OC_TESTED}`],
      staging: [],
      trash: []
    })
    // `--version` was asked of the staged binary, before it was published.
    expect(probe.calls).toHaveLength(1)
    expect(probe.calls[0].command).toContain(STAGING_DIR)
    expect(invalidated).toEqual(['opencode'])
  })

  it('installs another version as publisher-verified (npm integrity only)', async () => {
    const version = untested(OC_TESTED)
    // The reviewed digests are for some other build; they do not apply.
    const fx = opencodeFixture(version, {
      reviewedIntegrity: 'sha512-AAAA',
      reviewedBinary: 'b'.repeat(64)
    })
    const result = await installerFor(fx, version).installHarness('opencode', version)
    expect(result).toEqual({ status: 'installed', id: 'opencode', version, verified: 'publisher' })
  })

  it.each([
    [
      'the reviewed tarball integrity',
      { reviewedIntegrity: 'sha512-AAAA' },
      /does not match the reviewed sha512-AAAA/
    ],
    [
      'the reviewed binary SHA-256',
      { reviewedBinary: 'b'.repeat(64) },
      /binary SHA-256 \w+ does not match the reviewed b{64}/
    ],
    ["npm's integrity", { npmIntegrity: 'sha512-BBBB' }, /does not match npm's sha512-BBBB/]
  ])('fails when %s does not match, leaving nothing behind', async (_label, opts, reason) => {
    const fx = opencodeFixture(OC_TESTED, opts)
    const result = await installerFor(fx, OC_TESTED).installHarness('opencode', 'tested')
    expect(result.status).toBe('failed')
    expect(result.status === 'failed' && result.reason).toMatch(reason)
    expect(storeState()).toEqual({ versions: [], staging: [], trash: [] })
  })

  it('refuses a tarball URL off the registry', async () => {
    const fx = opencodeFixture(OC_TESTED)
    fx.f.routes.set(`${npmPackageUrl(OC_PKG)}/${OC_TESTED}`, {
      body: JSON.stringify({ dist: { tarball: 'https://evil.test/x.tgz', integrity: 'sha512-A' } })
    })
    const result = await installerFor(fx, OC_TESTED).installHarness('opencode', 'tested')
    expect(result.status === 'failed' && result.reason).toMatch(
      /outside https:\/\/registry\.npmjs\.org/
    )
    expect(fx.f.calls).not.toContain('https://evil.test/x.tgz')
  })

  it('refuses a platform package that is not @opencode/cli-* (1.x names too) without a request', async () => {
    for (const pkg of ['opencode-darwin-arm64', '@evil/cli-darwin-arm64', '@opencode/cli']) {
      const fx = opencodeFixture(OC_TESTED)
      const entry = fx.manifest.platforms[OC_KEY as string]
      fx.manifest.platforms[OC_KEY as string] = { ...entry, package: pkg }
      const result = await installerFor(fx, OC_TESTED).installHarness('opencode', 'tested')
      expect(result.status === 'failed' && result.reason).toMatch(/opencode has no release for/)
      expect(fx.f.calls).toEqual([])
    }
  })

  it('fails when --version reports another version, or does not run', async () => {
    const fx = opencodeFixture(OC_TESTED)
    const wrong = await installerFor(fx, OC_TESTED, {
      probe: async () => ({ status: 'ok', version: '1.0.0' })
    }).installHarness('opencode', 'tested')
    expect(wrong.status === 'failed' && wrong.reason).toBe(
      `the downloaded opencode reports version 1.0.0, expected ${OC_TESTED}`
    )
    const broken = await installerFor(fx, OC_TESTED, {
      probe: async () => ({ status: 'failed', reason: 'could not start: EACCES' })
    }).installHarness('opencode', 'tested')
    expect(broken.status === 'failed' && broken.reason).toMatch(
      /did not run: could not start: EACCES/
    )
    expect(storeState()).toEqual({ versions: [], staging: [], trash: [] })
  })

  it('fails when the download is over the cap', async () => {
    const fx = opencodeFixture(OC_TESTED)
    const result = await installerFor(fx, OC_TESTED, { maxDownloadBytes: 64 }).installHarness(
      'opencode',
      'tested'
    )
    expect(result.status === 'failed' && result.reason).toMatch(/over the 64 byte limit/)
    expect(storeState()).toEqual({ versions: [], staging: [], trash: [] })
  })

  it('refuses versions outside [floor, ceiling) and non-versions without a request', async () => {
    const fx = opencodeFixture(OC_TESTED)
    const installer = installerFor(fx, OC_TESTED)
    const m = harnessManifest('opencode')
    for (const [version, reason] of [
      [m.ceiling, /not supported/],
      [`${m.ceiling.split('.')[0]}.0.0-beta.1`, /not supported/],
      ['0.0.1', /older than/],
      ['../../x', /not a version/]
    ] as const) {
      const result = await installer.installHarness('opencode', version)
      expect(result.status === 'failed' && result.reason).toMatch(reason)
    }
    expect(fx.f.calls).toEqual([])
  })

  it('installs `latest` as the upstream version it names', async () => {
    const version = untested(OC_TESTED)
    const fx = opencodeFixture(version)
    const result = await installerFor(fx, version, {
      latestVersion: async () => version
    }).installHarness('opencode', 'latest')
    expect(result).toMatchObject({ status: 'installed', version, verified: 'publisher' })
    const none = await installerFor(fx, version, {
      latestVersion: async () => null
    }).installHarness('opencode', 'latest')
    expect(none.status === 'failed' && none.reason).toBe(
      'Could not find the latest opencode release'
    )
  })

  it('reports each phase, and download progress', async () => {
    const fx = opencodeFixture(OC_TESTED)
    const installer = installerFor(fx, OC_TESTED)
    const seen: InstallProgress[] = []
    installer.onInstallProgress((p) => seen.push(p))
    await installer.installHarness('opencode', 'tested')
    const phases = seen.map((p) => p.phase).filter((p, i, all) => all[i - 1] !== p)
    expect(phases).toEqual([
      'resolving',
      'downloading',
      'verifying',
      'extracting',
      'verifying',
      'checking',
      'done'
    ])
    expect(Math.max(...seen.map((p) => p.receivedBytes ?? 0))).toBeGreaterThan(0)
    expect(installer.activeInstalls()).toEqual([])
  })

  it('satisfies an already valid install without downloading', async () => {
    const fx = opencodeFixture(OC_TESTED)
    await installerFor(fx, OC_TESTED).installHarness('opencode', 'tested')
    const calls = fx.f.calls.length
    const again = await installerFor(fx, OC_TESTED).installHarness('opencode', 'tested')
    expect(again).toEqual({
      status: 'installed',
      id: 'opencode',
      version: OC_TESTED,
      verified: 'reviewed'
    })
    expect(fx.f.calls.length).toBe(calls)
  })

  it('moves an invalid version directory aside and installs in its place', async () => {
    const dir = path.join(store, 'opencode', OC_TESTED)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'leftover'), 'partial')
    const fx = opencodeFixture(OC_TESTED)
    const result = await installerFor(fx, OC_TESTED).installHarness('opencode', 'tested')
    expect(result.status).toBe('installed')
    expect(fs.existsSync(path.join(dir, 'leftover'))).toBe(false)
    expect(readInstallRecord('opencode', OC_TESTED)).not.toBeNull()
    expect(storeState().trash).toEqual([])
  })

  it('shares one download between concurrent requests for the same version', async () => {
    const fx = opencodeFixture(OC_TESTED)
    const installer = installerFor(fx, OC_TESTED)
    const [a, b] = await Promise.all([
      installer.installHarness('opencode', 'tested'),
      installer.installHarness('opencode', OC_TESTED)
    ])
    expect(a).toEqual(b)
    expect(a.status).toBe('installed')
    expect(fx.f.calls.filter((u) => u.endsWith('.tgz'))).toHaveLength(1)
  })

  it('cancels on abort and removes its staging area', async () => {
    const fx = opencodeFixture(OC_TESTED)
    const controller = new AbortController()
    // Abort once the first bytes are in the staging area.
    fx.f.routes.set(
      fx.tarballUrl,
      hangingBody(fx.tarball.subarray(0, 10), () => setTimeout(() => controller.abort(), 10))
    )
    const installer = installerFor(fx, OC_TESTED)
    const result = await installer.installHarness('opencode', 'tested', {
      signal: controller.signal
    })
    expect(result).toEqual({
      status: 'failed',
      id: 'opencode',
      version: OC_TESTED,
      reason: 'The install was cancelled'
    })
    await vi.waitFor(() => expect(installer.activeInstalls()).toEqual([]))
    expect(storeState()).toEqual({ versions: [], staging: [], trash: [] })
  })

  it('keeps a shared install running while one caller without a signal still waits', async () => {
    const fx = opencodeFixture(OC_TESTED)
    const controller = new AbortController()
    const installer = installerFor(fx, OC_TESTED)
    const cancelledCall = installer.installHarness('opencode', 'tested', {
      signal: controller.signal
    })
    const patientCall = installer.installHarness('opencode', 'tested')
    controller.abort()
    expect(await cancelledCall).toMatchObject({
      status: 'failed',
      reason: 'The install was cancelled'
    })
    expect(await patientCall).toMatchObject({ status: 'installed', verified: 'reviewed' })
  })

  it('is what the resolver runs afterwards for a managed/tested selection', async () => {
    const fx = opencodeFixture(OC_TESTED)
    // The real invalidation, as in the app.
    const installer = installerFor(fx, OC_TESTED, { invalidate: (id) => invalidateHarness(id) })
    // Nothing is bundled (ADR-082 §8): before the install, nothing runs.
    expect(resolveHarness('opencode').path).toBeNull()
    await installer.installHarness('opencode', 'tested')
    const dir = path.join(store, 'opencode', OC_TESTED)
    expect(resolveHarness('opencode')).toMatchObject({
      source: 'managed',
      version: OC_TESTED,
      path: path.join(dir, exe('opencode'))
    })
    // The resolution touched `last-used` for retention.
    expect(fs.existsSync(path.join(dir, LAST_USED_FILE))).toBe(true)
  })
})

// ── pi ────────────────────────────────────────────────────────────────────────

const PI_KEY = piPlatformKey(process.platform, process.arch)
const PI_TESTED = harnessManifest('pi').tested
const piBase = (v: string): string => `https://github.com/earendil-works/pi/releases/download/v${v}`
const cdn = (name: string): string =>
  `https://release-assets.githubusercontent.com/github-production-release-asset/1/${name}?sig=s`

function piFixture(
  version: string,
  opts: {
    kind?: 'zip' | 'tar.gz'
    archive?: Buffer
    reviewed?: string
    sums?: string
    redirectHost?: string
  } = {}
): { f: FakeFetch; manifest: HarnessManifest } {
  const kind = opts.kind ?? 'zip'
  const asset = `pi-test-x64.${kind}`
  const archive =
    opts.archive ??
    (kind === 'zip'
      ? zip([
          { name: exe('pi'), body: 'pi binary', unixMode: 0o100755 },
          { name: 'theme/dark.json', body: '{}' },
          { name: 'package.json', body: '{}' }
        ])
      : tgz([
          tarEntry('pi/', '', { type: '5', mode: 0o755 }),
          tarEntry(`pi/${exe('pi')}`, 'pi binary', { mode: 0o755 }),
          tarEntry('pi/theme/dark.json', '{}')
        ]))
  const digest = sha256(archive)
  const cdnHost = opts.redirectHost ?? 'https://release-assets.githubusercontent.com'
  const assetCdn = `${cdnHost}/github-production-release-asset/1/${asset}?sig=s`
  const f = fakeFetch({
    [`${piBase(version)}/SHA256SUMS`]: { redirect: cdn('SHA256SUMS') },
    [cdn('SHA256SUMS')]: {
      body: opts.sums ?? `${'0'.repeat(64)}  pi-other.zip\n${digest}  ${asset}\n`
    },
    [`${piBase(version)}/${asset}`]: { redirect: assetCdn },
    [assetCdn]: { body: archive }
  })
  const manifest = withPlatforms('pi', {
    [PI_KEY]: { asset, archiveSha256: opts.reviewed ?? digest }
  })
  return { f, manifest }
}

describe('pi', () => {
  it.each(['zip', 'tar.gz'] as const)(
    'installs the tested version from a %s as reviewed, keeping the whole payload',
    async (kind) => {
      const fx = piFixture(PI_TESTED, { kind })
      const probe = okProbe(PI_TESTED)
      const result = await installerFor(fx, PI_TESTED, { probe: probe.probe }).installHarness(
        'pi',
        'tested'
      )
      expect(result).toEqual({
        status: 'installed',
        id: 'pi',
        version: PI_TESTED,
        verified: 'reviewed'
      })
      const dir = path.join(store, 'pi', PI_TESTED)
      const nested = kind === 'tar.gz' ? 'pi' : ''
      expect(fs.existsSync(path.join(dir, nested, 'theme', 'dark.json'))).toBe(true)
      expect(probe.calls[0].command.endsWith(path.join(nested, exe('pi')))).toBe(true)
      // The resolver finds pi flat or nested.
      invalidateHarness('pi')
      expect(resolveHarness('pi')).toMatchObject({
        source: 'managed',
        path: path.join(dir, nested, exe('pi'))
      })
    }
  )

  it('installs another version against SHA256SUMS only', async () => {
    const version = untested(PI_TESTED)
    const fx = piFixture(version, { reviewed: 'c'.repeat(64) })
    const result = await installerFor(fx, version).installHarness('pi', version)
    expect(result).toMatchObject({ status: 'installed', verified: 'publisher' })
  })

  it('fails when the reviewed digest does not match, though SHA256SUMS does', async () => {
    const fx = piFixture(PI_TESTED, { reviewed: 'c'.repeat(64) })
    const result = await installerFor(fx, PI_TESTED).installHarness('pi', 'tested')
    expect(result.status === 'failed' && result.reason).toMatch(/does not match the reviewed c{64}/)
    expect(storeState()).toEqual({ versions: [], staging: [], trash: [] })
  })

  it('fails when SHA256SUMS disagrees or does not list the asset', async () => {
    const mismatch = piFixture(PI_TESTED, { sums: `${'d'.repeat(64)}  pi-test-x64.zip\n` })
    const r1 = await installerFor(mismatch, PI_TESTED).installHarness('pi', 'tested')
    expect(r1.status === 'failed' && r1.reason).toMatch(/does not match SHA256SUMS/)
    const unlisted = piFixture(PI_TESTED, { sums: `${'d'.repeat(64)}  pi-test-x64.zip.sig\n` })
    const r2 = await installerFor(unlisted, PI_TESTED).installHarness('pi', 'tested')
    expect(r2.status === 'failed' && r2.reason).toMatch(/does not list pi-test-x64\.zip/)
    expect(storeState()).toEqual({ versions: [], staging: [], trash: [] })
  })

  it('refuses a redirect to a host that is not GitHub’s asset CDN', async () => {
    const fx = piFixture(PI_TESTED, { redirectHost: 'https://objects.evil.test' })
    const result = await installerFor(fx, PI_TESTED).installHarness('pi', 'tested')
    expect(result.status === 'failed' && result.reason).toMatch(
      /redirected to https:\/\/objects\.evil\.test, which is not an allowed host/
    )
    expect(fx.f.calls.some((u) => u.includes('evil.test'))).toBe(false)
    expect(storeState()).toEqual({ versions: [], staging: [], trash: [] })
  })

  it.each([
    [
      'a traversal',
      zip([
        { name: exe('pi'), body: 'x' },
        { name: '../../escape', body: 'x' }
      ])
    ],
    [
      'an absolute path',
      zip([
        { name: exe('pi'), body: 'x' },
        { name: '/escape', body: 'x' }
      ])
    ],
    [
      'a symlink',
      zip([
        { name: exe('pi'), body: 'x' },
        { name: 'l', body: '/', unixMode: 0o120777 }
      ])
    ]
  ])('refuses an archive with %s, even with a matching digest', async (_label, archive) => {
    const fx = piFixture(PI_TESTED, { archive })
    const result = await installerFor(fx, PI_TESTED).installHarness('pi', 'tested')
    expect(result.status).toBe('failed')
    expect(storeState()).toEqual({ versions: [], staging: [], trash: [] })
    expect(fs.existsSync(path.join(store, 'escape'))).toBe(false)
    expect(fs.existsSync(path.join(tmp, 'escape'))).toBe(false)
  })
})

// ── Antigravity ───────────────────────────────────────────────────────────────

const AGY_KEY = antigravityPlatformKey(process.platform, process.arch)
const AGY_TESTED = harnessManifest('antigravity').tested
const AGY_OS = process.platform === 'darwin' ? 'mac' : WIN ? 'windows' : 'linux'
const AGY_EXT = WIN ? 'zip' : 'tar.gz'
const AGY_ASSET = `agy_cli_${AGY_OS}_${process.arch}.${AGY_EXT}`
/** The release's archive: a zip on Windows, else a tarball (mode 0644: the installer marks it executable itself). */
const agyArchive = (entry: string, body: string): Buffer =>
  WIN ? zip([{ name: entry, body }]) : tgz([tarEntry(entry, body, { mode: 0o644 })])
const AGY_REPO = 'https://github.com/google-antigravity/antigravity-cli'
const agyRecord = (v: string): string =>
  `https://api.github.com/repos/google-antigravity/antigravity-cli/releases/tags/${v}`
const agyDownload = (v: string, asset: string): string =>
  `${AGY_REPO}/releases/download/${v}/${asset}`

function agyFixture(
  version: string,
  opts: {
    archive?: Buffer
    asset?: string
    /** The manifest's reviewed digest (default: the archive's); undefined key: none. */
    reviewed?: string | null
    /** GitHub's digest for the asset (default: the archive's); null: none listed. */
    published?: string | null
    tag?: string
  } = {}
): { f: FakeFetch; manifest: HarnessManifest; archive: Buffer; record: () => RequestInit[] } {
  const asset = opts.asset ?? AGY_ASSET
  const archive = opts.archive ?? agyArchive(exe('antigravity'), `agy ${version} binary`)
  const digest = sha256(archive)
  const assetCdn = `https://release-assets.githubusercontent.com/github-production-release-asset/2/${asset}?sig=s`
  const published = opts.published === undefined ? digest : opts.published
  const requests: RequestInit[] = []
  const f = fakeFetch({
    [agyRecord(version)]: (init) => {
      if (init) requests.push(init)
      return new Response(
        JSON.stringify({
          tag_name: opts.tag ?? version,
          draft: false,
          prerelease: false,
          assets: [
            // A sibling with its own digest: only the host's asset's counts.
            {
              name: `${asset.replace(/\.(tar\.gz|zip)$/, '')}_musl.${AGY_EXT}`,
              digest: `sha256:${'0'.repeat(64)}`
            },
            { name: asset, digest: published === null ? null : `sha256:${published}` }
          ]
        })
      )
    },
    [agyDownload(version, asset)]: { redirect: assetCdn },
    [assetCdn]: { body: archive }
  })
  const entry: Record<string, unknown> = { asset }
  if (opts.reviewed !== null) entry.archiveSha256 = opts.reviewed ?? digest
  const manifest = withPlatforms('antigravity', { [AGY_KEY as string]: entry })
  return { f, manifest, archive, record: () => requests }
}

describe('a failed install is kept until an install retries it', () => {
  const AT = Date.parse('2026-12-12T10:00:00.000Z')

  /** One installer whose fixture a test swaps between attempts. */
  function swappable(first: { f: FakeFetch; manifest: HarnessManifest }): {
    installer: ReturnType<typeof createInstaller>
    use: (fx: { f: FakeFetch; manifest: HarnessManifest }) => void
    events: InstallProgress[]
    clock: { at: number }
  } {
    let fx = first
    const clock = { at: AT }
    const installer = createInstaller({
      fetch: async () => fx.f.fetch,
      manifest: (id) => (id === 'pi' ? fx.manifest : harnessManifest(id)),
      // Answers whatever version was asked for.
      probe: async (_id, launch) => ({
        status: 'ok',
        version: launch.command.includes(untested(PI_TESTED)) ? untested(PI_TESTED) : PI_TESTED
      }),
      invalidate: () => {},
      now: () => clock.at
    })
    const events: InstallProgress[] = []
    installer.onInstallProgress((p) => events.push(p))
    return { installer, use: (next) => (fx = next), events, clock }
  }

  it('lists the failure with its time, the same in the result, the event and the snapshot list', async () => {
    const { installer, events } = swappable(piFixture(PI_TESTED, { reviewed: 'c'.repeat(64) }))
    const result = await installer.installHarness('pi', 'tested')
    const failedAt = new Date(AT).toISOString()
    expect(result).toMatchObject({ status: 'failed', failedAt })
    const reason = (result as { reason: string }).reason
    expect(events.at(-1)).toEqual({
      id: 'pi',
      version: PI_TESTED,
      phase: 'failed',
      reason,
      failedAt
    })
    await vi.waitFor(() => expect(installer.activeInstalls()).toEqual([]))
    expect(installer.failedInstalls()).toEqual([
      { id: 'pi', version: PI_TESTED, phase: 'failed', reason, failedAt }
    ])
  })

  it('a retry that fails again replaces it with its own time; one that succeeds leaves nothing', async () => {
    const { installer, use, clock } = swappable(piFixture(PI_TESTED, { reviewed: 'c'.repeat(64) }))
    await installer.installHarness('pi', 'tested')
    clock.at = AT + 60_000
    await installer.installHarness('pi', 'tested')
    await vi.waitFor(() => expect(installer.activeInstalls()).toEqual([]))
    expect(installer.failedInstalls()).toEqual([
      expect.objectContaining({ version: PI_TESTED, failedAt: new Date(AT + 60_000).toISOString() })
    ])
    use(piFixture(PI_TESTED))
    expect(await installer.installHarness('pi', 'tested')).toMatchObject({ status: 'installed' })
    expect(installer.failedInstalls()).toEqual([])
  })

  it('any install of the harness that succeeds drops its other versions’ failures', async () => {
    const other = untested(PI_TESTED)
    const { installer, use } = swappable(piFixture(PI_TESTED, { reviewed: 'c'.repeat(64) }))
    await installer.installHarness('pi', 'tested')
    await vi.waitFor(() => expect(installer.failedInstalls()).toHaveLength(1))
    // The user moved on: another version installs.
    use(piFixture(other, { reviewed: 'c'.repeat(64) }))
    expect(await installer.installHarness('pi', other)).toMatchObject({ status: 'installed' })
    expect(installer.failedInstalls()).toEqual([])
  })

  it('keeps no cancellation, and no refusal made before any install ran', async () => {
    const fx = piFixture(PI_TESTED)
    const controller = new AbortController()
    const asset = [...fx.f.routes.keys()].find((u) => u.includes('release-assets'))!
    fx.f.routes.set(
      asset,
      hangingBody(Buffer.from('PK'), () => setTimeout(() => controller.abort(), 10))
    )
    const { installer } = swappable(fx)
    const cancelled = await installer.installHarness('pi', 'tested', { signal: controller.signal })
    expect(cancelled).toEqual({
      status: 'failed',
      id: 'pi',
      version: PI_TESTED,
      reason: 'The install was cancelled'
    })
    const refused = await installer.installHarness('pi', '0.0.1')
    expect(refused).toMatchObject({ status: 'failed' })
    expect('failedAt' in refused).toBe(false)
    await vi.waitFor(() => expect(installer.activeInstalls()).toEqual([]))
    expect(installer.failedInstalls()).toEqual([])
  })
})

describe('releaseAssetDigest', () => {
  it("reads exactly one asset's sha256 digest from a release record", () => {
    const hex = 'A'.repeat(64)
    const record = { assets: [{ name: 'a.tar.gz', digest: `sha256:${hex}` }] }
    expect(releaseAssetDigest(record, 'a.tar.gz')).toBe(hex.toLowerCase())
    expect(releaseAssetDigest(record, 'b.tar.gz')).toBeNull()
    expect(releaseAssetDigest({ assets: [{ name: 'a', digest: `sha512:${hex}` }] }, 'a')).toBeNull()
    expect(releaseAssetDigest({ assets: [{ name: 'a', digest: 'sha256:abc' }] }, 'a')).toBeNull()
    // Two assets of one name: ambiguous, so none.
    const twice = { assets: [record.assets[0], record.assets[0]] }
    expect(releaseAssetDigest(twice, 'a.tar.gz')).toBeNull()
    expect(releaseAssetDigest(null, 'a')).toBeNull()
    expect(releaseAssetDigest({ assets: 'x' }, 'a')).toBeNull()
  })
})

describe.skipIf(!AGY_KEY)('Antigravity', () => {
  it('installs the tested version directly from the release, against the reviewed digest only', async () => {
    const fx = agyFixture(AGY_TESTED)
    const probe = okProbe(AGY_TESTED)
    const result = await installerFor(fx, AGY_TESTED, { probe: probe.probe }).installHarness(
      'antigravity',
      'tested'
    )
    expect(result).toEqual({
      status: 'installed',
      id: 'antigravity',
      version: AGY_TESTED,
      verified: 'reviewed'
    })
    const bin = path.join(store, 'antigravity', AGY_TESTED, exe('antigravity'))
    // Flat, and executable although the archive said 0644 (Windows has no mode).
    if (!WIN) expect(fs.statSync(bin).mode & 0o777).toBe(0o755)
    else expect(fs.statSync(bin).isFile()).toBe(true)
    // `--version` ran on the staged copy, after the reviewed digest matched.
    expect(probe.calls).toHaveLength(1)
    expect(path.basename(probe.calls[0].command)).toBe(exe('antigravity'))
    expect(probe.calls[0].args).toEqual([])
    expect(fx.f.calls).toEqual([
      agyDownload(AGY_TESTED, AGY_ASSET),
      expect.stringMatching(/^https:\/\/release-assets\.githubusercontent\.com\//)
    ])
    expect(fx.record()).toEqual([])
    expect(readInstallRecord('antigravity', AGY_TESTED)?.verified).toBe('reviewed')
  })

  it("installs another version against GitHub's digest and Google's signature, checked before it runs", async () => {
    const version = untested(AGY_TESTED)
    const fx = agyFixture(version, { reviewed: 'c'.repeat(64) })
    const order: string[] = []
    const codesign = vi.fn(
      async (file: string, _opts: CodesignOptions): Promise<CodesignResult> => {
        order.push('codesign')
        // The staged copy, not yet in the store.
        expect(file).toContain(`${path.sep}.staging${path.sep}`)
        expect(fs.readFileSync(file, 'utf-8')).toBe(`agy ${version} binary`)
        return { status: 'ok', teamId: ANTIGRAVITY_TEAM_ID }
      }
    )
    const result = await installerFor(fx, version, {
      verifyCodeSignature: codesign,
      probe: async () => {
        order.push('probe')
        return { status: 'ok', version }
      }
    }).installHarness('antigravity', version)
    expect(result).toMatchObject({ status: 'installed', verified: 'publisher' })
    expect(codesign).toHaveBeenCalledTimes(1)
    expect(codesign.mock.calls[0][0]).toMatch(/antigravity(\.exe)?$/)
    expect(codesign.mock.calls[0][1]).toMatchObject({
      platform: process.platform,
      teamId: 'EQHXZ8M8AV',
      signal: expect.any(AbortSignal)
    })
    expect(order).toEqual(['codesign', 'probe'])
    expect(fx.f.calls[0]).toBe(agyRecord(version))
  })

  it('never runs the signature check for the reviewed pin', async () => {
    const fx = agyFixture(AGY_TESTED)
    const codesign = vi.fn(unexpectedCodesign)
    const result = await installerFor(fx, AGY_TESTED, {
      verifyCodeSignature: codesign
    }).installHarness('antigravity', 'tested')
    expect(result).toMatchObject({ status: 'installed', verified: 'reviewed' })
    expect(codesign).not.toHaveBeenCalled()
  })

  it('refuses another version Google did not sign: nothing is installed, staged or run', async () => {
    const version = untested(AGY_TESTED)
    const fx = agyFixture(version, { reviewed: 'c'.repeat(64) })
    const probe = okProbe(version)
    const invalidated: HarnessId[] = []
    const result = await installerFor(fx, version, {
      probe: probe.probe,
      invalidate: (id) => invalidated.push(id),
      verifyCodeSignature: async () => ({
        status: 'refused',
        reason: 'it is signed by Team ID ABCDE12345'
      })
    }).installHarness('antigravity', version)
    expect(result).toEqual({
      status: 'failed',
      id: 'antigravity',
      version,
      reason: `Antigravity ${version} could not be confirmed as Google's build (Developer ID, Team ID EQHXZ8M8AV): it is signed by Team ID ABCDE12345`,
      failedAt: expect.any(String)
    })
    expect(probe.calls).toEqual([])
    expect(invalidated).toEqual([])
    expect(readInstallRecord('antigravity', version)).toBeNull()
    expect(storeState()).toEqual({ versions: [], staging: [], trash: [] })
  })

  it.runIf(process.platform === 'darwin')(
    'refuses another version that is not signed, with the real codesign (macOS)',
    async () => {
      const version = untested(AGY_TESTED)
      const fx = agyFixture(version, { reviewed: 'c'.repeat(64) })
      const probe = okProbe(version)
      const result = await installerFor(fx, version, {
        probe: probe.probe,
        verifyCodeSignature
      }).installHarness('antigravity', version)
      expect(result.status === 'failed' && result.reason).toBe(
        `Antigravity ${version} could not be confirmed as Google's build (Developer ID, Team ID EQHXZ8M8AV): it is not signed`
      )
      expect(probe.calls).toEqual([])
      expect(storeState()).toEqual({ versions: [], staging: [], trash: [] })
    }
  )

  it.skipIf(process.platform === 'darwin')(
    'installs another version without a signature check off macOS, with the real check',
    async () => {
      const version = untested(AGY_TESTED)
      const fx = agyFixture(version, { reviewed: 'c'.repeat(64) })
      const result = await installerFor(fx, version, { verifyCodeSignature }).installHarness(
        'antigravity',
        version
      )
      expect(result).toMatchObject({ status: 'installed', verified: 'publisher' })
    }
  )

  it("fails when the archive does not match GitHub's digest", async () => {
    const version = untested(AGY_TESTED)
    const fx = agyFixture(version, { published: 'd'.repeat(64) })
    const result = await installerFor(fx, version).installHarness('antigravity', version)
    expect(result.status === 'failed' && result.reason).toMatch(
      /does not match GitHub's release digest \(d{64}\)/
    )
    expect(storeState()).toEqual({ versions: [], staging: [], trash: [] })
  })

  it('fails when the archive does not match the reviewed pin', async () => {
    const fx = agyFixture(AGY_TESTED, { reviewed: 'c'.repeat(64) })
    const result = await installerFor(fx, AGY_TESTED).installHarness('antigravity', 'tested')
    expect(result.status === 'failed' && result.reason).toMatch(/does not match the reviewed c{64}/)
    expect(storeState()).toEqual({ versions: [], staging: [], trash: [] })
  })

  it('downloads nothing when GitHub lists no digest, or the record is another release', async () => {
    const version = untested(AGY_TESTED)
    const none = agyFixture(version, { published: null })
    const r1 = await installerFor(none, version).installHarness('antigravity', version)
    expect(r1.status === 'failed' && r1.reason).toMatch(/GitHub lists no SHA-256 digest/)
    expect(none.f.calls).toEqual([agyRecord(version)])
    const other = agyFixture(version, { tag: '1.5.21' })
    const r2 = await installerFor(other, version).installHarness('antigravity', version)
    expect(r2.status === 'failed' && r2.reason).toMatch(/is not that release/)
    expect(other.f.calls).toEqual([agyRecord(version)])
    expect(storeState()).toEqual({ versions: [], staging: [], trash: [] })
  })

  it.each([
    ['403, none left', 403, { 'x-ratelimit-remaining': '0' }],
    ['429', 429, {}]
  ] as const)(
    "says GitHub's API rate limit was reached (%s), and downloads nothing",
    async (_label, status, headers) => {
      const version = untested(AGY_TESTED)
      const fx = agyFixture(version)
      fx.f.routes.set(agyRecord(version), { status, headers, body: '{}' })
      const result = await installerFor(fx, version).installHarness('antigravity', version)
      expect(result.status === 'failed' && result.reason).toBe(
        `Antigravity ${version} could not be checked: GitHub's API rate limit was reached; try again later`
      )
      expect(fx.f.calls).toEqual([agyRecord(version)])
      expect(storeState()).toEqual({ versions: [], staging: [], trash: [] })
    }
  )

  it('keeps any other refusal of the release record as it is', async () => {
    const version = untested(AGY_TESTED)
    const fx = agyFixture(version)
    fx.f.routes.set(agyRecord(version), { status: 403, body: '{}' })
    const result = await installerFor(fx, version).installHarness('antigravity', version)
    expect(result.status === 'failed' && result.reason).toMatch(/answered HTTP 403$/)
  })

  it('refuses the tested version without a reviewed digest, before any request', async () => {
    const fx = agyFixture(AGY_TESTED, { reviewed: null })
    const result = await installerFor(fx, AGY_TESTED).installHarness('antigravity', 'tested')
    expect(result.status === 'failed' && result.reason).toMatch(/has no reviewed digest/)
    expect(fx.f.calls).toEqual([])
  })

  it.each([
    'agy_cli_linux_x64_musl.tar.gz',
    'agy_cli_windows_x64.tar.gz',
    'agy_cli_mac_arm64.zip',
    '../agy_cli_mac_arm64.tar.gz',
    // Well-formed, but another host's build.
    process.platform === 'darwin' ? 'agy_cli_linux_x64.tar.gz' : 'agy_cli_mac_arm64.tar.gz',
    WIN ? 'agy_cli_linux_x64.tar.gz' : 'agy_cli_windows_x64.zip',
    `agy_cli_${AGY_OS}_${process.arch === 'x64' ? 'arm64' : 'x64'}.${AGY_EXT}`
  ])('refuses the asset name %s before any request', async (asset) => {
    const fx = agyFixture(AGY_TESTED, { asset })
    const result = await installerFor(fx, AGY_TESTED).installHarness('antigravity', 'tested')
    expect(result.status === 'failed' && result.reason).toMatch(/has no release asset for/)
    expect(fx.f.calls).toEqual([])
    expect(storeState()).toEqual({ versions: [], staging: [], trash: [] })
  })

  it('fails when the archive has no antigravity executable at its top level', async () => {
    const archive = agyArchive(`bin/${exe('antigravity')}`, 'x')
    const fx = agyFixture(AGY_TESTED, { archive })
    const result = await installerFor(fx, AGY_TESTED).installHarness('antigravity', 'tested')
    expect(result.status === 'failed' && result.reason).toMatch(/has no antigravity/)
    expect(storeState()).toEqual({ versions: [], staging: [], trash: [] })
  })

  it("is what the resolver runs afterwards, with agy's self-updater off", async () => {
    const fx = agyFixture(AGY_TESTED)
    const installer = installerFor(fx, AGY_TESTED, { invalidate: (id) => invalidateHarness(id) })
    expect(resolveHarness('antigravity').path).toBeNull()
    await installer.installHarness('antigravity', 'tested')
    const bin = path.join(store, 'antigravity', AGY_TESTED, exe('antigravity'))
    expect(resolveHarness('antigravity')).toMatchObject({
      source: 'managed',
      version: AGY_TESTED,
      path: bin,
      launch: { command: bin, args: [], env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } }
    })
  })
})

describe('a harness ClaudeUI cannot install on this host', () => {
  it('names the harness when a host has no release for it', async () => {
    const f = fakeFetch()
    const latestVersion = vi.fn(async () => '9.9.9')
    const installer = createInstaller({
      fetch: async () => f.fetch,
      latestVersion,
      installable: () => false,
      invalidate: () => {}
    })
    expect(await installer.installHarness('pi', 'latest')).toEqual({
      status: 'failed',
      id: 'pi',
      version: 'latest',
      reason: 'pi cannot be installed by ClaudeUI on this platform'
    })
    expect(latestVersion).not.toHaveBeenCalled()
    expect(f.calls).toEqual([])
    expect(storeState()).toEqual({ versions: [], staging: [], trash: [] })
  })
})

describe('concurrency', () => {
  it.skipIf(!OC_KEY)('runs at most the cap at once; the rest wait', async () => {
    const versions = [OC_TESTED, untested(OC_TESTED), `${untested(OC_TESTED)}9`]
    const all = fakeFetch()
    let active = 0
    let peak = 0
    for (const v of versions) {
      for (const [url, route] of opencodeFixture(v).f.routes) {
        const { body } = route as { body: Buffer | string }
        all.routes.set(url, async () => {
          active++
          peak = Math.max(peak, active)
          await new Promise((r) => setTimeout(r, 20))
          active--
          return new Response(new Uint8Array(Buffer.from(body)))
        })
      }
    }
    const tested = opencodeFixture(OC_TESTED).manifest
    const installer = createInstaller({
      fetch: async () => all.fetch,
      manifest: (id) => (id === 'opencode' ? tested : harnessManifest(id)),
      probe: async (_id, launch) => ({
        status: 'ok',
        version: versions.find((v) => launch.command.includes(`opencode-${v}-`)) ?? '?'
      }),
      invalidate: () => {},
      maxConcurrent: 1
    })
    const results = await Promise.all(versions.map((v) => installer.installHarness('opencode', v)))
    expect(results.map((r) => r.status)).toEqual(['installed', 'installed', 'installed'])
    expect(peak).toBe(1)
    expect(storeState().versions).toHaveLength(3)
  })
})

// ── Claude Code (ADR-127) ─────────────────────────────────────────────────────

const CC_KEY = claudePlatformKey(process.platform, process.arch)
const CC_TESTED = harnessManifest('claude').tested
const ccManifestUrl = (v: string): string => `${CLAUDE_RELEASES}/${v}/manifest.json`
const ccBinaryUrl = (v: string): string => `${CLAUDE_RELEASES}/${v}/${CC_KEY}/${exe('claude')}`

function claudeFixture(
  version: string,
  opts: {
    bin?: Buffer
    listedSize?: number
    listedChecksum?: string
    manifestVersion?: string
    /** The manifest's reviewed entry (default: the binary's); null: none. */
    reviewed?: { binarySha256: string; size: number } | null
  } = {}
): { f: FakeFetch; manifest: HarnessManifest; bin: Buffer } {
  const bin = opts.bin ?? Buffer.from(`claude ${version} binary`)
  const f = fakeFetch({
    [ccManifestUrl(version)]: {
      body: JSON.stringify({
        version: opts.manifestVersion ?? version,
        platforms: {
          [CC_KEY as string]: {
            binary: 'claude',
            checksum: opts.listedChecksum ?? sha256(bin),
            size: opts.listedSize ?? bin.length
          }
        }
      })
    },
    [ccBinaryUrl(version)]: { body: bin }
  })
  const entry =
    opts.reviewed === null
      ? null
      : (opts.reviewed ?? { binarySha256: sha256(bin), size: bin.length })
  const manifest = withPlatforms('claude', entry ? { [CC_KEY as string]: entry } : {})
  return { f, manifest, bin }
}

/** A patch step that ships the official binary under the shipped name and records `record`. */
function stubPatch(
  record: PatchRecord,
  calls: string[] = [],
  opts: { cannotRun?: boolean } = {}
): NonNullable<InstallerDeps['patchClaude']> {
  return async (input) => {
    calls.push(input.version)
    if (opts.cannotRun) {
      throw new ClaudeCannotRunError(
        `Claude Code ${input.version} cannot run on this computer (exited (4)). Choose an older version or a System install.`
      )
    }
    const ext = input.platform === 'win32' ? '.exe' : ''
    fs.renameSync(
      path.join(input.payloadDir, `claude-official${ext}`),
      path.join(input.payloadDir, `bun-claude${ext}`)
    )
    return record
  }
}

const anthropicSigned = vi.fn(
  async (_file: string, opts: CodesignOptions): Promise<CodesignResult> =>
    opts.teamId === ANTHROPIC_TEAM_ID
      ? { status: 'ok', teamId: opts.teamId }
      : { status: 'refused', reason: 'wrong team' }
)

describe.skipIf(!CC_KEY)('Claude Code', () => {
  beforeEach(() => {
    anthropicSigned.mockClear()
  })
  /** The fixture manifests list this host; the real one may not yet (its entries move with a bump). */
  const installerFor = (
    fixture: { f: FakeFetch; manifest: HarnessManifest },
    version: string,
    extra: Partial<InstallerDeps> = {}
  ): ReturnType<typeof createInstaller> =>
    installerForAny(fixture, version, { installable: () => true, ...extra })

  it('installs the tested version as reviewed: bun-claude plus version.json, Anthropic’s signature checked first', async () => {
    const fx = claudeFixture(CC_TESTED)
    const probe = okProbe(CC_TESTED)
    const patchCalls: string[] = []
    const result = await installerFor(fx, CC_TESTED, {
      probe: probe.probe,
      verifyCodeSignature: anthropicSigned,
      patchClaude: stubPatch({ patches: ['dictate'] }, patchCalls)
    }).installHarness('claude', 'tested')

    expect(result).toEqual({
      status: 'installed',
      id: 'claude',
      version: CC_TESTED,
      verified: 'reviewed'
    })
    const dir = path.join(store, 'claude', CC_TESTED)
    expect(fs.readFileSync(path.join(dir, exe('bun-claude')))).toEqual(fx.bin)
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'version.json'), 'utf-8'))).toEqual({
      version: CC_TESTED,
      patches: ['dictate']
    })
    expect(fs.existsSync(path.join(dir, exe('claude-official')))).toBe(false)
    expect(path.basename(probe.calls[0].command)).toBe(exe('bun-claude'))
    expect(anthropicSigned).toHaveBeenCalledTimes(1)
    expect(anthropicSigned.mock.calls[0][0]).toMatch(/claude-official(\.exe)?$/)
    expect(patchCalls).toEqual([CC_TESTED])
  })

  it('installs another version against Anthropic’s manifest only (publisher)', async () => {
    const version = untested(CC_TESTED)
    const fx = claudeFixture(version, { reviewed: null })
    const result = await installerFor(fx, version, {
      verifyCodeSignature: anthropicSigned,
      patchClaude: stubPatch({ patches: ['dictate'] })
    }).installHarness('claude', version)
    expect(result).toMatchObject({ status: 'installed', verified: 'publisher' })
    expect(anthropicSigned).toHaveBeenCalledTimes(1)
  })

  it('succeeds with a notice when the voice patch is skipped, and says so in version.json', async () => {
    const fx = claudeFixture(CC_TESTED)
    const why =
      'Cloud voice is unavailable with Claude Code x: … (the pattern was not found). Voice uses on-device transcription.'
    const installer = installerFor(fx, CC_TESTED, {
      verifyCodeSignature: anthropicSigned,
      patchClaude: stubPatch({ patches: [], patchSkipped: why })
    })
    const seen: InstallProgress[] = []
    installer.onInstallProgress((p) => seen.push(p))
    const result = await installer.installHarness('claude', 'tested')
    expect(result).toMatchObject({ status: 'installed', notice: why })
    expect(seen.find((p) => p.phase === 'done')?.notice).toBe(why)
    expect(seen.some((p) => p.phase === 'patching')).toBe(true)
    const record = JSON.parse(
      fs.readFileSync(path.join(store, 'claude', CC_TESTED, 'version.json'), 'utf-8')
    )
    expect(record).toEqual({ version: CC_TESTED, patches: [], patchSkipped: why })
  })

  it('fails, installing nothing, when the official binary cannot run here', async () => {
    const fx = claudeFixture(CC_TESTED)
    const result = await installerFor(fx, CC_TESTED, {
      verifyCodeSignature: anthropicSigned,
      patchClaude: stubPatch({ patches: [] }, [], { cannotRun: true })
    }).installHarness('claude', 'tested')
    expect(result).toMatchObject({ status: 'failed' })
    expect((result as { reason: string }).reason).toMatch(/cannot run on this computer/)
    expect(storeState()).toEqual({ versions: [], staging: [], trash: [] })
  })

  it('refuses a binary Anthropic did not sign, before it ever runs', async () => {
    const fx = claudeFixture(CC_TESTED)
    const patchCalls: string[] = []
    const result = await installerFor(fx, CC_TESTED, {
      verifyCodeSignature: async () => ({
        status: 'refused',
        reason: 'it is signed by Team ID XXXXXXXXXX'
      }),
      patchClaude: stubPatch({ patches: [] }, patchCalls)
    }).installHarness('claude', 'tested')
    expect((result as { reason: string }).reason).toMatch(
      /could not be confirmed as Anthropic's build/
    )
    expect(patchCalls).toEqual([])
  })

  it('refuses the tested version when Anthropic’s manifest disagrees with the reviewed digest, without downloading', async () => {
    const fx = claudeFixture(CC_TESTED, { reviewed: { binarySha256: 'a'.repeat(64), size: 10 } })
    const result = await installerFor(fx, CC_TESTED, {
      verifyCodeSignature: anthropicSigned,
      patchClaude: stubPatch({ patches: [] })
    }).installHarness('claude', 'tested')
    expect((result as { reason: string }).reason).toMatch(/does not match the reviewed digest/)
    expect(fx.f.calls).not.toContain(ccBinaryUrl(CC_TESTED))
  })

  it('refuses the tested version when the manifest has no reviewed entry for this host', async () => {
    const fx = claudeFixture(CC_TESTED, { reviewed: null })
    const result = await installerFor(fx, CC_TESTED).installHarness('claude', 'tested')
    expect((result as { reason: string }).reason).toMatch(/has no reviewed digest/)
    expect(fx.f.calls).toEqual([])
  })

  it.each([
    [
      'the size differs from the manifest',
      { listedSize: 999 },
      /bytes; Anthropic's manifest says 999/
    ],
    [
      'the SHA-256 differs from the manifest',
      { listedChecksum: 'b'.repeat(64) },
      /does not match Anthropic's/
    ],
    ['the manifest is for another release', { manifestVersion: '9.9.9' }, /is not that release/]
  ])('fails when %s', async (_label, opts, reason) => {
    const version = untested(CC_TESTED)
    const fx = claudeFixture(version, { reviewed: null, ...opts })
    const result = await installerFor(fx, version, {
      verifyCodeSignature: anthropicSigned,
      patchClaude: stubPatch({ patches: [] })
    }).installHarness('claude', version)
    expect((result as { reason: string }).reason).toMatch(reason)
    expect(storeState().versions).toEqual([])
  })

  describe('Reinstall (ADR-127: retry a skipped voice patch)', () => {
    const skipped = 'Cloud voice is unavailable: the pattern was not found.'
    const versionJson = (): unknown =>
      JSON.parse(fs.readFileSync(path.join(store, 'claude', CC_TESTED, 'version.json'), 'utf-8'))

    it('downloads and patches again over a valid copy, replacing it', async () => {
      const fx = claudeFixture(CC_TESTED)
      await installerFor(fx, CC_TESTED, {
        verifyCodeSignature: anthropicSigned,
        patchClaude: stubPatch({ patches: [], patchSkipped: skipped })
      }).installHarness('claude', 'tested')
      expect(versionJson()).toMatchObject({ patchSkipped: skipped })

      // Without `reinstall`, a valid copy is kept as it is.
      const calls = fx.f.calls.length
      const patchCalls: string[] = []
      const kept = await installerFor(fx, CC_TESTED, {
        verifyCodeSignature: anthropicSigned,
        patchClaude: stubPatch({ patches: ['dictate'] }, patchCalls)
      }).installHarness('claude', 'tested')
      expect(kept).toMatchObject({ status: 'installed' })
      expect(fx.f.calls.length).toBe(calls)
      expect(patchCalls).toEqual([])

      const again = await installerFor(fx, CC_TESTED, {
        verifyCodeSignature: anthropicSigned,
        patchClaude: stubPatch({ patches: ['dictate'] }, patchCalls)
      }).installHarness('claude', 'tested', { reinstall: true })
      expect(again).toEqual({
        status: 'installed',
        id: 'claude',
        version: CC_TESTED,
        verified: 'reviewed'
      })
      expect(fx.f.calls).toContain(ccBinaryUrl(CC_TESTED))
      expect(fx.f.calls.length).toBeGreaterThan(calls)
      expect(patchCalls).toEqual([CC_TESTED])
      expect(versionJson()).toEqual({ version: CC_TESTED, patches: ['dictate'] })
      expect(storeState()).toEqual({ versions: [`claude/${CC_TESTED}`], staging: [], trash: [] })
    })

    // POSIX: a rename out of a read-only directory fails at once (Windows retries, then fails the same way).
    it.skipIf(process.platform === 'win32')(
      'puts the old copy back when the new one cannot be put in place',
      async () => {
        const fx = claudeFixture(CC_TESTED)
        await installerFor(fx, CC_TESTED, {
          verifyCodeSignature: anthropicSigned,
          patchClaude: stubPatch({ patches: [], patchSkipped: skipped })
        }).installHarness('claude', 'tested')
        const parent = fs.mkdtempSync(path.join(store, '..', 'held-staging-'))
        const payloadDir = path.join(parent, 'payload')
        fs.mkdirSync(payloadDir)
        fs.writeFileSync(path.join(payloadDir, exe('bun-claude')), 'NEW')
        fs.chmodSync(parent, 0o500)
        try {
          await expect(
            commitStaging(
              {
                id: 'claude',
                version: CC_TESTED,
                payloadDir,
                downloadsDir: path.join(parent, 'dl')
              },
              'reviewed',
              new Date(),
              { replace: true }
            )
          ).rejects.toThrow()
        } finally {
          fs.chmodSync(parent, 0o700)
        }
        expect(versionJson()).toMatchObject({ patchSkipped: skipped })
        expect(readInstallRecord('claude', CC_TESTED)).not.toBeNull()
        expect(storeState().trash).toEqual([])
      }
    )

    it('fails, keeping the old copy, when that copy cannot be moved aside (in use)', async () => {
      const fx = claudeFixture(CC_TESTED)
      await installerFor(fx, CC_TESTED, {
        verifyCodeSignature: anthropicSigned,
        patchClaude: stubPatch({ patches: [], patchSkipped: skipped })
      }).installHarness('claude', 'tested')
      // The trash cannot be made: the move aside fails as a held file's would.
      fs.writeFileSync(path.join(store, TRASH_DIR), '')
      const result = await installerFor(fx, CC_TESTED, {
        verifyCodeSignature: anthropicSigned,
        patchClaude: stubPatch({ patches: ['dictate'] })
      }).installHarness('claude', 'tested', { reinstall: true })
      expect(result).toMatchObject({ status: 'failed' })
      expect((result as { reason: string }).reason).toMatch(
        /is in use, so it cannot be reinstalled now: close the sessions running it/
      )
      expect(versionJson()).toMatchObject({ patchSkipped: skipped })
      expect(readInstallRecord('claude', CC_TESTED)).not.toBeNull()
      fs.rmSync(path.join(store, TRASH_DIR))
      expect(storeState().staging).toEqual([])
    })
  })

  it('stops reading a body longer than the manifest says, at its size', async () => {
    const version = untested(CC_TESTED)
    const fx = claudeFixture(version, {
      reviewed: null,
      bin: Buffer.alloc(4096, 7),
      listedSize: 100
    })
    const result = await installerFor(fx, version, {
      verifyCodeSignature: anthropicSigned,
      patchClaude: stubPatch({ patches: [] })
    }).installHarness('claude', version)
    expect((result as { reason: string }).reason).toMatch(/over the 100 byte limit/)
    expect(storeState().versions).toEqual([])
  })

  it('refuses a binary larger than the budget before downloading it', async () => {
    const version = untested(CC_TESTED)
    const fx = claudeFixture(version, { reviewed: null, listedSize: 50 })
    const result = await installerFor(fx, version, {
      maxDownloadBytes: 10,
      verifyCodeSignature: anthropicSigned
    }).installHarness('claude', version)
    expect((result as { reason: string }).reason).toMatch(/more than ClaudeUI allows/)
    expect(fx.f.calls).not.toContain(ccBinaryUrl(version))
  })
})
