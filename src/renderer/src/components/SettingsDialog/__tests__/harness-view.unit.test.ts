import { describe, expect, it } from 'vitest'
import type {
  HarnessStateEntry,
  HarnessUpdatesView,
  HarnessVersionsResult
} from '../../../../../shared/harness-types'
import {
  autoLatestWarning,
  installPanelRows,
  otherInstalls,
  choiceLabel,
  exactVersions,
  missingManagedVersion,
  progressPercent,
  progressText,
  installNeeded,
  rowLine,
  systemOffReason,
  systemVerdict,
  chatgptDisconnectText
} from '../harness-view'

function pi(patch: Partial<HarnessStateEntry> = {}): HarnessStateEntry {
  return {
    id: 'pi',
    manifest: { tested: '0.87.4', floor: '0.87.4', ceiling: '1.0.0' },
    selection: { source: 'managed', version: 'tested' },
    resolved: {
      source: 'managed',
      version: '0.87.4',
      path: '/opt/store/pi/0.87.4/pi',
      available: true
    },
    system: { detectedAt: null, installs: [], choice: { kind: 'fallback', reason: 'none' } },
    managed: [{ version: '0.87.4', verified: 'reviewed', installedAt: '2026-09-29T00:00:00.000Z' }],
    installable: true,
    ...patch
  }
}

const upstream: HarnessVersionsResult = {
  status: 'ok',
  id: 'pi',
  latest: '0.88.0',
  available: ['0.88.0', '0.87.10', '0.87.4']
}

describe('missingManagedVersion', () => {
  it('is null while the selected version is installed, or the source is System', () => {
    expect(missingManagedVersion(pi())).toBeNull()
    expect(
      missingManagedVersion(pi({ selection: { source: 'system', version: '0.88.0' }, managed: [] }))
    ).toBeNull()
  })

  it('names Tested when the store lacks it', () => {
    expect(missingManagedVersion(pi({ managed: [] }))).toEqual({
      request: '0.87.4',
      version: '0.87.4'
    })
  })

  it('names an exact version the store lacks', () => {
    expect(
      missingManagedVersion(pi({ selection: { source: 'managed', version: '0.88.0' } }))
    ).toEqual({ request: '0.88.0', version: '0.88.0' })
  })

  it("Latest is missing only when nothing is installed, and asks for upstream's newest", () => {
    const latest = { source: 'managed' as const, version: 'latest' }
    expect(missingManagedVersion(pi({ selection: latest }), upstream)).toBeNull()
    expect(missingManagedVersion(pi({ selection: latest, managed: [] }), upstream)).toEqual({
      request: '0.88.0',
      version: '0.88.0'
    })
    expect(missingManagedVersion(pi({ selection: latest, managed: [] }))).toEqual({
      request: 'latest',
      version: null
    })
  })
})

describe('the version dropdown', () => {
  it('lists upstream releases and installed versions once each, newest first', () => {
    const entry = pi({
      managed: [
        { version: '0.87.9', verified: 'publisher', installedAt: '2026-09-29T00:00:00.000Z' },
        { version: '0.87.4', verified: 'reviewed', installedAt: '2026-09-29T00:00:00.000Z' }
      ]
    })
    // 0.87.10 sorts above 0.87.9: a numeric collation, not a string one.
    expect(exactVersions(entry, upstream)).toEqual(['0.88.0', '0.87.10', '0.87.9', '0.87.4'])
  })

  it('orders in semver: a release above its pre-releases', () => {
    const entry = pi({
      managed: [
        { version: '3.9.1-pre.13', verified: 'publisher', installedAt: '2026-09-29T00:00:00.000Z' }
      ]
    })
    const versions: HarnessVersionsResult = {
      status: 'ok',
      id: 'pi',
      latest: '3.9.1',
      available: ['3.9.1-pre.2', '3.9.1', '3.9.0']
    }
    expect(exactVersions(entry, versions)).toEqual([
      '3.9.1',
      '3.9.1-pre.13',
      '3.9.1-pre.2',
      '3.9.0'
    ])
  })

  it('reads the ClaudeUI choice as the trigger shows it', () => {
    expect(choiceLabel(pi(), 'tested')).toBe('Tested · 0.87.4')
    expect(choiceLabel(pi(), 'latest', upstream)).toBe('Latest · 0.87.4')
    expect(choiceLabel(pi({ managed: [] }), 'latest', upstream)).toBe('Latest · 0.88.0')
    expect(choiceLabel(pi({ managed: [] }), 'latest')).toBe('Latest')
    expect(choiceLabel(pi(), '0.87.10')).toBe('0.87.10')
  })
})

