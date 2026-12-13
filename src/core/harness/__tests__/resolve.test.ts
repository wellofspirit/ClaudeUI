/**
 * @vitest-environment node
 *
 * The harness resolver (ADR-082, ADR-127): which executable runs for each
 * harness. Real temp directories stand in for the app root (where an old
 * checkout's vendored copies are proved ignored) and the managed store;
 * `node:fs` is wrapped in pass-through spies only so the cache test can prove
 * a cached answer touches no filesystem at all.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

const { SPIED } = vi.hoisted(() => ({
  SPIED: [
    'statSync',
    'lstatSync',
    'readFileSync',
    'readdirSync',
    'existsSync',
    'realpathSync',
    'accessSync'
  ] as const
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  const spied: Record<string, unknown> = { ...actual }
  for (const name of SPIED) spied[name] = vi.fn(actual[name] as (...args: unknown[]) => unknown)
  return { ...spied, default: spied }
})

import { setHostPaths } from '../../host'
import {
  engineInstalled,
  harnessAvailable,
  harnessEnvVar,
  harnessLaunch,
  harnessUnavailableMessage,
  invalidateHarness,
  managedClaudePath,
  onHarnessChanged,
  resolveHarness
} from '../resolve'
import { harnessManifest } from '../manifests'
import { harnessesConfigPath } from '../selection-store'
import { HARNESS_STORE_ENV } from '../store'
import type { HarnessesConfig, HarnessId } from '../../../shared/harness-types'
import {
  exeName,
  fakeHarnessInstall,
  writeHarnessPayload
} from '../../../test/helpers/fake-harness'
import { onHostPlatform } from '../../../test/helpers/host-platform'

const ENV_VARS = ['claude', 'opencode', 'pi', 'antigravity'].map((id) =>
  harnessEnvVar(id as HarnessId)
)
const TESTED = harnessManifest('opencode').tested
const PI_TESTED = harnessManifest('pi').tested
const AGY_TESTED = harnessManifest('antigravity').tested
const CLAUDE_TESTED = harnessManifest('claude').tested
const UNBUNDLED = ['claude', 'opencode', 'pi'] as const
const LABEL: Record<(typeof UNBUNDLED)[number], string> = {
  claude: 'Claude Code',
  opencode: 'opencode',
  pi: 'pi'
}
const NO_AUTOUPDATE = { DISABLE_AUTOUPDATER: '1' }

/** `CLAUDE_TESTED` with its patch number moved by `delta`. */
function claudePatch(delta: number): string {
  const [major, minor, patch] = CLAUDE_TESTED.split('.').map(Number)
  return `${major}.${minor}.${patch + delta}`
}

let tmp: string
let appRoot: string
let store: string
let appPath: string
const savedEnv: Record<string, string | undefined> = {}
const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

function vendorDir(id: HarnessId): string {
  return path.join(appRoot, 'vendor', `${id}-cli`)
}

function writeSelections(selections: HarnessesConfig['selections']): void {
  fs.mkdirSync(path.dirname(harnessesConfigPath()), { recursive: true })
  fs.writeFileSync(harnessesConfigPath(), JSON.stringify({ selections }))
}

function fsCalls(): number {
  return SPIED.reduce((n, name) => n + vi.mocked(fs[name] as () => unknown).mock.calls.length, 0)
}

function clearFsCalls(): void {
  for (const name of SPIED) vi.mocked(fs[name] as () => unknown).mockClear()
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-resolve-'))
  appRoot = path.join(tmp, 'app')
  store = path.join(tmp, 'store')
  appPath = appRoot
  setHostPaths({ getAppPath: () => appPath })
  for (const name of [...ENV_VARS, HARNESS_STORE_ENV]) savedEnv[name] = process.env[name]
  for (const name of ENV_VARS) delete process.env[name]
  process.env[HARNESS_STORE_ENV] = store
  fs.rmSync(harnessesConfigPath(), { force: true })
  warnSpy.mockClear()
  invalidateHarness()
})

afterEach(() => {
  setHostPaths(null)
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  fs.rmSync(harnessesConfigPath(), { force: true })
  fs.rmSync(tmp, { recursive: true, force: true })
  invalidateHarness()
})

