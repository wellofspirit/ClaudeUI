/**
 * Where each managed harness comes from and how its download is verified
 * (ADR-082 §4). These put the payload into a staging directory in the layout
 * the resolver reads (`store.ts`). They replaced the vendoring pipelines of the
 * old `scripts/ensure-{opencode,pi}.mjs`, which are now thin wrappers
 * over the installer (ADR-082 §8).
 *
 *   opencode  npm registry: `@opencode/cli-<os>-<arch>@<version>` metadata
 *             gives `dist.tarball` (must be on registry.npmjs.org) and
 *             `dist.integrity`. Only `package/bin/opencode[.exe]` is kept.
 *             Tested: the reviewed `integrity` and `binarySha256` must match.
 *             Otherwise npm's `integrity` only (`publisher`).
 *   pi        GitHub release `earendil-works/pi` `v<version>`: the host's
 *             asset and `SHA256SUMS`. Tested: the reviewed `archiveSha256`
 *             and the SHA256SUMS entry must match. Otherwise SHA256SUMS only
 *             (`publisher`). The whole archive is kept (pi resolves its
 *             assets relative to itself).
 *   Antigravity  GitHub release `google-antigravity/antigravity-cli`
 *             `<version>` (no `v`): the host's `agy_cli_<os>_<arch>.tar.gz`
 *             (macOS, Linux) or `.zip` (Windows).
 *             There is no SHA256SUMS: the publisher's hash is the asset's
 *             `digest` in the release's API record (`api.github.com`).
 *             Tested: the reviewed `archiveSha256` only (no API request).
 *             Otherwise the API digest (`publisher`), and on macOS the
 *             extracted executable must also carry a valid Developer ID
 *             signature from Google's team (`ANTIGRAVITY_TEAM_ID`,
 *             `macos-codesign.ts`) before it runs. The archive holds one
 *             file, the executable `antigravity[.exe]`, kept flat. There is
 *             no Authenticode check on Windows: the digest is the proof.
 *   Claude Code  `downloads.claude.ai/claude-code-releases/<version>/manifest.json`
 *             (ADR-127): the host's `checksum` (SHA-256) and `size`, then
 *             `<version>/<platform>/claude[.exe]`, which must have exactly that
 *             size and hash. Tested: both must also equal the reviewed
 *             `binarySha256` and `size`. On macOS, every version must carry a
 *             valid Developer ID signature from Anthropic's team
 *             (`ANTHROPIC_TEAM_ID`) before it runs. Then `claude-patch.ts`
 *             quick-tests it and applies ClaudeUI's one patch when it can; the
 *             payload is `bun-claude[.exe]` plus `version.json`.
 *
 * Every check fails closed with the reason; there is no override.
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import type { HarnessId, HarnessManifest } from '../../../shared/harness-types'
import { ArchiveError, extractTarGz, extractZip, type ExtractedFile } from './archive'
import {
  ClaudeCannotRunError,
  EXECUTABLE_NAME,
  OFFICIAL_NAME,
  patchClaudePayload
} from './claude-patch'
import type { CodesignOptions, CodesignResult } from './macos-codesign'
import { renameWithRetry } from './store-writer'
import {
  CLAUDE_DOWNLOADS,
  DownloadError,
  GITHUB_API,
  GITHUB_API_HEADERS,
  GITHUB_RATE_LIMIT_REASON,
  GITHUB_RELEASES,
  NPM_REGISTRY,
  downloadToFile,
  fetchJson,
  fetchText,
  isGithubRateLimit,
  type DownloadedFile,
  type HostPolicy
} from './download'

export class VerifyError extends Error {
  override name = 'VerifyError'
}

export type AcquirePhase = 'resolving' | 'downloading' | 'verifying' | 'extracting' | 'patching'

export interface AcquireContext {
  id: HarnessId
  version: string
  manifest: HarnessManifest
  /** `version === manifest.tested`: the reviewed digests apply. */
  tested: boolean
  platform: NodeJS.Platform
  arch: string
  /** Empty; becomes the version directory. */
  payloadDir: string
  /** Empty; scratch space for archives, removed afterwards. */
  downloadsDir: string
  fetch: typeof fetch
  signal: AbortSignal
  /**
   * The install's download cap, shared by all of its files: bytes still
   * allowed, and bytes received so far (for progress).
   */
  budget: { remaining: number; received: number }
  phase(phase: AcquirePhase): void
  /** Bytes received across the install's downloads, and the current total when known. */
  progress(receivedBytes: number, totalBytes: number | undefined): void
  /**
   * Who signed a macOS executable (`macos-codesign.ts`; `skipped` elsewhere).
   * Antigravity versions other than the reviewed pin must be Google's.
   */
  verifyCodeSignature(file: string, opts: CodesignOptions): Promise<CodesignResult>
  /** Claude Code's quick test and patch (default `claude-patch.ts`); tests stub it. */
  patchClaude?: typeof patchClaudePayload
}

