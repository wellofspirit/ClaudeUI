/**
 * @vitest-environment node
 *
 * Canonical-freshness seeds — SyncCore phase 4b Part A (A3/A4).
 *
 * These four fields have no event to be built from: before the cutover the
 * snapshot came from the desktop renderer, which had read all of them during its
 * own hydration, so canonical never needed them. After the cutover a phone that
 * connects to a freshly-booted desktop gets whatever CORE knows — and "empty
 * sidebar, default theme, no recents" is what it would get without this module.
 *
 * The sources are mocked, so what is actually asserted is the CONTRACT: which
 * fields are seeded, from which reader, and that a failing read degrades to the
 * pre-4b empty value instead of taking app boot down with it.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'
import {
  fabricateRepo,
  fabricateWorktree,
  makeScratchDir
} from '../../../test/helpers/fabricated-worktree'

const {
  pruneOrphanClaudeSessionMeta,
  claudeSessionsWithNoRecord,
  loadSettings,
  loadSessionConfig,
  loadClaudePermissions,
  readClaudeSandboxState,
  claudeSandboxSupported,
  listDirectories,
  listOpencodeSessionsGlobal,
  listPiSessionsGlobal,
  listAgySessionsGlobal
} = vi.hoisted(() => ({
  pruneOrphanClaudeSessionMeta: vi.fn(),
  claudeSessionsWithNoRecord: vi.fn((_ids: readonly string[]): string[] => []),
  loadSettings: vi.fn(),
  loadSessionConfig: vi.fn(),
  loadClaudePermissions: vi.fn(),
  readClaudeSandboxState: vi.fn(),
  claudeSandboxSupported: vi.fn(() => true),
  listDirectories: vi.fn(),
  listOpencodeSessionsGlobal: vi.fn(),
  listPiSessionsGlobal: vi.fn(),
  listAgySessionsGlobal: vi.fn()
}))

vi.mock('../ui-config', () => ({
  loadSettings,
  loadSessionConfig
}))
vi.mock('../session-meta-prune', () => ({
  pruneOrphanClaudeSessionMeta,
  claudeSessionsWithNoRecord
}))
vi.mock('../claude-settings', () => ({ loadClaudePermissions }))
vi.mock('../claude-sandbox-settings', () => ({
  readClaudeSandboxState,
  claudeSandboxSupported
}))
vi.mock('../session-history', () => ({ listDirectories }))
// F6 moved the per-client three-query merge into this module, so both other
// engines' list sources are mocked here too — unmocked they read the real
// ~/.pi and the developer's own opencode server.
vi.mock('../opencode-session-list', () => ({ listOpencodeSessionsGlobal }))
vi.mock('../pi-session-list', () => ({ listPiSessionsGlobal }))
// ...and Antigravity's, which would ask the developer's own agy.
vi.mock('../antigravity-session-list', () => ({ listAgySessionsGlobal }))
vi.mock('../logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}))

import {
  seedCanonicalAppState,
  refreshCanonicalDirectories,
  listAllDirectories,
  resetDirectoryRefreshStateForTests
} from '../sync-seed'
import { syncCore } from '../sync-host'
import { DEFAULT_SANDBOX } from '../../../shared/types/engine-config'
import { forgetLinkedWorktrees } from '../worktree-root'
import { dispatchLedger } from '../dispatch-target-ledger'
import { updateDispatchTarget } from '../db'

const CLAUDE_SESSION = {
  sessionId: 'cl-1',
  cwd: '/repo',
  projectKey: '-repo',
  title: 'claude',
  timestamp: 1,
  lastActivityAt: 1,
  engineId: 'claude' as const
}
const DIRS = [{ cwd: '/repo', projectKey: '-repo', folderName: 'repo', sessions: [CLAUDE_SESSION] }]

const OPENCODE_SESSION = {
  sessionId: 'oc-1',
  cwd: '/repo',
  projectKey: '-repo',
  title: 'oc',
  timestamp: 1,
  lastActivityAt: 2,
  engineId: 'opencode' as const
}
const PI_SESSION = {
  sessionId: 'pi-1',
  cwd: '/other',
  projectKey: '-other',
  title: 'pi',
  timestamp: 1,
  lastActivityAt: 3,
  engineId: 'pi' as const
}
const AGY_SESSION = {
  sessionId: '2bcc376d-6e8f-4a0f-9d10-ec773486d2c9',
  cwd: '/repo',
  projectKey: '-repo',
  title: 'agy',
  timestamp: 4,
  lastActivityAt: 4,
  aiTitle: null,
  engineId: 'antigravity' as const
}

/**
 * The ring's seq at the start of the current test. The counter is monotonic
 * across `clearRing()` by design (a client must never see a seq go backwards),
 * so `getAfter(0)` reads as "too far behind, needs a full snapshot" — null —
 * once any earlier test has emitted. Every assertion below is relative to this.
 */