describe('Claude Code (ADR-127)', () => {
  it("runs ClaudeUI's copy of the tested version, with its updater off", () => {
    const dir = fakeHarnessInstall(store, 'claude', CLAUDE_TESTED)
    const bin = path.join(dir, exeName('bun-claude'))
    expect(resolveHarness('claude')).toEqual({
      id: 'claude',
      path: bin,
      launch: { command: bin, args: [], env: NO_AUTOUPDATE },
      dir,
      source: 'managed',
      version: CLAUDE_TESTED
    })
    expect(managedClaudePath()).toBe(bin)
  })

  it('names where the tested copy would be, even when nothing is installed', () => {
    expect(managedClaudePath()).toBe(
      path.join(store, 'claude', CLAUDE_TESTED, exeName('bun-claude'))
    )
  })

  it('skips a directory where the executable should be', () => {
    const dir = fakeHarnessInstall(store, 'claude', CLAUDE_TESTED, { noExecutable: true })
    fs.mkdirSync(path.join(dir, exeName('bun-claude')))
    expect(resolveHarness('claude')).toMatchObject({
      path: null,
      source: 'managed',
      reason: `Claude Code ${CLAUDE_TESTED} in ClaudeUI's store has no executable`
    })
  })

  it('does not fall back to anything when its System choice is unusable', () => {
    fakeHarnessInstall(store, 'claude', CLAUDE_TESTED)
    writeSelections({ claude: { source: 'system' } })
    expect(resolveHarness('claude')).toMatchObject({
      path: null,
      source: 'system',
      reason: 'System detection has not run yet'
    })
  })

  describe('the Tested-pin bridge', () => {
    it('runs the newest installed version in range, with the reason, while Tested is missing', () => {
      fakeHarnessInstall(store, 'claude', claudePatch(1))
      const newest = fakeHarnessInstall(store, 'claude', claudePatch(2))
      // Out of this build's range, and not an install on this host.
      fakeHarnessInstall(store, 'claude', harnessManifest('claude').ceiling)
      fakeHarnessInstall(store, 'claude', '0.1.0')
      fakeHarnessInstall(store, 'claude', claudePatch(3), { record: { arch: 'not-this-arch' } })
      expect(resolveHarness('claude')).toEqual({
        id: 'claude',
        path: path.join(newest, exeName('bun-claude')),
        launch: {
          command: path.join(newest, exeName('bun-claude')),
          args: [],
          env: NO_AUTOUPDATE
        },
        dir: newest,
        source: 'managed',
        version: claudePatch(2),
        reason: `Running Claude Code ${claudePatch(2)}: ${CLAUDE_TESTED} is not installed`
      })
      expect(harnessAvailable('claude')).toBe(true)
    })

    it('applies to an explicit Tested choice too', () => {
      const dir = fakeHarnessInstall(store, 'claude', claudePatch(1))
      writeSelections({ claude: { source: 'managed', version: 'tested' } })
      expect(resolveHarness('claude')).toMatchObject({ dir, version: claudePatch(1) })
    })

    it('ends as soon as Tested is installed', () => {
      fakeHarnessInstall(store, 'claude', claudePatch(1))
      expect(resolveHarness('claude').version).toBe(claudePatch(1))
      const tested = fakeHarnessInstall(store, 'claude', CLAUDE_TESTED)
      invalidateHarness('claude')
      const resolved = resolveHarness('claude')
      expect(resolved).toMatchObject({ dir: tested, version: CLAUDE_TESTED })
      expect(resolved.reason).toBeUndefined()
    })

    it('never bridges an exact choice, even one equal to Tested', () => {
      fakeHarnessInstall(store, 'claude', claudePatch(1))
      writeSelections({ claude: { source: 'managed', version: CLAUDE_TESTED } })
      expect(resolveHarness('claude')).toMatchObject({
        path: null,
        reason: `Claude Code ${CLAUDE_TESTED} is not installed`
      })
    })

    it('resolves to nothing, with the reason, when no version in range is installed', () => {
      fakeHarnessInstall(store, 'claude', harnessManifest('claude').ceiling)
      expect(resolveHarness('claude')).toEqual({
        id: 'claude',
        path: null,
        launch: null,
        dir: null,
        source: 'managed',
        version: null,
        reason: `Claude Code ${CLAUDE_TESTED} is not installed`
      })
    })

    it('is Claude Code only', () => {
      // In range, newer than Tested: a bridge would pick it.
      const [major, minor, patch] = TESTED.split('.').map(Number)
      fakeHarnessInstall(store, 'opencode', `${major}.${minor}.${patch + 1}`)
      expect(resolveHarness('opencode')).toMatchObject({
        path: null,
        reason: `opencode ${TESTED} is not installed`
      })
    })
  })
})