export interface Acquired {
  /** The executable `--version` is asked of. */
  executable: string
  verified: 'reviewed' | 'publisher'
  /** Something the user should know about the install (Claude Code: a skipped voice patch). */
  notice?: string
}

const METADATA_MAX_BYTES = 1024 * 1024
const SUMS_MAX_BYTES = 64 * 1024

/** Own-property lookup: platform keys come from host strings. */
function platformEntry(manifest: HarnessManifest, key: string): Record<string, unknown> | null {
  return Object.hasOwn(manifest.platforms, key) ? manifest.platforms[key] : null
}

function isHex64(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
}

/**
 * Download one file of the install into `downloadsDir`, within the install's
 * budget, and within `maxBytes` when the publisher states the file's size.
 */
async function download(
  ctx: AcquireContext,
  url: string,
  name: string,
  policy: HostPolicy,
  maxBytes = Infinity
): Promise<{ file: string } & DownloadedFile> {
  ctx.phase('downloading')
  const file = path.join(ctx.downloadsDir, name)
  const before = ctx.budget.received
  const result = await downloadToFile(url, file, {
    fetch: ctx.fetch,
    policy,
    signal: ctx.signal,
    maxBytes: Math.min(ctx.budget.remaining, maxBytes),
    onProgress: (received, total) =>
      ctx.progress(before + received, total !== undefined ? before + total : undefined)
  })
  ctx.budget.remaining -= result.bytes
  ctx.budget.received += result.bytes
  return { file, ...result }
}

async function extract(
  ctx: AcquireContext,
  file: string,
  kind: 'tar.gz' | 'zip',
  select?: (entryPath: string) => string | null
): Promise<ExtractedFile[]> {
  ctx.phase('extracting')
  const opts = { select, signal: ctx.signal, platform: ctx.platform }
  return kind === 'zip'
    ? extractZip(file, ctx.payloadDir, opts)
    : extractTarGz(file, ctx.payloadDir, opts)
}

// ── opencode ──────────────────────────────────────────────────────────────────

/**
 * The manifest platform whose package runs on this host: Windows on arm64 runs
 * the x64 build under emulation.
 */
export function opencodePlatformKey(platform: string, arch: string): string | null {
  if (platform === 'win32') return 'win32-x64'
  if ((platform === 'darwin' || platform === 'linux') && (arch === 'arm64' || arch === 'x64')) {
    return `${platform}-${arch}`
  }
  return null
}

/**
 * opencode 2.x's platform packages (ADR-097 §1): `@opencode/cli-<os>-<arch>`.
 * The manifest names them; anything else (1.x's `opencode-<os>-<arch>`
 * included) is refused before a request is made.
 */
export const OPENCODE_PLATFORM_PACKAGE = /^@opencode\/cli-[a-z0-9]+-[a-z0-9]+$/

/** Claude Code's npm package: the version list only; binaries come from `CLAUDE_RELEASES` (ADR-127). */
export const CLAUDE_NPM_PACKAGE = '@anthropic-ai/claude-code'

/** A package's registry document URL (`@scope/name` → `@scope%2fname`, as npm escapes it). */
export function npmPackageUrl(pkg: string): string {
  return `https://registry.npmjs.org/${pkg.replace('/', '%2f')}`
}