let startSeq = 0

/** Ring entries this test appended. */
function ringedSince(): Array<{ channel: string; args: unknown[] }> {
  return syncCore.getAfter(startSeq) ?? []
}

beforeEach(() => {
  vi.clearAllMocks()
  syncCore.resetCanonicalForTests()
  syncCore.clearRing()
  // The emit throttle is wall-clock; several refreshes inside one millisecond is
  // a test-only shape, so the seam forgets the window between cases.
  resetDirectoryRefreshStateForTests()
  startSeq = syncCore.currentSeq()
  listOpencodeSessionsGlobal.mockResolvedValue([])
  listPiSessionsGlobal.mockResolvedValue([])
  listAgySessionsGlobal.mockResolvedValue([])
  loadSettings.mockReturnValue({ theme: 'monokai', uiFontScale: 1.2 })
  loadSessionConfig.mockReturnValue({
    recentSessions: ['rid-a', 'rid-b'],
    pinnedSessions: ['rid-a'],
    customTitles: { 'rid-a': 'Named' },
    worktreeInfoMap: { 'rid-b': { originalCwd: '/repo', path: '/wt', branch: 'wt-x' } },
    hiddenSessions: ['rid-hidden'],
    hiddenProjects: ['/old'],
    sessionEngines: { 'rid-b': { engineId: 'pi' } }
  })
  loadClaudePermissions.mockReturnValue({ disableAutoMode: 'disable' })
  readClaudeSandboxState.mockReturnValue(SANDBOX_STATE)
  listDirectories.mockResolvedValue(DIRS)
})

const SANDBOX_STATE = { settings: { ...DEFAULT_SANDBOX, enabled: true }, supported: true }