describe('no harness is bundled (ADR-082 §8, ADR-127)', () => {
  it.each(UNBUNDLED)('%s never resolves a vendored copy an old checkout left behind', (id) => {
    writeHarnessPayload(vendorDir(id), id, { versionJson: { version: '1.0.0' } })
    const resolved = resolveHarness(id)
    expect(resolved).toMatchObject({ path: null, launch: null, dir: null, source: 'managed' })
    expect(resolved.reason).toBe(`${LABEL[id]} ${harnessManifest(id).tested} is not installed`)
    expect(harnessAvailable(id)).toBe(false)
    expect(engineInstalled(id)).toBe(false)
  })

  it.each(UNBUNDLED)('%s never resolves a packaged copy either', (id) => {
    const resources = path.join(tmp, 'Resources')
    appPath = path.join(resources, 'app.asar')
    writeHarnessPayload(path.join(resources, `${id}-cli`), id)
    writeHarnessPayload(path.join(resources, 'app.asar.unpacked', 'vendor', `${id}-cli`), id)
    expect(resolveHarness(id).path).toBeNull()
  })

  it.each(['claude', 'opencode'] as const)(
    '%s: a vendored copy does not stand in for a System choice that cannot be used',
    (id) => {
      writeHarnessPayload(vendorDir(id), id)
      writeSelections({ [id]: { source: 'system' } })
      expect(resolveHarness(id)).toMatchObject({
        path: null,
        source: 'system',
        reason: 'System detection has not run yet'
      })
    }
  )

  it.each([
    ['pi', PI_TESTED],
    ['claude', CLAUDE_TESTED]
  ] as const)('%s: an old `bundled` selection reads as Tested from the store', (id, tested) => {
    writeHarnessPayload(vendorDir(id), id)
    writeSelections({ [id]: { source: 'bundled' } } as HarnessesConfig['selections'])
    expect(resolveHarness(id)).toMatchObject({
      path: null,
      source: 'managed',
      reason: `${LABEL[id]} ${tested} is not installed`
    })
    const dir = fakeHarnessInstall(store, id, tested)
    invalidateHarness(id)
    expect(resolveHarness(id)).toMatchObject({ dir, source: 'managed', version: tested })
  })

  it('names the script that installs it in a development tree', () => {
    expect(harnessUnavailableMessage('opencode')).toBe(
      `opencode ${TESTED} is not installed (development: run \`bun run ensure-opencode\` to install it)`
    )
    expect(harnessUnavailableMessage('claude')).toBe(
      `Claude Code ${CLAUDE_TESTED} is not installed (development: run \`bun run ensure-claude\` to install it)`
    )
  })

  it('names the script that installs Antigravity in a development tree', () => {
    expect(harnessAvailable('antigravity')).toBe(false)
    expect(harnessUnavailableMessage('antigravity')).toBe(
      `Antigravity ${AGY_TESTED} is not installed (development: run \`bun run ensure-antigravity\` to install it)`
    )
  })
})