/** The sha512 entries of an SRI string (`sha512-<b64> sha1-<b64>`), base64. */
function sriSha512s(integrity: string): string[] {
  return integrity
    .split(/\s+/)
    .filter((part) => part.startsWith('sha512-'))
    .map((part) => part.slice('sha512-'.length))
}

async function acquireOpencode(ctx: AcquireContext): Promise<Acquired> {
  ctx.phase('resolving')
  const key = opencodePlatformKey(ctx.platform, ctx.arch)
  const entry = key ? platformEntry(ctx.manifest, key) : null
  const pkg = entry?.package
  if (!entry || typeof pkg !== 'string' || !OPENCODE_PLATFORM_PACKAGE.test(pkg)) {
    throw new VerifyError(`opencode has no release for ${ctx.platform}-${ctx.arch}`)
  }
  const reviewedIntegrity = entry.integrity
  const reviewedBinary = entry.binarySha256
  if (
    ctx.tested &&
    (typeof reviewedIntegrity !== 'string' ||
      sriSha512s(reviewedIntegrity).length === 0 ||
      !isHex64(reviewedBinary))
  ) {
    throw new VerifyError(`the opencode manifest has no reviewed digests for ${key}`)
  }

  const meta = await fetchJson(`${npmPackageUrl(pkg)}/${ctx.version}`, {
    fetch: ctx.fetch,
    policy: NPM_REGISTRY,
    signal: ctx.signal,
    maxBytes: METADATA_MAX_BYTES
  })
  const dist = (meta as { dist?: { tarball?: unknown; integrity?: unknown } } | null)?.dist
  const tarball = dist?.tarball
  const npmIntegrity = dist?.integrity
  if (typeof tarball !== 'string' || typeof npmIntegrity !== 'string') {
    throw new VerifyError(`npm has no tarball or integrity for ${pkg}@${ctx.version}`)
  }
  let tarballUrl: URL
  try {
    tarballUrl = new URL(tarball)
  } catch {
    throw new VerifyError(`npm lists an invalid tarball URL for ${pkg}@${ctx.version}`)
  }
  if (tarballUrl.protocol !== 'https:' || tarballUrl.host !== 'registry.npmjs.org') {
    throw new VerifyError(
      `npm lists ${pkg}@${ctx.version}'s tarball outside https://registry.npmjs.org/`
    )
  }
  const publisher = sriSha512s(npmIntegrity)
  if (publisher.length === 0) {
    throw new VerifyError(`npm lists no sha512 integrity for ${pkg}@${ctx.version}`)
  }

  // `@opencode/cli-x` → `opencode-cli-x`: a plain file name in downloadsDir.
  const tgzName = `${pkg.slice(1).replace('/', '-')}-${ctx.version}.tgz`
  const tgz = await download(ctx, tarballUrl.href, tgzName, NPM_REGISTRY)
  ctx.phase('verifying')
  const actual = `sha512-${tgz.sha512}`
  if (!publisher.includes(tgz.sha512)) {
    throw new VerifyError(
      `${pkg}@${ctx.version} tarball integrity ${actual} does not match npm's ${npmIntegrity}`
    )
  }
  if (ctx.tested && !sriSha512s(reviewedIntegrity as string).includes(tgz.sha512)) {
    throw new VerifyError(
      `${pkg}@${ctx.version} tarball integrity ${actual} does not match the reviewed ${String(reviewedIntegrity)}`
    )
  }

  const binName = ctx.platform === 'win32' ? 'opencode.exe' : 'opencode'
  const member = `package/bin/${binName}`
  const files = await extract(ctx, tgz.file, 'tar.gz', (p) => (p === member ? binName : null))
  const bin = files.find((f) => f.dest !== null)
  if (!bin || bin.dest === null) throw new VerifyError(`${member} is missing from ${pkg}`)
  ctx.phase('verifying')
  if (ctx.tested && bin.sha256 !== reviewedBinary) {
    throw new VerifyError(
      `${pkg}@${ctx.version} binary SHA-256 ${bin.sha256} does not match the reviewed ${String(reviewedBinary)}`
    )
  }
  if (ctx.platform !== 'win32') fs.chmodSync(bin.dest, 0o755)
  return { executable: bin.dest, verified: ctx.tested ? 'reviewed' : 'publisher' }
}