describe('the row line (one line, the active side only)', () => {
  /** What the resolver answers when nothing runs (ADR-082 §8, ADR-127: nothing bundled). */
  const nothing = (
    source: 'managed' | 'system',
    reason: string
  ): HarnessStateEntry['resolved'] => ({
    source,
    version: null,
    path: null,
    available: false,
    reason
  })

  it("ClaudeUI's copy says so, with the running path only in the title", () => {
    const line = rowLine(pi())
    expect(line).toMatchObject({
      state: 'running',
      text: "ClaudeUI's copy · 0.87.4",
      tone: 'normal'
    })
    expect(line.title).toContain('/opt/store/pi/0.87.4/pi')
    expect(line.text).not.toContain('/opt')
  })

  it('an empty store is the actionable state: "<v> is not installed" with Install', () => {
    const entry = pi({ managed: [], resolved: nothing('managed', 'pi 0.87.4 is not installed') })
    expect(installNeeded(entry)).toEqual({ request: '0.87.4', version: '0.87.4' })
    expect(rowLine(entry)).toEqual({
      state: 'not-installed',
      text: '0.87.4 is not installed',
      tone: 'warning',
      title: 'pi 0.87.4 is not installed'
    })
  })

  it('never mentions a bundled copy', () => {
    for (const id of ['claude', 'opencode', 'pi'] as const) {
      const entry = pi({
        id,
        managed: [],
        resolved: nothing('managed', `${id} 0.87.4 is not installed`)
      })
      expect(rowLine(entry).text).not.toMatch(/bundled/i)
      expect(rowLine(pi({ id })).text).not.toMatch(/bundled/i)
    }
  })

  it('a selected version that is not installed is the actionable state', () => {
    const entry = pi({
      selection: { source: 'managed', version: '0.88.0' },
      resolved: nothing('managed', 'pi 0.88.0 is not installed')
    })
    expect(installNeeded(entry)).toEqual({ request: '0.88.0', version: '0.88.0' })
    expect(rowLine(entry)).toMatchObject({
      state: 'not-installed',
      text: '0.88.0 is not installed',
      tone: 'warning'
    })
  })

  it('a harness ClaudeUI cannot install here offers no install: the line says why it does not run', () => {
    const entry = pi({
      id: 'antigravity',
      manifest: { tested: '1.5.25', floor: '1.5.25', ceiling: '2.0.0' },
      managed: [],
      resolved: nothing('managed', 'Antigravity 1.5.25 is not installed'),
      installable: false
    })
    expect(installNeeded(entry)).toBeNull()
    expect(rowLine(entry)).toMatchObject({
      state: 'unavailable',
      text: 'Antigravity 1.5.25 is not installed',
      tone: 'danger'
    })
  })

  it('an environment override runs instead and offers no install', () => {
    const entry = pi({
      managed: [],
      resolved: { source: 'env', version: '9.9.9', path: '/dev/pi', available: true }
    })
    expect(installNeeded(entry)).toBeNull()
    expect(rowLine(entry)).toMatchObject({
      state: 'running',
      text: 'Environment override · 9.9.9'
    })
  })

  describe("Claude Code's copy says which voice runs (ADR-127)", () => {
    const claude = (over: Partial<HarnessStateEntry> = {}): HarnessStateEntry =>
      pi({
        id: 'claude',
        manifest: { tested: '2.1.353', floor: '2.1.334', ceiling: '3.0.0' },
        resolved: {
          source: 'managed',
          version: '2.1.353',
          path: '/opt/store/claude/2.1.353/bun-claude',
          available: true
        },
        managed: [
          { version: '2.1.353', verified: 'reviewed', installedAt: '2026-12-12T00:00:00.000Z' }
        ],
        ...over
      })

    it('cloud voice when the dictate patch is in', () => {
      expect(rowLine(claude({ patches: ['dictate'] }))).toMatchObject({
        state: 'running',
        text: "ClaudeUI's copy · 2.1.353 · cloud voice",
        tone: 'normal'
      })
    })

    it('on-device voice, with the reason in the title, when the patch was skipped', () => {
      const skipped = 'ClaudeUI could not apply its voice patch (pattern not found).'
      const line = rowLine(claude({ patches: [], patchSkipped: skipped }))
      expect(line).toMatchObject({
        state: 'running',
        text: "ClaudeUI's copy · 2.1.353 · on-device voice (voice patch skipped)",
        tone: 'warning'
      })
      expect(line.title).toContain(skipped)
      expect(line.title).toContain('/opt/store/claude/2.1.353/bun-claude')
    })

    it('the Tested-pin bridge offers the install and says what runs meanwhile', () => {
      const entry = claude({
        patches: ['dictate'],
        managed: [
          { version: '2.1.339', verified: 'reviewed', installedAt: '2026-12-01T00:00:00.000Z' }
        ],
        resolved: {
          source: 'managed',
          version: '2.1.339',
          path: '/opt/store/claude/2.1.339/bun-claude',
          available: true,
          reason: 'Running Claude Code 2.1.339: 2.1.353 is not installed'
        }
      })
      expect(installNeeded(entry)).toEqual({ request: '2.1.353', version: '2.1.353' })
      const line = rowLine(entry)
      expect(line).toMatchObject({
        state: 'not-installed',
        text: '2.1.353 is not installed · running 2.1.339',
        tone: 'warning'
      })
      expect(line.title).toContain('Running Claude Code 2.1.339: 2.1.353 is not installed')
    })

    it('a System install runs unmodified, on on-device voice', () => {
      const line = rowLine(
        claude({
          selection: { source: 'system' },
          resolved: {
            source: 'system',
            version: '2.1.353',
            path: '/usr/local/bin/claude',
            available: true
          }
        })
      )
      expect(line.text).toBe(
        '/usr/local/bin/claude · 2.1.353, the version ClaudeUI tested · runs unmodified: on-device voice'
      )
    })

    it('a missing Tested copy offers Install like the others', () => {
      const entry = claude({
        managed: [],
        resolved: nothing('managed', 'Claude Code 2.1.353 is not installed')
      })
      expect(installNeeded(entry)).toEqual({ request: '2.1.353', version: '2.1.353' })
      expect(rowLine(entry)).toMatchObject({ state: 'not-installed', tone: 'warning' })
    })
  })

  it('System reads the path and how the version compares with the one ClaudeUI tested', () => {
    const system = pi({
      selection: { source: 'system', version: 'tested' },
      resolved: {
        source: 'system',
        version: '0.88.0',
        path: '/opt/tools/lib/pi/cli.js',
        displayPath: '/opt/tools/bin/pi',
        available: true
      }
    })
    expect(rowLine(system).text).toBe(
      '/opt/tools/bin/pi · 0.88.0, newer than the 0.87.4 ClaudeUI tested'
    )
    expect(systemVerdict(system)).toBe('untested')
    expect(systemVerdict(pi())).toBeNull()
  })

  it.each(['pi', 'claude'] as const)(
    '%s: an unusable System selection says why, and nothing runs instead',
    (id) => {
      const reason = `${id} 0.80.0 is older than 0.87.4, the oldest ClaudeUI supports`
      expect(
        rowLine(pi({ id, selection: { source: 'system' }, resolved: nothing('system', reason) }))
      ).toMatchObject({ state: 'unavailable', text: reason, tone: 'danger' })
    }
  )

  it('an unavailable harness says so', () => {
    expect(
      rowLine(
        pi({
          // The version is in the store, but its executable is gone.
          resolved: { source: 'managed', version: null, path: null, available: false, reason: 'x' }
        })
      )
    ).toMatchObject({ state: 'unavailable', text: 'x', tone: 'danger' })
  })
})

