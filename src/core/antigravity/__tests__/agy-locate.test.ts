/**
 * @vitest-environment node
 *
 * agy-locate.ts is a thin delegate to the harness resolver (ADR-082):
 * Antigravity runs from ClaudeUI's managed store (with agy's self-updater
 * off) or a System install (resolve-system.test.ts), and nowhere on Windows.
 * A real temp store stands in; the resolver caches, so each test starts from
 * `invalidateHarness()`.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { setHostPaths } from '../../host'
import { harnessEnvVar, invalidateHarness } from '../../harness/resolve'
import { harnessManifest } from '../../harness/manifests'
import { HARNESS_STORE_ENV } from '../../harness/store'
import { fakeHarnessInstall } from '../../../test/helpers/fake-harness'
import { onHostPlatform } from '../../../test/helpers/host-platform'
import { agyBinaryAvailable, locateAgy } from '../agy-locate'

const TESTED = harnessManifest('antigravity').tested
const OVERRIDE = harnessEnvVar('antigravity')
let tmp: string
let store: string
const saved = { store: process.env[HARNESS_STORE_ENV], override: process.env[OVERRIDE] }

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-locate-'))
  store = path.join(tmp, 'store')
  process.env[HARNESS_STORE_ENV] = store
  delete process.env[OVERRIDE]
  setHostPaths({ getAppPath: () => path.join(tmp, 'app') })
  invalidateHarness()
})

afterEach(() => {
  setHostPaths(null)
  if (saved.store === undefined) delete process.env[HARNESS_STORE_ENV]
  else process.env[HARNESS_STORE_ENV] = saved.store
  if (saved.override === undefined) delete process.env[OVERRIDE]
  else process.env[OVERRIDE] = saved.override
  fs.rmSync(tmp, { recursive: true, force: true })
  invalidateHarness()
})

describe('locateAgy', () => {
  it.skipIf(process.platform === 'win32')(
    "runs the tested version from ClaudeUI's store, its self-updater off",
    () => {
      const dir = fakeHarnessInstall(store, 'antigravity', TESTED)
      const bin = path.join(dir, 'antigravity')
      expect(locateAgy()).toEqual({
        launch: { command: bin, args: [], env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } },
        version: TESTED
      })
      expect(agyBinaryAvailable()).toBe(true)
    }
  )

  it('returns null, never throwing, with an empty store', () => {
    expect(() => locateAgy()).not.toThrow()
    expect(locateAgy()).toBeNull()
    expect(agyBinaryAvailable()).toBe(false)
  })

  it('finds nothing on Windows, even with an install in the store', () => {
    fakeHarnessInstall(store, 'antigravity', TESTED)
    onHostPlatform('win32', 'x64', () => {
      invalidateHarness('antigravity')
      expect(locateAgy()).toBeNull()
      expect(agyBinaryAvailable()).toBe(false)
      invalidateHarness('antigravity')
    })
  })
})