// ── pi ────────────────────────────────────────────────────────────────────────

/** pi's host naming: anything but Windows and macOS is linux, anything but arm64 is x64. */
export function piPlatformKey(platform: string, arch: string): string {
  const plat = platform === 'win32' || platform === 'darwin' ? platform : 'linux'
  return `${plat}-${arch === 'arm64' ? 'arm64' : 'x64'}`
}

/** The SHA-256 SHA256SUMS lists for exactly `asset`, or null. */
export function sumsEntry(sums: string, asset: string): string | null {
  for (const line of sums.split(/\r?\n/)) {
    const m = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line.trim())
    if (m && m[2] === asset) return m[1].toLowerCase()
  }
  return null
}

async function acquirePi(ctx: AcquireContext): Promise<Acquired> {
  ctx.phase('resolving')
  const key = piPlatformKey(ctx.platform, ctx.arch)
  const entry = platformEntry(ctx.manifest, key)
  const asset = entry?.asset
  if (
    !entry ||
    typeof asset !== 'string' ||
    !/^pi-[a-z0-9]+-[a-z0-9]+\.(?:zip|tar\.gz)$/.test(asset)
  ) {
    throw new VerifyError(`pi has no release asset for ${key}`)
  }
  const reviewed = entry.archiveSha256
  if (ctx.tested && !isHex64(reviewed)) {
    throw new VerifyError(`the pi manifest has no reviewed digest for ${key}`)
  }
  const base = `https://github.com/earendil-works/pi/releases/download/v${ctx.version}`
  const sums = await fetchText(`${base}/SHA256SUMS`, {
    fetch: ctx.fetch,
    policy: GITHUB_RELEASES,
    signal: ctx.signal,
    maxBytes: SUMS_MAX_BYTES
  })
  const listed = sumsEntry(sums, asset)
  if (!listed) throw new VerifyError(`pi ${ctx.version}'s SHA256SUMS does not list ${asset}`)

  const archive = await download(ctx, `${base}/${asset}`, asset, GITHUB_RELEASES)
  ctx.phase('verifying')
  if (archive.sha256 !== listed) {
    throw new VerifyError(
      `${asset} SHA-256 ${archive.sha256} does not match SHA256SUMS (${listed})`
    )
  }
  if (ctx.tested && archive.sha256 !== reviewed) {
    throw new VerifyError(
      `${asset} SHA-256 ${archive.sha256} does not match the reviewed ${String(reviewed)}`
    )
  }

  const files = await extract(ctx, archive.file, asset.endsWith('.zip') ? 'zip' : 'tar.gz')
  if (files.length === 0) throw new VerifyError(`${asset} is empty`)
  const exe = ctx.platform === 'win32' ? 'pi.exe' : 'pi'
  // Flat (`pi`) or nested (`pi/pi`), as the resolver accepts.
  const executable = [path.join(ctx.payloadDir, exe), path.join(ctx.payloadDir, 'pi', exe)].find(
    (p) => fs.statSync(p, { throwIfNoEntry: false })?.isFile()
  )
  if (!executable) throw new VerifyError(`${asset} has no ${exe}`)
  return { executable, verified: ctx.tested ? 'reviewed' : 'publisher' }
}

// ── Antigravity ───────────────────────────────────────────────────────────────

export const ANTIGRAVITY_REPO = 'google-antigravity/antigravity-cli'

/**
 * An Antigravity release asset ClaudeUI may install: macOS or glibc Linux as a
 * tarball, Windows as a zip, arm64 or x64. The `_musl` builds are not used.
 */
export const ANTIGRAVITY_ASSET =
  /^agy_cli_(?:(?:mac|linux)_(?:arm64|x64)\.tar\.gz|windows_(?:arm64|x64)\.zip)$/

/** The executable in an Antigravity release archive (the official installer names its copy `agy`). */
export function antigravityExecutable(platform: string): string {
  return platform === 'win32' ? 'antigravity.exe' : 'antigravity'
}

/** The release asset built for this host: `agy_cli_<os>_<arch>.<ext>`. */
function antigravityHostAsset(platform: string, arch: string): string {
  const os = platform === 'darwin' ? 'mac' : platform === 'win32' ? 'windows' : 'linux'
  return `agy_cli_${os}_${arch}.${platform === 'win32' ? 'zip' : 'tar.gz'}`
}