describe('Antigravity', () => {
  it("runs ClaudeUI's copy (the archive's `antigravity[.exe]`) with agy's self-updater off", () => {
    const dir = fakeHarnessInstall(store, 'antigravity', AGY_TESTED)
    const bin = path.join(dir, exeName('antigravity'))
    expect(resolveHarness('antigravity')).toEqual({
      id: 'antigravity',
      path: bin,
      launch: { command: bin, args: [], env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } },
      dir,
      source: 'managed',
      version: AGY_TESTED
    })
    expect(harnessLaunch('antigravity')?.env).toEqual({ AGY_CLI_DISABLE_AUTO_UPDATE: 'true' })
  })

  it('resolves the Windows build, antigravity.exe, from the store', () => {
    onHostPlatform('win32', 'x64', () => {
      const dir = fakeHarnessInstall(store, 'antigravity', AGY_TESTED)
      invalidateHarness('antigravity')
      expect(resolveHarness('antigravity')).toMatchObject({
        path: path.join(dir, 'antigravity.exe'),
        source: 'managed',
        version: AGY_TESTED
      })
      invalidateHarness()
    })
  })

  it('leaves an environment override to its own update policy', () => {
    const bin = writeHarnessPayload(path.join(tmp, 'custom'), 'antigravity')
    process.env[harnessEnvVar('antigravity')] = bin
    expect(resolveHarness('antigravity')).toMatchObject({
      path: bin,
      source: 'env',
      launch: { command: bin, args: [] }
    })
    expect(harnessLaunch('antigravity')).not.toHaveProperty('env')
  })
})

describe('missing everywhere', () => {
  it('resolves to a null path with a reason, never throwing', () => {
    const resolved = resolveHarness('claude')
    expect(resolved).toMatchObject({
      path: null,
      launch: null,
      dir: null,
      source: 'managed',
      version: null
    })
    expect(resolved.reason).toBe(`Claude Code ${CLAUDE_TESTED} is not installed`)
    expect(harnessAvailable('claude')).toBe(false)
  })
})