describe('seedCanonicalAppState', () => {
  it('seeds every app-level snapshot field from the same readers the renderer uses', async () => {
    await seedCanonicalAppState()
    const snap = syncCore.getSnapshot()

    // Raw on-disk settings — every client merges its own defaults over the top,
    // so shipping a merged copy would bake THIS process's defaults into another
    // client's state.
    expect(snap.settings).toEqual({ theme: 'monokai', uiFontScale: 1.2 })
    expect(snap.recentSessionIds).toEqual(['rid-a', 'rid-b'])
    expect(snap.pinnedSessionIds).toEqual(['rid-a'])
    expect(snap.customTitles).toEqual({ 'rid-a': 'Named' })
    expect(snap.worktreeInfoMap).toEqual({
      'rid-b': { originalCwd: '/repo', path: '/wt', branch: 'wt-x' }
    })
    expect(snap.hiddenSessions).toEqual(['rid-hidden'])
    expect(snap.hiddenProjects).toEqual(['/old'])
    expect(snap.sessionEngines).toEqual({ 'rid-b': { engineId: 'pi' } })
    // ADR-050: the remote client cannot read ~/.claude/settings.json itself.
    expect(snap.autoModeDisabledBySettings).toBe(true)
    // The shared sandbox block of Claude Code's settings file, read through its module.
    expect(snap.claudeSandbox).toEqual(SANDBOX_STATE)
    expect(snap.directories).toEqual(DIRS)
    // The directory listing IS an emission now (F6) — it is the only app-level
    // seed that is also replicated state clients must see change live. Every
    // other field here is still a plain `setAppState`, so exactly ONE event.
    expect(ringedSince().map((e) => e.channel)).toEqual(['session:directories-changed'])
  })

  it('seeds the default sandbox settings when the file cannot be read, and still says whether the host can run one', async () => {
    readClaudeSandboxState.mockReturnValue(null)
    claudeSandboxSupported.mockReturnValueOnce(false)
    await seedCanonicalAppState()
    expect(syncCore.getSnapshot().claudeSandbox).toEqual({
      settings: DEFAULT_SANDBOX,
      supported: false
    })
  })

  // ADR-105 §5: App quit ends the processes, so a row still `running` at the next start
  // belongs to one that no longer exists. Nothing resumes by itself.
  it('turns X-Agent rows a quit left running into interrupted, and touches no other state', async () => {
    const input = {
      engine: 'claude' as const,
      parentSessionId: 'parent-1',
      parentEngine: 'opencode' as const,
      parentToolUseId: null,
      cwd: '/repo',
      parentCwd: '/repo',
      model: 'haiku',
      launchMode: 'default',
      accountKey: null,
      callerRestriction: null,
      name: null,
      description: null
    }
    const running = dispatchLedger.create({ ...input, harnessRef: 'boot-running' })
    const idle = dispatchLedger.create({ ...input, harnessRef: 'boot-idle' })
    dispatchLedger.update(idle.id, { state: 'idle' })
    // The row a quit left behind names an owner that is gone: this pid under an earlier boot id
    // (a pid is reused; the boot id tells the process that wrote the row from this one).
    updateDispatchTarget(running.id, { owner: { pid: process.pid, boot: 'a-previous-boot' } })

    await seedCanonicalAppState()

    expect(dispatchLedger.get(running.id)?.state).toBe('interrupted')
    expect(dispatchLedger.get(idle.id)?.state).toBe('idle')
  })

  // The same DB can be shared by a second instance (a dev build beside the packaged app): its
  // boot must not cut off the first one's runs (ADR-105 §5).
  it('leaves a running X-Agent row alone while its owner instance is alive', async () => {
    const input = {
      engine: 'claude' as const,
      parentSessionId: 'parent-1',
      parentEngine: 'opencode' as const,
      parentToolUseId: null,
      cwd: '/repo',
      parentCwd: '/repo',
      model: 'haiku',
      launchMode: 'default',
      accountKey: null,
      callerRestriction: null,
      name: null,
      description: null
    }
    const running = dispatchLedger.create({ ...input, harnessRef: 'boot-owned' })
    // Another live process owns it: the test runner's parent stands in (alive, a different boot id).
    updateDispatchTarget(running.id, { owner: { pid: process.ppid, boot: 'another-boot' } })

    await seedCanonicalAppState()

    expect(dispatchLedger.get(running.id)?.state).toBe('running')
  })

  // ADR-105 §5: an X-Agent ends with its parent session. A deletion that happened while the
  // app was closed (or before this rule) is caught at boot — for a parent that is PROVEN gone.
  it('ends the X-Agents of a Claude parent that no longer exists, and only those', async () => {
    const input = {
      engine: 'claude' as const,
      parentEngine: 'claude' as const,
      parentToolUseId: null,
      cwd: '/repo',
      parentCwd: '/repo',
      model: 'haiku',
      launchMode: 'default',
      accountKey: null,
      callerRestriction: null,
      name: null,
      description: null
    }
    const orphan = dispatchLedger.create({
      ...input,
      parentSessionId: 'deleted-parent',
      harnessRef: 'boot-orphan'
    })
    const kept = dispatchLedger.create({
      ...input,
      parentSessionId: 'live-parent',
      harnessRef: 'boot-kept'
    })
    dispatchLedger.update(orphan.id, { state: 'idle' })
    dispatchLedger.update(kept.id, { state: 'idle' })
    claudeSessionsWithNoRecord.mockImplementation((ids) =>
      ids.filter((id) => id === 'deleted-parent')
    )

    await seedCanonicalAppState()

    expect(dispatchLedger.get(orphan.id)?.state).toBe('stopped')
    expect(dispatchLedger.get(kept.id)?.state).toBe('idle')
    claudeSessionsWithNoRecord.mockImplementation(() => [])
  })

  it('prunes orphan registry rows BEFORE it reads the session config (GUARD)', async () => {
    const order: string[] = []
    pruneOrphanClaudeSessionMeta.mockImplementation(() => order.push('prune'))
    loadSessionConfig.mockImplementation(() => {
      order.push('load')
      return {}
    })
    await seedCanonicalAppState()
    expect(order).toEqual(['prune', 'load'])
  })

  it('a failing prune does not cost the registry seed', async () => {
    pruneOrphanClaudeSessionMeta.mockImplementation(() => {
      throw new Error('db locked')
    })
    await expect(seedCanonicalAppState()).resolves.toBeUndefined()
    expect(syncCore.getSnapshot().recentSessionIds).toEqual(['rid-a', 'rid-b'])
  })

  it('degrades to empty (never throws) when a source is unreadable', async () => {
    loadSettings.mockImplementation(() => {
      throw new Error('malformed settings.json')
    })
    listDirectories.mockRejectedValue(new Error('EPERM'))

    await expect(seedCanonicalAppState()).resolves.toBeUndefined()
    const snap = syncCore.getSnapshot()
    // The failed reads degrade to exactly the pre-4b value ("empty"), and the
    // healthy ones still landed — one bad file must not blank the rest.
    expect(snap.settings).toEqual({})
    expect(snap.directories).toEqual([])
    expect(snap.recentSessionIds).toEqual(['rid-a', 'rid-b'])
  })
})