/** Google LLC's Apple Developer Team ID, which signs every macOS `agy` release. */
export const ANTIGRAVITY_TEAM_ID = 'EQHXZ8M8AV'

/** A release's API record is small (~20 KB for 1.5.22, most of it release notes). */
const RELEASE_RECORD_MAX_BYTES = 256 * 1024

/**
 * The manifest platform whose release runs on this host: macOS, Linux and
 * Windows on arm64 or x64; null elsewhere.
 */
export function antigravityPlatformKey(platform: string, arch: string): string | null {
  if (
    (platform === 'darwin' || platform === 'linux' || platform === 'win32') &&
    (arch === 'arm64' || arch === 'x64')
  ) {
    return `${platform}-${arch}`
  }
  return null
}

/**
 * The SHA-256 (lowercase hex) GitHub's release API records for exactly one
 * asset named `asset` (`assets[].digest`, `sha256:<hex>`), or null.
 */
export function releaseAssetDigest(release: unknown, asset: string): string | null {
  const assets = (release as { assets?: unknown } | null)?.assets
  if (!Array.isArray(assets)) return null
  const named = assets.filter((a) => (a as { name?: unknown } | null)?.name === asset)
  if (named.length !== 1) return null
  const digest = (named[0] as { digest?: unknown }).digest
  const m = typeof digest === 'string' ? /^sha256:([0-9a-fA-F]{64})$/.exec(digest) : null
  return m ? m[1].toLowerCase() : null
}

async function acquireAntigravity(ctx: AcquireContext): Promise<Acquired> {
  ctx.phase('resolving')
  const key = antigravityPlatformKey(ctx.platform, ctx.arch)
  const entry = key ? platformEntry(ctx.manifest, key) : null
  const asset = entry?.asset
  // The asset must be this host's build, not merely a well-formed name.
  if (
    !entry ||
    typeof asset !== 'string' ||
    !ANTIGRAVITY_ASSET.test(asset) ||
    asset !== antigravityHostAsset(ctx.platform, ctx.arch)
  ) {
    throw new VerifyError(`Antigravity has no release asset for ${ctx.platform}-${ctx.arch}`)
  }
  const name = asset as string
  const reviewed = entry.archiveSha256
  if (ctx.tested && !isHex64(reviewed)) {
    throw new VerifyError(`the Antigravity manifest has no reviewed digest for ${key}`)
  }

  // The reviewed pin needs no API quota. Only an unreviewed version asks GitHub for its hash.
  const digest = ctx.tested ? reviewed : await publishedAgyDigest(ctx, name)
  const archive = await download(
    ctx,
    `https://github.com/${ANTIGRAVITY_REPO}/releases/download/${ctx.version}/${name}`,
    name,
    GITHUB_RELEASES
  )
  ctx.phase('verifying')
  if (archive.sha256 !== digest) {
    const expected = ctx.tested ? `the reviewed ${digest}` : `GitHub's release digest (${digest})`
    throw new VerifyError(`${name} SHA-256 ${archive.sha256} does not match ${expected}`)
  }

  return installAgyArchive(ctx, name, archive.file)
}

async function publishedAgyDigest(ctx: AcquireContext, name: string): Promise<string> {
  let release: unknown
  try {
    release = await fetchJson(
      `https://api.github.com/repos/${ANTIGRAVITY_REPO}/releases/tags/${ctx.version}`,
      {
        fetch: ctx.fetch,
        policy: GITHUB_API,
        headers: { ...GITHUB_API_HEADERS },
        signal: ctx.signal,
        maxBytes: RELEASE_RECORD_MAX_BYTES
      }
    )
  } catch (err) {
    if (isGithubRateLimit(err)) {
      throw new DownloadError(
        `Antigravity ${ctx.version} could not be checked: ${GITHUB_RATE_LIMIT_REASON}`,
        { cause: err }
      )
    }
    throw err
  }
  if ((release as { tag_name?: unknown } | null)?.tag_name !== ctx.version) {
    throw new VerifyError(`GitHub's record for Antigravity ${ctx.version} is not that release`)
  }
  const published = releaseAssetDigest(release, name)
  if (!published) {
    throw new VerifyError(`GitHub lists no SHA-256 digest for Antigravity ${ctx.version}'s ${name}`)
  }

  return published
}