describe("the System segment's tooltip", () => {
  it('says nothing was found, or why what was found is unusable', () => {
    expect(
      systemOffReason(
        pi({
          system: {
            detectedAt: '2026-09-30T00:00:00.000Z',
            installs: [],
            choice: { kind: 'fallback', reason: 'r' }
          }
        })
      )
    ).toBe('No pi found on this computer')
    expect(
      systemOffReason(
        pi({
          system: {
            detectedAt: '2026-09-30T00:00:00.000Z',
            installs: [
              {
                displayPath: '/opt/tools/bin/pi',
                version: '0.1.0',
                verdict: 'too-old',
                installKind: 'npm'
              }
            ],
            choice: { kind: 'fallback', reason: 'No usable System pi found: too old' }
          }
        })
      )
    ).toBe('No usable System pi found: too old')
    expect(
      systemOffReason(
        pi({
          system: {
            detectedAt: null,
            installs: [],
            choice: { kind: 'ok', displayPath: '/x', version: '0.87.4' }
          }
        })
      )
    ).toBeUndefined()
  })
})

describe('progress', () => {
  it('reports bytes while downloading and the phase otherwise', () => {
    const p = { id: 'pi' as const, version: '0.88.0' }
    expect(
      progressText({ ...p, phase: 'downloading', receivedBytes: 1572864, totalBytes: 3145728 })
    ).toBe('Downloading 1.5 MB of 3.0 MB')
    expect(
      progressPercent({ ...p, phase: 'downloading', receivedBytes: 1572864, totalBytes: 3145728 })
    ).toBe(50)
    expect(progressPercent({ ...p, phase: 'downloading', receivedBytes: 10 })).toBeNull()
    expect(progressText({ ...p, phase: 'verifying' })).toBe('Verifying')
    expect(progressText({ ...p, phase: 'failed', reason: 'checksum mismatch' })).toBe(
      'Failed: checksum mismatch'
    )
  })
})