describe('env override', () => {
  it('wins over everything, resolved against the cwd, version from beside it', () => {
    fakeHarnessInstall(store, 'opencode', TESTED)
    const bin = writeHarnessPayload(path.join(tmp, 'custom'), 'opencode', {
      versionJson: { version: '9.9.9' }
    })
    process.env[harnessEnvVar('opencode')] = path.relative(process.cwd(), bin)
    expect(resolveHarness('opencode')).toMatchObject({
      path: bin,
      source: 'env',
      version: '9.9.9'
    })
    expect(resolveHarness('opencode').reason).toBeUndefined()
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it('falls through, warning once, when it names no file', () => {
    const dir = fakeHarnessInstall(store, 'pi', PI_TESTED)
    const missing = path.join(tmp, 'no-such', exeName('pi'))
    process.env[harnessEnvVar('pi')] = missing
    expect(resolveHarness('pi')).toMatchObject({ dir, source: 'managed' })
    invalidateHarness()
    expect(resolveHarness('pi').dir).toBe(dir)
    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(String(warnSpy.mock.calls[0][0])).toContain(missing)
    expect(String(warnSpy.mock.calls[0][0])).toContain('CLAUDEUI_PI_CLI')
  })

  it('falls through when it names a directory', () => {
    const managed = path.join(
      fakeHarnessInstall(store, 'claude', CLAUDE_TESTED),
      exeName('bun-claude')
    )
    process.env[harnessEnvVar('claude')] = tmp
    expect(resolveHarness('claude').path).toBe(managed)
  })

  it('is re-read when the variable changes, without an invalidation', () => {
    const managed = path.join(
      fakeHarnessInstall(store, 'claude', CLAUDE_TESTED),
      exeName('bun-claude')
    )
    expect(resolveHarness('claude').path).toBe(managed)
    const custom = writeHarnessPayload(path.join(tmp, 'custom'), 'claude')
    process.env[harnessEnvVar('claude')] = custom
    // An override keeps its own update policy: no managed launch env.
    expect(resolveHarness('claude')).toMatchObject({ path: custom, source: 'env' })
    expect(harnessLaunch('claude')).not.toHaveProperty('env')
    delete process.env[harnessEnvVar('claude')]
    expect(resolveHarness('claude').path).toBe(managed)
  })
})

describe('managed selection', () => {
  beforeEach(() => {
    // An old checkout's vendored copy of the very version: never a stand-in.
    writeHarnessPayload(vendorDir('opencode'), 'opencode', { versionJson: { version: TESTED } })
  })

  it('runs the tested version from the store by default', () => {
    const dir = fakeHarnessInstall(store, 'opencode', TESTED)
    expect(resolveHarness('opencode')).toEqual({
      id: 'opencode',
      path: path.join(dir, exeName('opencode')),
      launch: { command: path.join(dir, exeName('opencode')), args: [] },
      dir,
      source: 'managed',
      version: TESTED
    })
  })

  it('resolves to nothing, with the reason, when the tested version is not installed', () => {
    fakeHarnessInstall(store, 'opencode', '1.0.0')
    expect(resolveHarness('opencode')).toEqual({
      id: 'opencode',
      path: null,
      launch: null,
      dir: null,
      source: 'managed',
      version: null,
      reason: `opencode ${TESTED} is not installed`
    })
  })

  it('latest picks the newest valid install by semver', () => {
    // Versions inside this build's [floor, ceiling), derived from the manifest.
    const [major, minor] = harnessManifest('opencode').floor.split('.').map(Number)
    const v = (patch: number, minorOffset = 0) => `${major}.${minor + minorOffset}.${patch}`
    fakeHarnessInstall(store, 'opencode', v(1, 1))
    fakeHarnessInstall(store, 'opencode', `${v(8, 1)}-beta.1`)
    const newest = fakeHarnessInstall(store, 'opencode', v(8, 1))
    // Newer, but not an install: another host's record, and no record at all.
    fakeHarnessInstall(store, 'opencode', v(0, 2), { record: { arch: 'not-this-arch' } })
    fakeHarnessInstall(store, 'opencode', v(0, 3), { record: null })
    writeSelections({ opencode: { source: 'managed', version: 'latest' } })
    expect(resolveHarness('opencode')).toMatchObject({
      dir: newest,
      source: 'managed',
      version: v(8, 1)
    })
  })

  it("latest never picks a version past this build's ceiling or below its floor", () => {
    // The store is shared by every ClaudeUI build: a newer build's next major
    // (opencode 2.x) must not become this build's "Latest" (2026-10-06 incident:
    // a 1.x adapter launched 2.0.24 and it migrated the user's opencode DB).
    const { floor, ceiling } = harnessManifest('opencode')
    const inRange = fakeHarnessInstall(store, 'opencode', floor)
    fakeHarnessInstall(store, 'opencode', ceiling)
    fakeHarnessInstall(store, 'opencode', '9.0.0')
    fakeHarnessInstall(store, 'opencode', '0.1.0')
    writeSelections({ opencode: { source: 'managed', version: 'latest' } })
    expect(resolveHarness('opencode')).toMatchObject({
      dir: inRange,
      source: 'managed',
      version: floor
    })
  })

  it('latest with nothing installed resolves to nothing, with a reason', () => {
    const { floor, ceiling } = harnessManifest('opencode')
    // Only versions this build cannot run.
    fakeHarnessInstall(store, 'opencode', ceiling)
    writeSelections({ opencode: { source: 'managed', version: 'latest' } })
    expect(resolveHarness('opencode')).toMatchObject({
      path: null,
      source: 'managed',
      reason: `No version of opencode from ${floor} up to, not including, ${ceiling} is installed`
    })
  })

  it('an explicit version runs exactly that version, or nothing, naming it', () => {
    const dir = fakeHarnessInstall(store, 'pi', '0.80.0', { nested: true })
    writeHarnessPayload(vendorDir('pi'), 'pi')
    writeSelections({ pi: { source: 'managed', version: '0.80.0' } })
    expect(resolveHarness('pi')).toMatchObject({
      path: path.join(dir, 'pi', exeName('pi')),
      dir: path.join(dir, 'pi'),
      source: 'managed',
      version: '0.80.0'
    })

    writeSelections({ pi: { source: 'managed', version: '0.81.0' } })
    invalidateHarness('pi')
    expect(resolveHarness('pi')).toMatchObject({
      path: null,
      source: 'managed',
      reason: 'pi 0.81.0 is not installed'
    })
  })

  it('finds pi flat in its version directory too (nested: above)', () => {
    const flat = fakeHarnessInstall(store, 'pi', PI_TESTED)
    expect(resolveHarness('pi').path).toBe(path.join(flat, exeName('pi')))
  })

  it('an install without its executable resolves to nothing, with a reason', () => {
    fakeHarnessInstall(store, 'opencode', TESTED, { noExecutable: true })
    expect(resolveHarness('opencode')).toMatchObject({
      path: null,
      source: 'managed',
      reason: `opencode ${TESTED} in ClaudeUI's store has no executable`
    })
  })
})

describe('system selection', () => {
  // The System source in depth: resolve-system.test.ts.
  it('resolves to nothing until detection has run', () => {
    writeSelections({ opencode: { source: 'system' } })
    expect(resolveHarness('opencode')).toMatchObject({
      path: null,
      source: 'system',
      reason: 'System detection has not run yet'
    })
  })
})

describe('caching', () => {
  it('answers a second time without touching the filesystem', () => {
    fakeHarnessInstall(store, 'claude', CLAUDE_TESTED)
    fakeHarnessInstall(store, 'opencode', '1.0.0')
    fakeHarnessInstall(store, 'pi', PI_TESTED)
    writeSelections({ opencode: { source: 'managed', version: 'latest' } })
    for (const id of ['claude', 'opencode', 'pi'] as const) {
      resolveHarness(id)
      harnessAvailable(id)
    }

    clearFsCalls()
    for (const id of ['claude', 'opencode', 'pi'] as const) {
      resolveHarness(id)
      harnessAvailable(id)
      engineInstalled(id)
    }
    expect(fsCalls()).toBe(0)
  })

  it('keeps a stale answer until invalidated, then re-resolves and notifies', () => {
    expect(resolveHarness('opencode').path).toBeNull()
    const dir = fakeHarnessInstall(store, 'opencode', TESTED)
    // Installed behind the cache: not seen yet (the accepted staleness).
    expect(resolveHarness('opencode').path).toBeNull()

    const changed: HarnessId[] = []
    const off = onHarnessChanged((id) => changed.push(id))
    invalidateHarness('opencode')
    expect(changed).toEqual(['opencode'])
    expect(resolveHarness('opencode')).toMatchObject({ dir, source: 'managed' })

    invalidateHarness()
    expect(changed).toEqual(['opencode', 'claude', 'opencode', 'pi', 'antigravity'])
    off()
    invalidateHarness('pi')
    expect(changed).toHaveLength(5)
  })

  it('returns a frozen resolution callers cannot corrupt', () => {
    expect(Object.isFrozen(resolveHarness('claude'))).toBe(true)
  })
})

describe('engineInstalled', () => {
  it('answers for every harness, claude included, and false for anything else', () => {
    expect(engineInstalled('claude')).toBe(false)
    fakeHarnessInstall(store, 'claude', CLAUDE_TESTED)
    invalidateHarness()
    expect(engineInstalled('claude')).toBe(true)
    expect(engineInstalled('opencode')).toBe(false)
    fakeHarnessInstall(store, 'opencode', TESTED)
    invalidateHarness('opencode')
    expect(engineInstalled('opencode')).toBe(true)
    expect(engineInstalled('gemini')).toBe(false)
    expect(engineInstalled(undefined)).toBe(false)
  })
})

describe('launch', () => {
  it('is a native launch of the path for every source, and null with it', () => {
    const dir = fakeHarnessInstall(store, 'pi', PI_TESTED)
    expect(harnessLaunch('pi')).toEqual({ command: path.join(dir, exeName('pi')), args: [] })

    const custom = writeHarnessPayload(path.join(tmp, 'custom'), 'pi')
    process.env[harnessEnvVar('pi')] = custom
    expect(harnessLaunch('pi')).toEqual({ command: custom, args: [] })

    const claude = path.join(
      fakeHarnessInstall(store, 'claude', CLAUDE_TESTED),
      exeName('bun-claude')
    )
    expect(harnessLaunch('claude')).toEqual({ command: claude, args: [], env: NO_AUTOUPDATE })

    expect(harnessLaunch('opencode')).toBeNull()
    expect(resolveHarness('opencode').launch).toBeNull()
  })

  it('is frozen with the resolution', () => {
    fakeHarnessInstall(store, 'opencode', TESTED)
    const launch = harnessLaunch('opencode')!
    expect(Object.isFrozen(launch)).toBe(true)
    expect(Object.isFrozen(launch.args)).toBe(true)
    expect(resolveHarness('opencode').launch).toBe(launch)
  })
})