async function installAgyArchive(
  ctx: AcquireContext,
  name: string,
  file: string
): Promise<Acquired> {
  const files = await extract(ctx, file, name.endsWith('.zip') ? 'zip' : 'tar.gz')
  const exe = antigravityExecutable(ctx.platform)
  const bin = files.find((f) => f.entryPath === exe && f.dest !== null)
  if (!bin || bin.dest === null || !fs.statSync(bin.dest).isFile()) {
    throw new VerifyError(`${name} has no ${exe}`)
  }
  if (!ctx.tested) {
    // Nobody reviewed this version's digest, and GitHub's proves integrity
    // only: on macOS, Google must have signed it. Before it ever runs.
    ctx.phase('verifying')
    const signed = await ctx.verifyCodeSignature(bin.dest, {
      platform: ctx.platform,
      teamId: ANTIGRAVITY_TEAM_ID,
      signal: ctx.signal
    })
    if (signed.status === 'refused') {
      throw new VerifyError(
        `Antigravity ${ctx.version} could not be confirmed as Google's build (Developer ID, Team ID ${ANTIGRAVITY_TEAM_ID}): ${signed.reason}`
      )
    }
  }
  if (ctx.platform !== 'win32') fs.chmodSync(bin.dest, 0o755)
  return { executable: bin.dest, verified: ctx.tested ? 'reviewed' : 'publisher' }
}

// ── Claude Code ───────────────────────────────────────────────────────────────

export const CLAUDE_RELEASES = 'https://downloads.claude.ai/claude-code-releases'

/**
 * Anthropic's Apple Developer Team ID, which signs every macOS Claude Code
 * release (read from 2.1.341's signature; the bump checklist re-reads it).
 */
export const ANTHROPIC_TEAM_ID = 'Q6L2SF6YDW'

/** The most a Claude Code binary may be (its manifest states the exact size; 2.1.346's are 298-331 MB). */
export const CLAUDE_MAX_BINARY_BYTES = 1024 * 1024 * 1024

/** A release manifest is small (~3 KB for 2.1.346). */
const CLAUDE_MANIFEST_MAX_BYTES = 256 * 1024

/**
 * The release that runs on this host: macOS, glibc Linux and Windows on arm64
 * or x64 (Anthropic's `<os>-<arch>` names); null elsewhere. musl is not used.
 */
export function claudePlatformKey(platform: string, arch: string): string | null {
  if (
    (platform === 'darwin' || platform === 'linux' || platform === 'win32') &&
    (arch === 'arm64' || arch === 'x64')
  ) {
    return `${platform}-${arch}`
  }
  return null
}

