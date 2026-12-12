/**
 * @vitest-environment node
 *
 * Claude Code's boot install (ADR-127): what it fetches for each selection, and
 * that it runs once, never under the test switch or an override, and never
 * rejects. The selection, the store and the installer are injected.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { HarnessInstallResult, HarnessSelection } from '../../../../shared/harness-types'
import { DISABLE_DETECTION_ENV } from '../../detect/scheduler'
import { harnessManifest } from '../../manifests'
import {
  claudeBootInstallTarget,
  resetClaudeBootInstallForTests,
  startClaudeBootInstall,
  type ClaudeBootInstallDeps
} from '../claude-boot-install'

vi.mock('../../../services/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}))

const { tested: TESTED, ceiling: CEILING } = harnessManifest('claude')
const managed = (version?: string): HarnessSelection => ({
  source: 'managed',
  ...(version ? { version } : {})
})

function deps(over: Partial<ClaudeBootInstallDeps> = {}): ClaudeBootInstallDeps {
  return {
    env: {},
    selection: () => managed('tested'),
    installable: () => true,
    installed: () => [],
    skipped: () => undefined,
    cannotRun: () => null,
    recordCannotRun: vi.fn(),
    install: vi.fn(async (version: string): Promise<HarnessInstallResult> => ({
      status: 'installed',
      id: 'claude',
      version,
      verified: 'reviewed'
    })),
    ...over
  }
}

afterEach(() => resetClaudeBootInstallForTests())

describe('claudeBootInstallTarget', () => {
  it('is the Tested version on a fresh profile, a default or explicit Tested choice', () => {
    expect(claudeBootInstallTarget(deps())).toBe(TESTED)
    expect(claudeBootInstallTarget(deps({ selection: () => managed() }))).toBe(TESTED)
  })

  it('is the new Tested pin while only other versions are installed (the bridge runs one)', () => {
    const [major, minor, patch] = TESTED.split('.').map(Number)
    const other = `${major}.${minor}.${patch + 1}`
    expect(claudeBootInstallTarget(deps({ installed: () => [other, '0.1.0', CEILING] }))).toBe(
      TESTED
    )
  })

  it('is nothing when the selected version is installed', () => {
    expect(claudeBootInstallTarget(deps({ installed: () => [TESTED] }))).toBeNull()
    expect(
      claudeBootInstallTarget(
        deps({ selection: () => managed('2.1.999'), installed: () => ['2.1.999'] })
      )
    ).toBeNull()
  })

  it('is a missing exact choice', () => {
    expect(
      claudeBootInstallTarget(
        deps({ selection: () => managed('2.1.999'), installed: () => [TESTED] })
      )
    ).toBe('2.1.999')
  })

  it('is Latest only when no version in range is installed', () => {
    const latest = deps({ selection: () => managed('latest') })
    expect(claudeBootInstallTarget(latest)).toBe('latest')
    expect(claudeBootInstallTarget({ ...latest, installed: () => [CEILING] })).toBe('latest')
    expect(claudeBootInstallTarget({ ...latest, installed: () => [TESTED] })).toBeNull()
  })

  it('is nothing for a System choice, an override, or a host ClaudeUI cannot install on', () => {
    expect(claudeBootInstallTarget(deps({ selection: () => ({ source: 'system' }) }))).toBeNull()
    expect(claudeBootInstallTarget(deps({ env: { CLAUDEUI_CLAUDE_CLI: '/x/claude' } }))).toBeNull()
    expect(claudeBootInstallTarget(deps({ installable: () => false }))).toBeNull()
  })
})

describe('never fetches the same thing at every boot', () => {
  const [major, minor, patch] = TESTED.split('.').map(Number)
  const older = `${major}.${minor}.${patch - 1}`

  it('leaves a skipped Tested version alone while another version runs', () => {
    const skipped = deps({ skipped: () => TESTED, installed: () => [older] })
    expect(claudeBootInstallTarget(skipped)).toBeNull()
    // With nothing to run meanwhile, Claude Code would be down: it installs anyway.
    expect(claudeBootInstallTarget({ ...skipped, installed: () => [] })).toBe(TESTED)
  })

  it('does not download again a version an earlier boot found cannot run here', () => {
    expect(claudeBootInstallTarget(deps({ cannotRun: () => TESTED }))).toBeNull()
    expect(claudeBootInstallTarget(deps({ cannotRun: () => '2.0.0' }))).toBe(TESTED)
  })

  it('records a version that cannot run on this computer, and nothing else', async () => {
    for (const [reason, recorded] of [
      [`Claude Code ${TESTED} cannot run on this computer (exited (4)).`, true],
      ['Could not reach downloads.claude.ai', false]
    ] as const) {
      resetClaudeBootInstallForTests()
      const d = deps({
        install: vi.fn(async (version: string): Promise<HarnessInstallResult> => ({
          status: 'failed',
          id: 'claude',
          version,
          reason
        }))
      })
      await startClaudeBootInstall(d)
      if (recorded) expect(d.recordCannotRun).toHaveBeenCalledWith(TESTED)
      else expect(d.recordCannotRun).not.toHaveBeenCalled()
    }
  })
})

describe('startClaudeBootInstall', () => {
  it('installs the missing version once per boot', async () => {
    const d = deps()
    await expect(startClaudeBootInstall(d)).resolves.toMatchObject({ status: 'installed' })
    expect(d.install).toHaveBeenCalledExactlyOnceWith(TESTED)
    expect(startClaudeBootInstall(d)).toBeNull()
    expect(d.install).toHaveBeenCalledTimes(1)
  })

  it('does nothing under the test switch', () => {
    const d = deps({ env: { [DISABLE_DETECTION_ENV]: '1' } })
    expect(startClaudeBootInstall(d)).toBeNull()
    expect(d.install).not.toHaveBeenCalled()
  })

  it('does nothing when nothing is missing', () => {
    const d = deps({ installed: () => [TESTED] })
    expect(startClaudeBootInstall(d)).toBeNull()
    expect(d.install).not.toHaveBeenCalled()
  })

  it('never rejects: a throwing installer answers failed', async () => {
    const d = deps({
      install: vi.fn(async () => {
        throw new Error('offline')
      })
    })
    await expect(startClaudeBootInstall(d)).resolves.toEqual({
      status: 'failed',
      id: 'claude',
      version: TESTED,
      reason: 'offline'
    })
  })
})