describe('refreshCanonicalDirectories', () => {
  it('replicates the listing through session:directories-changed', async () => {
    await refreshCanonicalDirectories()
    expect(syncCore.getSnapshot().directories).toEqual(DIRS)
    // Canonical is updated BY the fold, not beside it — one value, one writer.
    expect(ringedSince().map((e) => e.channel)).toEqual(['session:directories-changed'])

    // A SECOND change inside the 5 s window is deferred, not dropped (R2) — so
    // reset the window rather than sleeping through it.
    resetDirectoryRefreshStateForTests()
    listDirectories.mockResolvedValue([])
    await refreshCanonicalDirectories()
    expect(syncCore.getSnapshot().directories).toEqual([])
  })

  /**
   * R2. The trigger is the debounced RECURSIVE watcher on `~/.claude/projects`,
   * and `lastActivityAt` comes from mtime — so every assistant chunk of a long
   * turn "changes" the listing. Unthrottled that is of the order of a thousand
   * full payloads into a 5000-entry ring per turn, evicting the transcript
   * history a reconnecting client actually needs.
   */
  it('does not emit a REORDER-only change inside the throttle window', async () => {
    await refreshCanonicalDirectories()
    const afterFirst = syncCore.currentSeq()

    // Same sessions, newer mtime — exactly the shape a transcript append makes.
    listDirectories.mockResolvedValue([
      { ...DIRS[0], sessions: [{ ...CLAUDE_SESSION, lastActivityAt: 999 }] }
    ])
    await refreshCanonicalDirectories()
    await refreshCanonicalDirectories()
    expect(syncCore.currentSeq()).toBe(afterFirst)
  })

  /**
   * S3. A rename (or a generated title landing) is a visible edit, not mtime
   * churn — classifying it as reorder-only left every OTHER client showing the
   * old name until the 30 s poll.
   */
  it('treats a TITLE change as membership, not reorder churn', async () => {
    vi.useFakeTimers()
    try {
      await refreshCanonicalDirectories()
      const afterFirst = syncCore.currentSeq()

      listDirectories.mockResolvedValue([
        { ...DIRS[0], sessions: [{ ...CLAUDE_SESSION, title: 'renamed by the user' }] }
      ])
      await refreshCanonicalDirectories()
      await vi.advanceTimersByTimeAsync(6_000)

      expect(syncCore.currentSeq()).toBeGreaterThan(afterFirst)
      expect(syncCore.getSnapshot().directories[0].sessions[0].title).toBe('renamed by the user')
    } finally {
      vi.useRealTimers()
    }
  })

  /**
   * S4. The floor gated the EMIT, but every watcher tick still ran the full
   * three-engine walk — a disk tree read plus an opencode HTTP call plus a
   * `~/.pi` read — and threw the result away. Once a trailing emit is booked
   * there is nothing a further walk could publish.
   */
  it('does not even WALK once a trailing emit is booked inside the window', async () => {
    vi.useFakeTimers()
    try {
      await refreshCanonicalDirectories()
      // Book a trailing emit with a membership change.
      listDirectories.mockResolvedValue([
        { ...DIRS[0], sessions: [CLAUDE_SESSION, { ...CLAUDE_SESSION, sessionId: 'cl-2' }] }
      ])
      await refreshCanonicalDirectories()
      const walksSoFar = listDirectories.mock.calls.length

      // Further watcher ticks inside the window: no walk at all.
      await refreshCanonicalDirectories()
      await refreshCanonicalDirectories()
      expect(listDirectories.mock.calls.length).toBe(walksSoFar)

      // The booked emit still lands, so nothing was lost by skipping the walks.
      await vi.advanceTimersByTimeAsync(6_000)
      expect(syncCore.getSnapshot().directories[0].sessions.map((x) => x.sessionId)).toEqual([
        'cl-1',
        'cl-2'
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  it('a MEMBERSHIP change inside the window is deferred, never dropped', async () => {
    vi.useFakeTimers()
    try {
      await refreshCanonicalDirectories()
      const afterFirst = syncCore.currentSeq()

      // A new session appears — user-visible, so the throttle may delay it but
      // must not swallow it.
      listDirectories.mockResolvedValue([
        {
          ...DIRS[0],
          sessions: [CLAUDE_SESSION, { ...CLAUDE_SESSION, sessionId: 'cl-2' }]
        }
      ])
      await refreshCanonicalDirectories()
      expect(syncCore.currentSeq()).toBe(afterFirst) // throttled…

      await vi.advanceTimersByTimeAsync(6_000)
      expect(syncCore.currentSeq()).toBeGreaterThan(afterFirst) // …then emitted
      expect(syncCore.getSnapshot().directories[0].sessions.map((x) => x.sessionId)).toEqual([
        'cl-1',
        'cl-2'
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  it('coalesces overlapping walks so a STALE listing cannot land after a fresh one', async () => {
    // Two refreshes racing is not merely wasteful. The ring is ORDERED, so a slow
    // walk that finishes second replaces the newer listing with its older one and
    // nothing corrects it until the next change — the sidebar simply goes back in
    // time. The guard is what makes the second request a coalesced follow-up
    // instead of a concurrent walk.
    const STALE = DIRS
    const FRESH = [
      { ...DIRS[0], sessions: [CLAUDE_SESSION, { ...CLAUDE_SESSION, sessionId: 'cl-2' }] }
    ]
    let releaseStale: () => void = () => {}
    listDirectories
      // Call 1: the SLOW walk, holding the older listing.
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseStale = () => resolve(STALE)
          })
      )
      // Every later walk sees the world as it now is.
      .mockImplementation(async () => FRESH)

    const first = refreshCanonicalDirectories()
    const second = refreshCanonicalDirectories() // must NOT start its own walk
    releaseStale()
    await Promise.all([first, second])
    // Drain the coalesced follow-up and any trailing (throttled) emit.
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0))

    // The ORDER of emissions is the assertion, because the ring is ordered and a
    // client folds it in sequence. Coalesced: the slow walk's listing lands, then
    // the follow-up's newer one.
    //
    // PRE-FIX both walked concurrently, the FAST one emitted the two-session
    // listing first and the SLOW one then emitted the one-session listing on top
    // of it — the sidebar going backwards, permanently, until the next change.
    const emitted = ringedSince().map((e) =>
      (e.args[0] as Array<{ sessions: Array<{ sessionId: string }> }>)
        .flatMap((g) => g.sessions)
        .map((x) => x.sessionId)
    )
    // Never a listing that KNOWS LESS than one already on the ring.
    expect(emitted.some((ids, i) => i > 0 && ids.length < emitted[i - 1].length)).toBe(false)
    // And the slow walk's own listing is what landed — the follow-up's newer one
    // is deferred by the throttle, not lost (the membership guard owns that).
    expect(emitted).toEqual([['cl-1']])
  })

  it('emits nothing when the listing is unchanged (the 30 s poll must not flood the ring)', async () => {
    await refreshCanonicalDirectories()
    const afterFirst = syncCore.currentSeq()
    resetDirectoryRefreshStateForTests()
    await refreshCanonicalDirectories()
    await refreshCanonicalDirectories()
    expect(syncCore.currentSeq()).toBe(afterFirst)
  })

  it('keeps the previous listing when the walk fails', async () => {
    await refreshCanonicalDirectories()
    listDirectories.mockRejectedValue(new Error('EBUSY'))
    await refreshCanonicalDirectories()
    // A stale sidebar beats an empty one — and beats a rejected promise reaching
    // the watcher's fire-and-forget call site.
    expect(syncCore.getSnapshot().directories).toEqual(DIRS)
  })
})

/**
 * F6. The merge used to run in every CLIENT, over three separate queries,
 * writing the result into that client's own `directories` — while canonical held
 * the Claude-only subset that every `sync-full` then force-projected back over
 * it. One merge, main-side, is what makes canonical and the clients the same list.
 */
describe('listAllDirectories', () => {
  it('merges opencode and pi rows into the Claude listing', async () => {
    listOpencodeSessionsGlobal.mockResolvedValue([OPENCODE_SESSION])
    listPiSessionsGlobal.mockResolvedValue([PI_SESSION])
    const merged = await listAllDirectories()
    const byKey = Object.fromEntries(merged.map((g) => [g.projectKey, g]))
    expect(byKey['-repo'].sessions.map((s2) => s2.sessionId).sort()).toEqual(['cl-1', 'oc-1'])
    // pi's cwd has no Claude group at all — the merge creates one.
    expect(byKey['-other'].sessions.map((s2) => s2.sessionId)).toEqual(['pi-1'])
  })

  it('merges Antigravity rows too, newest first within the group', async () => {
    listAgySessionsGlobal.mockResolvedValue([AGY_SESSION])
    const merged = await listAllDirectories()
    expect(merged.find((g) => g.projectKey === '-repo')?.sessions.map((x) => x.sessionId)).toEqual([
      AGY_SESSION.sessionId,
      'cl-1'
    ])
  })

  it('an Antigravity listing that fails leaves the other engines’ rows', async () => {
    listAgySessionsGlobal.mockRejectedValue(new Error('agy gone'))
    listPiSessionsGlobal.mockResolvedValue([PI_SESSION])
    const merged = await listAllDirectories()
    expect(merged.map((g) => g.projectKey).sort()).toEqual(['-other', '-repo'])
  })

  it('degrades to the engines that DID answer', async () => {
    listOpencodeSessionsGlobal.mockRejectedValue(new Error('server down'))
    listPiSessionsGlobal.mockResolvedValue([PI_SESSION])
    const merged = await listAllDirectories()
    expect(merged.map((g) => g.projectKey).sort()).toEqual(['-other', '-repo'])
    // The Claude rows survive an opencode outage — this is the failure mode the
    // client-side merge documented ("a Claude-only refresh wipes opencode").
    expect(merged.find((g) => g.projectKey === '-repo')?.sessions.map((x) => x.sessionId)).toEqual([
      'cl-1'
    ])
  })

  it('propagates a CLAUDE failure so the caller keeps the previous listing', async () => {
    listDirectories.mockRejectedValue(new Error('EPERM'))
    await expect(listAllDirectories()).rejects.toThrow('EPERM')
  })

  /**
   * `mergeEngineIntoDirectories` PRUNES groups that end up with no sessions, so
   * running it for an engine that returned nothing is not a no-op: it deletes
   * every session-less group the Claude walk produced (a project whose rows are
   * all hidden, or the windowless-boot seed). opencode and pi only merge when
   * their listing is non-empty.
   */
  it('keeps a session-less Claude group when an engine has nothing to merge', async () => {
    const EMPTY_GROUP = [{ cwd: '/proj', projectKey: '-proj', folderName: 'proj', sessions: [] }]
    listDirectories.mockResolvedValue(EMPTY_GROUP)
    expect(await listAllDirectories()).toEqual(EMPTY_GROUP)
  })
})

/**
 * C-S10. The sidebar's worktree tint reads `DirectoryGroup.linkedWorktree`, computed here from the
 * filesystem for EVERY engine's group (opencode worktrees live outside the repo, so a
 * lexical `.claude/worktrees` check would miss them).
 */
describe('listAllDirectories: linked worktree marker', () => {
  let base: string
  let repo: string
  let wt: string

  beforeEach(() => {
    forgetLinkedWorktrees()
    base = makeScratchDir('claudeui-seed-')
    repo = fabricateRepo(path.join(base, 'repo'))
    wt = fabricateWorktree(repo, path.join(repo, '.claude', 'worktrees', 'foo'), 'foo')
  })
  afterEach(() => {
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 })
  })

  const group = (cwd: string, engineId: 'claude' | 'opencode' | 'pi' = 'claude') => ({
    cwd,
    projectKey: cwd.replace(/[^a-zA-Z0-9]/g, '-'),
    folderName: path.basename(cwd),
    sessions: [
      {
        sessionId: `${engineId}-${path.basename(cwd)}`,
        cwd,
        projectKey: cwd.replace(/[^a-zA-Z0-9]/g, '-'),
        title: 't',
        timestamp: 1,
        lastActivityAt: 1,
        engineId
      }
    ]
  })

  it('marks a group whose cwd is a linked worktree, and only that group', async () => {
    listDirectories.mockResolvedValue([group(repo), group(wt)])
    const merged = await listAllDirectories()
    expect(merged.find((g) => g.cwd === wt)?.linkedWorktree).toEqual({
      worktreePath: wt,
      repoRoot: repo,
      name: 'foo',
      branch: 'worktree-feat'
    })
    expect(merged.find((g) => g.cwd === repo)?.linkedWorktree).toBeUndefined()
  })

  it('marks groups that only a non-Claude engine contributes (outside the managed root)', async () => {
    const outside = fabricateWorktree(
      repo,
      path.join(base, 'share', 'worktree', 'abcdef', 'brave-fox'),
      'fox'
    )
    listDirectories.mockResolvedValue([])
    listOpencodeSessionsGlobal.mockResolvedValue(group(outside, 'opencode').sessions)
    const merged = await listAllDirectories()
    expect(merged.find((g) => g.cwd === outside)?.linkedWorktree).toMatchObject({
      worktreePath: outside,
      name: 'brave-fox'
    })
  })

  it('a group whose directory is gone is simply unmarked', async () => {
    listDirectories.mockResolvedValue([group(path.join(base, 'deleted-worktree'))])
    const merged = await listAllDirectories()
    expect(merged[0].linkedWorktree).toBeUndefined()
  })

  it('a worktree appearing beats the emit throttle (it is part of the membership key)', async () => {
    vi.useFakeTimers()
    try {
      const plain = path.join(base, 'plain')
      fs.mkdirSync(plain)
      listDirectories.mockResolvedValue([group(plain)])
      await refreshCanonicalDirectories()
      const afterFirst = syncCore.currentSeq()

      // The same directory becomes a linked worktree (`git worktree` adopted it): same sessions,
      // same titles, only the marker differs.
      fabricateWorktree(repo, plain, 'adopted')
      forgetLinkedWorktrees()
      await refreshCanonicalDirectories()
      expect(syncCore.currentSeq()).toBe(afterFirst) // throttled…
      await vi.advanceTimersByTimeAsync(6_000)
      expect(syncCore.currentSeq()).toBeGreaterThan(afterFirst) // …but booked, not dropped
      expect(syncCore.getSnapshot().directories[0].linkedWorktree?.worktreePath).toBe(plain)
    } finally {
      vi.useRealTimers()
    }
  })
})