async function acquireClaude(ctx: AcquireContext): Promise<Acquired> {
  ctx.phase('resolving')
  const key = claudePlatformKey(ctx.platform, ctx.arch)
  if (!key) throw new VerifyError(`Claude Code has no release for ${ctx.platform}-${ctx.arch}`)
  const reviewed = platformEntry(ctx.manifest, key)
  if (
    ctx.tested &&
    (!reviewed || !isHex64(reviewed.binarySha256) || !Number.isSafeInteger(reviewed.size))
  ) {
    throw new VerifyError(`the Claude Code manifest has no reviewed digest for ${key}`)
  }

  const release = (await fetchJson(`${CLAUDE_RELEASES}/${ctx.version}/manifest.json`, {
    fetch: ctx.fetch,
    policy: CLAUDE_DOWNLOADS,
    signal: ctx.signal,
    maxBytes: CLAUDE_MANIFEST_MAX_BYTES
  })) as { version?: unknown; platforms?: unknown } | null
  if (release?.version !== ctx.version) {
    throw new VerifyError(`Anthropic's manifest for Claude Code ${ctx.version} is not that release`)
  }
  const platforms = release.platforms
  const listed =
    platforms && typeof platforms === 'object' && Object.hasOwn(platforms, key)
      ? ((platforms as Record<string, unknown>)[key] as {
          checksum?: unknown
          size?: unknown
        } | null)
      : null
  const checksum = listed?.checksum
  const size = listed?.size
  if (!isHex64(checksum) || typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0) {
    throw new VerifyError(`Anthropic lists no ${key} build of Claude Code ${ctx.version}`)
  }
  if (ctx.tested && (checksum !== reviewed?.binarySha256 || size !== reviewed?.size)) {
    throw new VerifyError(
      `Anthropic's ${key} build of Claude Code ${ctx.version} does not match the reviewed digest`
    )
  }
  if (size > CLAUDE_MAX_BINARY_BYTES || size > ctx.budget.remaining) {
    throw new VerifyError(
      `Claude Code ${ctx.version} for ${key} is ${Math.round(size / 1e6)} MB, more than ClaudeUI allows`
    )
  }

  const ext = ctx.platform === 'win32' ? '.exe' : ''
  const name = `claude${ext}`
  const file = await download(
    ctx,
    `${CLAUDE_RELEASES}/${ctx.version}/${key}/${name}`,
    name,
    CLAUDE_DOWNLOADS,
    // Never more than the manifest's size: a longer body stops at that byte.
    size
  )
  ctx.phase('verifying')
  if (file.bytes !== size) {
    throw new VerifyError(
      `Claude Code ${ctx.version}'s download is ${file.bytes} bytes; Anthropic's manifest says ${size}`
    )
  }
  if (file.sha256 !== checksum) {
    throw new VerifyError(
      `Claude Code ${ctx.version}'s SHA-256 ${file.sha256} does not match Anthropic's ${checksum}`
    )
  }
  const official = path.join(ctx.payloadDir, `${OFFICIAL_NAME}${ext}`)
  await renameWithRetry(file.file, official)
  if (ctx.platform !== 'win32') fs.chmodSync(official, 0o755)
  // Before it ever runs: on macOS, Anthropic must have signed it (every version).
  const signed = await ctx.verifyCodeSignature(official, {
    platform: ctx.platform,
    teamId: ANTHROPIC_TEAM_ID,
    signal: ctx.signal
  })
  if (signed.status === 'refused') {
    throw new VerifyError(
      `Claude Code ${ctx.version} could not be confirmed as Anthropic's build (Developer ID, Team ID ${ANTHROPIC_TEAM_ID}): ${signed.reason}`
    )
  }

  ctx.phase('patching')
  let record
  try {
    record = await (ctx.patchClaude ?? patchClaudePayload)({
      payloadDir: ctx.payloadDir,
      version: ctx.version,
      platform: ctx.platform,
      arch: ctx.arch === 'arm64' ? 'arm64' : 'x64',
      signal: ctx.signal
    })
  } catch (err) {
    if (err instanceof ClaudeCannotRunError) throw new VerifyError(err.message, { cause: err })
    throw err
  }
  fs.writeFileSync(
    path.join(ctx.payloadDir, 'version.json'),
    `${JSON.stringify({ version: ctx.version, ...record }, null, 2)}\n`
  )
  return {
    executable: path.join(ctx.payloadDir, `${EXECUTABLE_NAME}${ext}`),
    verified: ctx.tested ? 'reviewed' : 'publisher',
    ...(record.patchSkipped ? { notice: record.patchSkipped } : {})
  }
}

// ── Dispatch ──────────────────────────────────────────────────────────────────

const ACQUIRERS: Partial<Record<HarnessId, (ctx: AcquireContext) => Promise<Acquired>>> = {
  claude: acquireClaude,
  opencode: acquireOpencode,
  pi: acquirePi,
  antigravity: acquireAntigravity
}

/** Download, verify and unpack `ctx.id` into `ctx.payloadDir`. */
export function acquire(ctx: AcquireContext): Promise<Acquired> {
  const run = ACQUIRERS[ctx.id]
  if (!run) return Promise.reject(new VerifyError(`${ctx.id} has no ClaudeUI-managed copy`))
  return run(ctx)
}

/** Errors whose message is already the user-readable reason. */
export function isInstallFailure(err: unknown): err is Error {
  return err instanceof VerifyError || err instanceof DownloadError || err instanceof ArchiveError
}