// ── Updates (ADR-082 §6) ──────────────────────────────────────────────

function updates(patch: Partial<HarnessUpdatesView> = {}): HarnessUpdatesView {
  return {
    mode: 'ask',
    available: [
      { id: 'opencode', from: '1.18.40', to: '1.18.41', choice: 'latest' },
      { id: 'pi', from: '0.87.1', to: '0.87.4', choice: 'tested' }
    ],
    status: { running: false, results: [] },
    ...patch
  }
}

describe('autoLatestWarning', () => {
  const opencode = (version: string, source: 'managed' | 'system' = 'managed'): HarnessStateEntry =>
    pi({ id: 'opencode', selection: { source, version } })

  it('warns for a ClaudeUI copy on Latest under Automatically only', () => {
    expect(autoLatestWarning(opencode('latest'), 'auto')).toBe(true)
    expect(autoLatestWarning(opencode('latest'), 'ask')).toBe(false)
    expect(autoLatestWarning(opencode('tested'), 'auto')).toBe(false)
    expect(autoLatestWarning(opencode('1.18.40'), 'auto')).toBe(false)
    expect(autoLatestWarning(opencode('latest', 'system'), 'auto')).toBe(false)
  })
})

describe('installPanelRows (S7b)', () => {
  it('lists installs outside the update flow, in flight, failed and finished, in harness order', () => {
    const view = updates()
    const rowsOf = installPanelRows(
      view,
      [
        { id: 'opencode', version: '1.18.32', phase: 'failed', reason: 'no network' },
        { id: 'opencode', version: '1.18.31', phase: 'downloading', receivedBytes: 5 },
        { id: 'pi', version: '0.87.4', phase: 'downloading' }
      ],
      [
        { id: 'claude', version: '9.9.9' },
        { id: 'opencode', version: '1.18.31' }
      ]
    )
    expect(rowsOf.map((r) => [r.id, r.version, r.state])).toEqual([
      ['claude', '9.9.9', 'installed'],
      ['opencode', '1.18.32', 'failed'],
      ['opencode', '1.18.31', 'installing']
    ])
    expect(rowsOf[1].reason).toBe('no network')
    // pi 0.87.4 is an available update: it is an update row, not an install row.
    expect(otherInstalls(view, [{ id: 'pi', version: '0.87.4' }])).toEqual([])
  })
})

describe('chatgptDisconnectText (ADR-082 §8, S7e)', () => {
  const running =
    (...ids: string[]) =>
    (engine: string): boolean =>
      ids.includes(engine)

  it('names every harness that runs, and the ones whose own sign-in stays', () => {
    expect(chatgptDisconnectText(running('pi', 'opencode'))).toBe(
      'ClaudeUI’s ChatGPT sign-in is removed from pi and opencode. Where ChatGPT is switched off for pi or opencode, a sign-in made there directly stays.'
    )
    expect(chatgptDisconnectText(running('opencode'))).toBe(
      'ClaudeUI’s ChatGPT sign-in is removed from opencode. Where ChatGPT is switched off for opencode, a sign-in made there directly stays.'
    )
  })

  it('a harness that does not use ChatGPT sign-in is not named; none running says nothing', () => {
    expect(chatgptDisconnectText(running('claude'))).toBeUndefined()
    expect(chatgptDisconnectText(running())).toBeUndefined()
  })
})
