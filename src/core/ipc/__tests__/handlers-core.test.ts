/**
 * @vitest-environment node
 *
 * Unit tests for handlers-core.ts — the session-domain handler bodies shared
 * by session.ipc.ts (desktop) and remote-handlers.ts (remote WebSocket).
 *
 * Focus: each exported fn behaves identically regardless of which surface
 * calls it. The REQUIRED parity assertion registers a shared fn on a real
 * RemoteDispatcher and compares its result against a direct (desktop-style)
 * call for the same args — proving the "thin wrapper, no envelope" invariant
 * holds end-to-end, not just by inspection of the wrapper code.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as os from 'os'
import * as path from 'path'
import { RemoteDispatcher } from '../../services/remote-dispatcher'
import { CommandRegistry, makeRemoteConnection } from '../command-registry'
import { resolveClaudeCapabilities } from '../../../shared/model-capabilities'

vi.mock('../../services/claude-settings', () => ({
  saveCleanupPeriodDays: vi.fn()
}))

const { resolveCatalog } = vi.hoisted(() => ({
  resolveCatalog: vi.fn((_cwd: string): { entries: unknown[]; skipped: unknown[] } => ({
    entries: [],
    skipped: []
  }))
}))
vi.mock('../../services/claude-skill-catalog', () => ({
  resolveClaudeSkillCatalog: resolveCatalog
}))

const { setWorkspaceTrust } = vi.hoisted(() => ({ setWorkspaceTrust: vi.fn() }))
vi.mock('../../services/claude-workspace-trust', () => ({ setWorkspaceTrust }))

vi.mock('../../services/ui-config', () => ({
  saveSessionConfig: vi.fn(),
  // Pulled in transitively via claude-session → collab-tool →
  // cross-engine-dispatcher (ADR-033).
  loadEngineConfig: vi.fn(() => ({}))
}))

// F1's delete path: the FILE deletes and the directory re-read are collaborators
// with real I/O, so they are stubbed — what these tests pin is the ORDER
// (cancel → replicate the removal → unlink) and the project sweep's membership.
const {
  deleteSessionByEngine,
  deleteProjectFiles,
  deleteSessionFiles,
  removeEmptyProjectDir,
  refreshCanonicalDirectories
} = vi.hoisted(() => ({
  deleteSessionByEngine: vi.fn(
    async (_id: string, _key?: string, _engine?: string): Promise<boolean | void> => {}
  ),
  deleteProjectFiles: vi.fn(async () => {}),
  deleteSessionFiles: vi.fn(async (_id: string, _key: string) => {}),
  removeEmptyProjectDir: vi.fn(async (_key: string) => {}),
  refreshCanonicalDirectories: vi.fn(async () => {})
}))
vi.mock('../../services/session-delete', () => ({ deleteSessionByEngine }))
vi.mock('../../services/delete-session-files', () => ({
  deleteProjectFiles,
  deleteSessionFiles,
  removeEmptyProjectDir
}))
vi.mock('../../services/sync-seed', () => ({ refreshCanonicalDirectories }))

// `sendPrompt` can seed canonical's transcript for a session respawning in place
// (seed-canonical-transcript.ts), which reads through the engine history readers. The readers are stubbed whole.
vi.mock('../../services/engine-history', () => ({
  readSessionHistory: vi.fn(async () => ({ messages: [], taskNotifications: [] }))
}))

// R1: a delete must UNWATCH before the file it watches disappears.
const { unwatchSession } = vi.hoisted(() => ({ unwatchSession: vi.fn() }))
vi.mock('../../services/session-watcher', () => ({ unwatchSession }))

// The judge picker's support query (ADR-081 §3) and its resting-route query. The resolver is
// the subject of `core/automode/__tests__/judge-route.test.ts`; what these tests pin is the
// wire-argument check in front of it and what the resting query makes of a route. The cooldown
// store (`judge-cooldown.ts`) and the route key are the real ones.
const { describeJudgeModels, resolveJudgeRoute } = vi.hoisted(() => ({
  describeJudgeModels: vi.fn(async (_engine: string, values: string[]) =>
    Object.fromEntries(values.map((v) => [v, { ok: true }]))
  ),
  resolveJudgeRoute: vi.fn()
}))
vi.mock('../../automode/judge-route', () => ({ describeJudgeModels, resolveJudgeRoute }))

// Import AFTER mocks.
import { clearCooldowns, noteRateLimited } from '../../automode/judge-cooldown'
import { routeFor } from '../../automode/judge-http/__tests__/helpers'
import { judgeRouteKey } from '../../automode/judge-http/transport'
import {
  mcpStatus,
  stopTask,
  getPlanContent,
  getSessionLogPath,
  dequeueMessage,
  saveSessions,
  listDirEntries,
  listPlaces,
  setPermissionMode,
  setModel,
  setEffort,
  setThinkingMode,
  setReasoningVariant,
  announceSpawnConfig,
  deleteSession,
  deleteProject,
  clearConversation,
  judgeModelSupport,
  judgeRouteResting,
  sendPrompt,
  loadSkillDetails,
  allowPeerMessages,
  setWorkspaceTrustAndNotify,
  TRUST_REFRESH_DELAY_MS
} from '../handlers-core'
import { syncCore, addSyncSubscriber } from '../../services/sync-host'
import { crossEngineDispatcher } from '../../services/cross-engine-dispatcher'
import { getSessionMeta, setSessionMeta } from '../../services/db'
import { deliver } from '../../services/session-delivery'
import { TurnOriginLedger } from '../../providers/turn-origin-ledger'

function makeSessionStub(overrides: Record<string, unknown> = {}): any {
  return {
    engineId: 'claude',
    cwd: '/tmp/cwd',
    capabilities: resolveClaudeCapabilities('default'),
    willQueue: false,
    mcpServerStatus: vi.fn(async () => [{ name: 'srv', connected: true }]),
    ...overrides
  }
}

function makeManager(sessionStub: any): any {
  return {
    get: vi.fn(() => sessionStub),
    has: vi.fn(() => sessionStub !== undefined),
    forEach: vi.fn((cb: (s: any) => void) => cb(sessionStub))
  }
}

function makeFakeWindow(): any {
  return {
    webContents: { send: vi.fn() },
    isDestroyed: () => false
  }
}

describe('handlers-core', () => {
  it('mcpStatus behaves identically whether called directly (desktop-style) or via RemoteDispatcher', async () => {
    const sessionStub = makeSessionStub()
    const manager = makeManager(sessionStub)
    const registry = new CommandRegistry()
    const dispatcher = new RemoteDispatcher(registry)
    registry.register({
      channel: 'mcp:status',
      capability: 'config',
      kind: 'query',
      transport: 'remote',
      handler: (rid: string) => mcpStatus(manager, rid)
    })

    const direct = await mcpStatus(manager, 'rid-1')
    const viaDispatcher = await dispatcher.handle(
      { type: 'invoke', id: '1', channel: 'mcp:status', args: ['rid-1'] },
      makeRemoteConnection('password', null)
    )

    expect(viaDispatcher).toEqual(direct)
    expect(direct).toEqual([{ name: 'srv', connected: true }])
  })

  it('stopTask returns the "no active session" shape when the session is missing', async () => {
    const manager = makeManager(undefined)
    const res = await stopTask(manager, 'ghost', 'tool-1')
    expect(res).toEqual({ success: false, error: 'No active session' })
  })

  it('stopTask returns the capability-false shape when backgroundTasks is unsupported', async () => {
    const sessionStub = makeSessionStub({
      capabilities: { ...resolveClaudeCapabilities('default'), backgroundTasks: false }
    })
    const manager = makeManager(sessionStub)
    const res = await stopTask(manager, 'rid-1', 'tool-1')
    expect(res).toEqual({ success: false, error: 'Provider does not support background tasks' })
  })

  it('getPlanContent falls back to null when the session lacks getPlanContent', async () => {
    const sessionStub = makeSessionStub() // capabilities.plan is true, no getPlanContent method
    const manager = makeManager(sessionStub)
    expect(getPlanContent(manager, 'rid-1')).toBeNull()
  })

  it('getSessionLogPath falls back to null when the session lacks getSessionLogPath', () => {
    const sessionStub = makeSessionStub()
    const manager = makeManager(sessionStub)
    expect(getSessionLogPath(manager, 'rid-1')).toBeNull()
  })

  it('dequeueMessage falls back to {removed: 0} when the session is missing', async () => {
    const manager = makeManager(undefined)
    const res = await dequeueMessage(manager, 'ghost', 'val')
    expect(res).toEqual({ removed: 0 })
  })

  it('saveSessions broadcasts to every subscriber, whoever saved (4c)', () => {
    // 4a split this by origin: a desktop save delivered `extras-only` because the
    // saving renderer "already knew". 4c deleted that — the saver is a subscriber
    // like everyone else, and the payload is a whole-config replace, so its own
    // echo is idempotent while remaining authoritative for every other client.
    const win = makeFakeWindow()
    const config = { sessions: [] } as any
    const sink = vi.fn()
    const off = addSyncSubscriber(sink)
    try {
      saveSessions(config)
      expect(sink).toHaveBeenCalledWith(expect.any(Number), 'config:sessions-changed', [config])
      // Never a targeted window send for a replicated channel.
      expect(win.webContents.send).not.toHaveBeenCalled()
    } finally {
      off()
    }
  })

  it('a DESKTOP-originated saveSessions is visible in the next getSnapshot (phase 4b)', () => {
    // The apply has to happen regardless of who saved — otherwise a phone that
    // resynced after a desktop pin/rename would read the pre-save registry until
    // the file watcher happened to fire. SyncCore applies before it delivers,
    // which is what makes this hold; this test is the thing that would notice if
    // that changed.
    syncCore.resetCanonicalForTests()
    saveSessions({
      recentSessions: ['rid-a'],
      pinnedSessions: ['rid-a'],
      customTitles: { 'rid-a': 'Renamed' }
    } as any)

    const snap = syncCore.getSnapshot()
    expect(snap.recentSessionIds).toEqual(['rid-a'])
    expect(snap.pinnedSessionIds).toEqual(['rid-a'])
    expect(snap.customTitles).toEqual({ 'rid-a': 'Renamed' })
  })

  it("a client's saveSessions does not drop a session it does not know from canonical sessionEngines", () => {
    // The host created `host-opencode` (birth identity); the saving client's snapshot
    // predates it. The DB write only upserts, so the echo must too — or every
    // replica loses the entry while its row stays.
    syncCore.resetCanonicalForTests()
    saveSessions({
      sessionEngines: { 'host-opencode': { engineId: 'opencode' } }
    } as any)

    saveSessions({
      sessionEngines: { 'client-pi': { engineId: 'pi' } }
    } as any)

    expect(syncCore.getCanonicalState().sessionEngines).toEqual({
      'host-opencode': { engineId: 'opencode' },
      'client-pi': { engineId: 'pi' }
    })
    // Every other key of the payload is echoed as the client sent it.
    const sink = vi.fn()
    const off = addSyncSubscriber(sink)
    try {
      saveSessions({ recentSessions: ['x'], sessionEngines: {} } as any)
      expect(sink).toHaveBeenCalledWith(expect.any(Number), 'config:sessions-changed', [
        expect.objectContaining({ recentSessions: ['x'] })
      ])
    } finally {
      off()
    }
    // An impoverished save (`{}`) cannot wipe either.
    saveSessions({ sessionEngines: {} } as any)
    expect(Object.keys(syncCore.getCanonicalState().sessionEngines).sort()).toEqual([
      'client-pi',
      'host-opencode'
    ])
  })

  it("a client's saveSessions does not replicate an engine this build does not ship", () => {
    // A stale client still naming `codex`: saveSessionConfig refuses to store it, so the echo
    // must not put it into every replica's map either.
    syncCore.resetCanonicalForTests()
    saveSessions({
      sessionEngines: { 'stale-codex': { engineId: 'codex' }, 'client-pi': { engineId: 'pi' } }
    } as any)

    expect(syncCore.getCanonicalState().sessionEngines).toEqual({
      'client-pi': { engineId: 'pi' }
    })
  })

  it('listDirEntries returns the default empty shape for a nonexistent path', async () => {
    const res = await listDirEntries('/does/not/exist/zzzzz-unique')
    expect(res).toEqual({ entries: [], isRoot: false, resolvedPath: '' })
  })

  it('listDirEntries seeds the home directory for the empty path', async () => {
    // The remote picker opens with nothing typed. '' used to hit
    // `fs.readdir('')`, which throws into the empty shape — an empty box that
    // listed nothing until the user typed an absolute path. It must NOT fall
    // through to `path.resolve('')` either: that is the process cwd, which for a
    // packaged host is meaningless to the client.
    const home = os.homedir().replace(/\\/g, '/').replace(/\/$/, '')
    const seeded = await listDirEntries('')
    const explicit = await listDirEntries(os.homedir())

    expect(seeded.resolvedPath).toBe(home)
    expect(seeded).toEqual(explicit)
  })

  describe('listPlaces', () => {
    it('answers with a POSIX home, a hostname and a drive list', async () => {
      const places = await listPlaces()

      // The dialog seeds its rail from this, so a backslash in `home` would be
      // a path the browse pane cannot compare against its own POSIX values.
      expect(places.home).not.toBe('')
      expect(places.home).not.toContain('\\')
      expect(places.hostname).not.toBe('')
      expect(Array.isArray(places.drives)).toBe(true)
      for (const drive of places.drives) expect(typeof drive).toBe('string')
    })

    it('reports the roots this OS actually has', async () => {
      const { drives } = await listPlaces()

      if (process.platform === 'win32') {
        // Whatever else is mounted, the drive the home directory lives on must
        // have answered the probe.
        const homeRoot = path.parse(os.homedir()).root.replace(/\\/g, '/')
        expect(drives).toContain(homeRoot)
      } else {
        expect(drives).toEqual(['/'])
      }
    })
  })

  describe('setPermissionMode', () => {
    it('delegates to session.setPermissionMode when a live session exists, without sending directly', async () => {
      const sessionStub = makeSessionStub({ applyConfig: vi.fn(async () => {}) })
      const manager = makeManager(sessionStub)
      const win = makeFakeWindow()

      await setPermissionMode(manager, 'rid-1', 'acceptEdits')

      expect(sessionStub.applyConfig).toHaveBeenCalledWith({ permissionMode: 'acceptEdits' })
      expect(win.webContents.send).not.toHaveBeenCalled()
    })

    it('does not throw and sends nothing for an invalid mode string', async () => {
      const manager = makeManager(undefined)
      const sink = vi.fn()
      const off = addSyncSubscriber(sink)

      await expect(setPermissionMode(manager, 'rid-1', 'not-a-real-mode')).resolves.not.toThrow()
      expect(sink).not.toHaveBeenCalled()
      off()
    })

    it('does not throw and does not call session.setPermissionMode for an invalid mode on a live session', async () => {
      const sessionStub = makeSessionStub({ applyConfig: vi.fn(async () => {}) })
      const manager = makeManager(sessionStub)

      await setPermissionMode(manager, 'rid-1', 'bogus')

      expect(sessionStub.applyConfig).not.toHaveBeenCalled()
    })
  })

  // -------------------------------------------------------------------------
  // F1 — deletion has to reach every replica, not just the deleter
  // -------------------------------------------------------------------------

  describe('deleteSession / deleteProject', () => {
    beforeEach(() => {
      vi.clearAllMocks()
      syncCore.resetCanonicalForTests()
    })

    it('unwatches, cancels, replicates the removal, THEN unlinks the files', async () => {
      const order: string[] = []
      unwatchSession.mockImplementation(() => order.push('unwatch'))
      const manager = {
        cancel: vi.fn(() => order.push('cancel')),
        get: vi.fn(),
        has: vi.fn(() => false),
        forEach: vi.fn()
      } as any
      deleteSessionByEngine.mockImplementation(async () => {
        order.push('unlink')
      })
      const sink = vi.fn((_seq: number, channel: string) => {
        if (channel === 'session:removed') order.push('removed')
      })
      const off = addSyncSubscriber(sink)
      try {
        syncCore.emit('session:created', ['rid-del', { cwd: '/repo' }])
        await deleteSession(manager, 'rid-del', '-repo', 'claude')

        // The order is the fix, and it is an order rather than a set.
        //
        // PRE-FIX the unwatch was missing entirely, and that is not cosmetic:
        // `session:watch-update` is the ONE reducer branch that still bootstraps
        // an entry (`ensured()`), and unlinking a watched `.jsonl` is exactly
        // what makes `fs.watch` fire again — so the post-delete update RE-MINTED
        // the session in canonical and in every replica.
        expect(order).toEqual(['unwatch', 'cancel', 'removed', 'unlink'])
        expect(unwatchSession).toHaveBeenCalledWith('rid-del')
        expect(manager.cancel).toHaveBeenCalledWith('rid-del')
        expect(deleteSessionByEngine).toHaveBeenCalledWith('rid-del', '-repo', 'claude')
        // PRE-FIX: canonical kept the entry forever (removeSession had zero
        // production callers), so every other client — and every resync — still
        // had a session whose transcript no longer exists.
        expect(syncCore.getCanonicalState().sessions['rid-del']).toBeUndefined()
      } finally {
        off()
      }
    })

    it('refreshes the directory listing, so an opencode/pi delete is visible everywhere', async () => {
      const manager = {
        cancel: vi.fn(),
        get: vi.fn(),
        has: vi.fn(() => false),
        forEach: vi.fn()
      } as any
      await deleteSession(manager, 'oc-1', '-repo', 'opencode')
      expect(refreshCanonicalDirectories).toHaveBeenCalled()
    })

    // `saveSessionConfig` no longer deletes the rows a client's map lacks, so the
    // delete is what removes a session's engine/model row — host-side.
    it("removes the session's engine row once the engine delete succeeded", async () => {
      const manager = { cancel: vi.fn(), get: vi.fn(), has: vi.fn(() => false) } as any
      setSessionMeta('oc-row', { engineId: 'opencode' })

      await deleteSession(manager, 'oc-row', '-repo', 'opencode')

      expect(getSessionMeta('oc-row')).toBeUndefined()
    })

    it('keeps the engine row when the engine refuses the delete (the session survives)', async () => {
      const manager = { cancel: vi.fn(), get: vi.fn(), has: vi.fn(() => false) } as any
      setSessionMeta('oc-keep', { engineId: 'opencode' })
      deleteSessionByEngine.mockRejectedValueOnce(new Error('opencode server down'))

      await expect(deleteSession(manager, 'oc-keep', '-repo', 'opencode')).rejects.toThrow(
        /server down/
      )

      expect(getSessionMeta('oc-keep')?.engineId).toBe('opencode')
    })

    it('deleteProject removes the engine rows of what it deleted, and keeps the survivors', async () => {
      const manager = { cancel: vi.fn(), get: vi.fn(), forEach: vi.fn() } as any
      setSessionMeta('oc-live', { engineId: 'opencode' })
      setSessionMeta('pi-gone', { engineId: 'pi' })
      setSessionMeta('elsewhere', { engineId: 'pi' })
      deleteSessionByEngine.mockImplementation(async (id: string) => {
        if (id === 'oc-live') throw new Error('opencode server down')
      })
      syncCore.setDirectories([
        {
          cwd: '/repo',
          projectKey: '-repo',
          folderName: 'repo',
          sessions: [
            { sessionId: 'oc-live', cwd: '/repo', projectKey: '-repo', engineId: 'opencode' },
            { sessionId: 'pi-gone', cwd: '/repo', projectKey: '-repo', engineId: 'pi' }
          ]
        }
      ] as never)

      await deleteProject(manager, '-repo')

      expect(getSessionMeta('pi-gone')).toBeUndefined()
      // Survived the delete: it needs its row to reopen on the right engine.
      expect(getSessionMeta('oc-live')?.engineId).toBe('opencode')
      // Another project's session is untouched.
      expect(getSessionMeta('elsewhere')?.engineId).toBe('pi')
    })

    it('sweeps every session on the project — on-disk group members AND live sessions', async () => {
      const manager = {
        cancel: vi.fn(),
        get: vi.fn(),
        has: vi.fn(() => false),
        forEach: vi.fn()
      } as any
      // A live session whose cwd maps to the project key, but which the on-disk
      // listing does not know about yet.
      syncCore.emit('session:created', ['live-1', { cwd: '/repo' }])
      syncCore.emit('session:created', ['other', { cwd: '/elsewhere' }])
      // ...and an on-disk row the listing DOES know about, never spawned here.
      syncCore.setDirectories([
        {
          cwd: '/repo',
          projectKey: '-repo',
          folderName: 'repo',
          sessions: [{ sessionId: 'cold-1', cwd: '/repo', projectKey: '-repo' }]
        }
      ] as never)

      await deleteProject(manager, '-repo')

      expect(manager.cancel.mock.calls.map((c: unknown[]) => c[0]).sort()).toEqual([
        'cold-1',
        'live-1'
      ])
      // Every swept id is unwatched too, not just the one that was live (R1).
      expect(unwatchSession.mock.calls.map((c: unknown[]) => c[0]).sort()).toEqual([
        'cold-1',
        'live-1'
      ])
      expect(syncCore.getCanonicalState().sessions['live-1']).toBeUndefined()
      // A session on a DIFFERENT project is untouched.
      expect(syncCore.getCanonicalState().sessions['other']).toBeDefined()
      expect(deleteProjectFiles).toHaveBeenCalledWith('-repo')
    })

    /**
     * M1. `deleteProjectFiles` removes CLAUDE's files only. opencode keeps its
     * sessions in its own server store and pi under `~/.pi`, so those rows
     * survived the delete — and `refreshCanonicalDirectories()` then re-read them
     * and the merge RE-CREATED the group for the same cwd. On the desktop that
     * lasted until the renderer's own follow-up loop landed; over the remote
     * surface there is no such loop, so the project came back permanently.
     */
    it('deletes opencode / pi sessions through their OWN engines before unlinking', async () => {
      const manager = {
        cancel: vi.fn(),
        get: vi.fn(),
        forEach: vi.fn()
      } as any
      const order: string[] = []
      deleteSessionByEngine.mockImplementation(async (id: string) => {
        order.push(`engine:${id}`)
      })
      deleteProjectFiles.mockImplementation(async () => {
        order.push('unlink-claude')
      })
      syncCore.setDirectories([
        {
          cwd: '/repo',
          projectKey: '-repo',
          folderName: 'repo',
          sessions: [
            { sessionId: 'cl-1', cwd: '/repo', projectKey: '-repo', engineId: 'claude' },
            { sessionId: 'oc-1', cwd: '/repo', projectKey: '-repo', engineId: 'opencode' },
            { sessionId: 'pi-1', cwd: '/repo', projectKey: '-repo', engineId: 'pi' }
          ]
        }
      ] as never)

      await deleteProject(manager, '-repo')

      // Claude rows are NOT deleted one by one — `deleteProjectFiles` takes the
      // whole directory — so only the foreign engines go through the dispatcher.
      expect(deleteSessionByEngine.mock.calls.map((c: unknown[]) => c[0]).sort()).toEqual([
        'oc-1',
        'pi-1'
      ])
      expect(deleteSessionByEngine).toHaveBeenCalledWith('oc-1', '-repo', 'opencode')
      expect(deleteSessionByEngine).toHaveBeenCalledWith('pi-1', '-repo', 'pi')
      // Engine-owned storage first; the irreversible Claude unlink last.
      expect(order[order.length - 1]).toBe('unlink-claude')
    })

    /**
     * A Claude session cli.js relocated into a worktree's project dir
     * (`EnterWorktree`) is listed under its HOME project, but its file lives in
     * `-repo--claude-worktrees-wt`. `deleteProjectFiles('-repo')` removes only
     * the home dir, so the member came straight back on the next listing. It is
     * deleted by its OWN key — one session, never the whole worktree dir, which
     * can hold sessions that are not members of this project.
     */
    it('deletes relocated Claude members by their own key before the home dir', async () => {
      const manager = {
        cancel: vi.fn(),
        get: vi.fn(),
        forEach: vi.fn()
      } as any
      const order: string[] = []
      deleteSessionFiles.mockImplementation(async (id: string, key: string) => {
        order.push(`session:${id}@${key}`)
      })
      deleteProjectFiles.mockImplementation(async () => {
        order.push('unlink-claude')
      })
      syncCore.setDirectories([
        {
          cwd: '/repo',
          projectKey: '-repo',
          folderName: 'repo',
          sessions: [
            { sessionId: 'home-1', cwd: '/repo', projectKey: '-repo', engineId: 'claude' },
            {
              sessionId: 'moved-1',
              cwd: '/repo',
              projectKey: '-repo--claude-worktrees-wt',
              engineId: 'claude'
            },
            // Pre-engine rows carry no engineId — still Claude.
            { sessionId: 'moved-2', cwd: '/repo', projectKey: '-repo--claude-worktrees-wt' },
            { sessionId: 'oc-1', cwd: '/repo', projectKey: '-repo', engineId: 'opencode' }
          ]
        },
        // A session BORN in the worktree — its own project, not a member.
        {
          cwd: '/repo/.claude/worktrees/wt',
          projectKey: '-repo--claude-worktrees-wt',
          folderName: 'wt',
          sessions: [
            {
              sessionId: 'wt-own',
              cwd: '/repo/.claude/worktrees/wt',
              projectKey: '-repo--claude-worktrees-wt',
              engineId: 'claude'
            }
          ]
        }
      ] as never)

      await deleteProject(manager, '-repo')

      // PRE-FIX: nothing but `deleteProjectFiles('-repo')` touched Claude files.
      expect(deleteSessionFiles.mock.calls.map((c: unknown[]) => [c[0], c[1]]).sort()).toEqual([
        ['moved-1', '-repo--claude-worktrees-wt'],
        ['moved-2', '-repo--claude-worktrees-wt']
      ])
      // The home-dir member goes with the directory; the worktree's own session
      // and the worktree DIR are never touched.
      expect(deleteProjectFiles).toHaveBeenCalledTimes(1)
      expect(deleteProjectFiles).toHaveBeenCalledWith('-repo')
      expect(order[order.length - 1]).toBe('unlink-claude')
      expect(manager.cancel.mock.calls.map((c: unknown[]) => c[0])).not.toContain('wt-own')
    })

    /**
     * The other direction. Deleting the WORKTREE-born project must not remove
     * its dir wholesale when a home-project session was relocated into it — the
     * sidebar shows that session under a different project, so `rm -r` on the
     * dir would delete it silently. Every member goes one by one instead.
     */
    it('deletes members one by one when their dir holds ANOTHER project’s relocated session', async () => {
      const manager = { cancel: vi.fn(), get: vi.fn(), forEach: vi.fn() } as any
      syncCore.setDirectories([
        {
          cwd: '/repo',
          projectKey: '-repo',
          folderName: 'repo',
          sessions: [
            {
              sessionId: 'moved-1',
              cwd: '/repo',
              projectKey: '-repo--claude-worktrees-wt',
              engineId: 'claude'
            }
          ]
        },
        {
          cwd: '/repo/.claude/worktrees/wt',
          projectKey: '-repo--claude-worktrees-wt',
          folderName: 'wt',
          sessions: [
            {
              sessionId: 'wt-own',
              cwd: '/repo/.claude/worktrees/wt',
              projectKey: '-repo--claude-worktrees-wt',
              engineId: 'claude'
            }
          ]
        }
      ] as never)

      await deleteProject(manager, '-repo--claude-worktrees-wt')

      expect(deleteProjectFiles).not.toHaveBeenCalled()
      expect(deleteSessionFiles.mock.calls.map((c: unknown[]) => [c[0], c[1]])).toEqual([
        ['wt-own', '-repo--claude-worktrees-wt']
      ])
      expect(manager.cancel.mock.calls.map((c: unknown[]) => c[0])).toEqual(['wt-own'])
    })

    it('a relocated member that fails to delete does not abandon the home dir', async () => {
      const manager = { cancel: vi.fn(), get: vi.fn(), forEach: vi.fn() } as any
      deleteSessionFiles.mockRejectedValueOnce(new Error('EPERM'))
      syncCore.setDirectories([
        {
          cwd: '/repo',
          projectKey: '-repo',
          folderName: 'repo',
          sessions: [
            {
              sessionId: 'moved-1',
              cwd: '/repo',
              projectKey: '-repo--claude-worktrees-wt',
              engineId: 'claude'
            }
          ]
        }
      ] as never)

      await expect(deleteProject(manager, '-repo')).resolves.toBeUndefined()
      expect(deleteProjectFiles).toHaveBeenCalledWith('-repo')
    })

    /**
     * The sidebar folds linked-worktree groups into their parent, and the delete covers what it
     * shows: the server derives the set from the canonical listing (the request names only the
     * project key). Worktree folders on disk are never touched; only their emptied Claude project
     * dirs may go, and only with a plain rmdir (`removeEmptyProjectDir`).
     */
    describe('folded worktrees', () => {
      const WT = '/repo/.claude/worktrees/wt'
      const WT_KEY = '-repo--claude-worktrees-wt'
      const OC_WT = '/data/opencode/worktree/abc123/feat'
      const OC_KEY = '-data-opencode-worktree-abc123-feat'
      const linked = (worktreePath: string, name: string): any => ({
        worktreePath,
        repoRoot: '/repo',
        name,
        branch: 'b'
      })
      const sess = (
        sessionId: string,
        cwd: string,
        projectKey: string,
        engineId?: string
      ): any => ({
        sessionId,
        cwd,
        projectKey,
        ...(engineId ? { engineId } : {})
      })
      const listing = (withParent: boolean): any[] => [
        ...(withParent
          ? [
              {
                cwd: '/repo',
                projectKey: '-repo',
                folderName: 'repo',
                sessions: [sess('home-1', '/repo', '-repo', 'claude')]
              }
            ]
          : []),
        {
          cwd: WT,
          projectKey: WT_KEY,
          folderName: 'wt',
          linkedWorktree: linked(WT, 'wt'),
          sessions: [sess('wt-claude', WT, WT_KEY, 'claude'), sess('wt-pi', WT, WT_KEY, 'pi')]
        },
        {
          cwd: OC_WT,
          projectKey: OC_KEY,
          folderName: 'feat',
          linkedWorktree: linked(OC_WT, 'feat'),
          sessions: [sess('oc-1', OC_WT, OC_KEY, 'opencode')]
        },
        // A similar key, an unrelated repo: nothing of it is taken along.
        {
          cwd: '/repo2',
          projectKey: '-repo2',
          folderName: 'repo2',
          sessions: [sess('r2-claude', '/repo2', '-repo2', 'claude')]
        },
        {
          cwd: '/repo2/.claude/worktrees/x',
          projectKey: '-repo2--claude-worktrees-x',
          folderName: 'x',
          linkedWorktree: { ...linked('/repo2/.claude/worktrees/x', 'x'), repoRoot: '/repo2' },
          sessions: [
            sess('r2-wt', '/repo2/.claude/worktrees/x', '-repo2--claude-worktrees-x', 'claude')
          ]
        }
      ]
      const manager = (): any => ({ cancel: vi.fn(), get: vi.fn(), forEach: vi.fn() })

      it('an existing parent: foreign worktree sessions go by id, Claude ones by their own key, the parent dir wholesale', async () => {
        syncCore.setDirectories(listing(true) as never)
        const m = manager()

        await deleteProject(m, '-repo')

        expect(deleteSessionByEngine.mock.calls.map((c) => [c[0], c[1], c[2]]).sort()).toEqual([
          ['oc-1', OC_KEY, 'opencode'],
          ['wt-pi', WT_KEY, 'pi']
        ])
        expect(deleteSessionFiles.mock.calls.map((c: unknown[]) => [c[0], c[1]])).toEqual([
          ['wt-claude', WT_KEY]
        ])
        expect(deleteProjectFiles.mock.calls).toEqual([['-repo']])
        expect(removeEmptyProjectDir.mock.calls.map((c) => c[0]).sort()).toEqual([OC_KEY, WT_KEY])
        expect(m.cancel.mock.calls.map((c: unknown[]) => c[0]).sort()).toEqual([
          'home-1',
          'oc-1',
          'wt-claude',
          'wt-pi'
        ])
      })

      it('a synthesised parent deletes the listed files and NEVER the parent folder', async () => {
        syncCore.setDirectories(listing(false) as never)

        await deleteProject(manager(), '-repo')

        expect(deleteSessionFiles.mock.calls.map((c: unknown[]) => [c[0], c[1]])).toEqual([
          ['wt-claude', WT_KEY]
        ])
        // Claude's per-repo memory lives in `projects/-repo/`: no wholesale delete, of it or anything.
        expect(deleteProjectFiles).not.toHaveBeenCalled()
        expect(removeEmptyProjectDir.mock.calls.map((c) => c[0])).not.toContain('-repo')
      })

      it('sweeps a live worktree session the listing does not hold, and nothing of another repo', async () => {
        syncCore.setDirectories(listing(true) as never)
        syncCore.emit('session:created', ['live-wt', { cwd: WT }])
        syncCore.emit('session:created', ['live-other', { cwd: '/repo2/.claude/worktrees/x' }])
        const m = manager()

        await deleteProject(m, '-repo')

        const cancelled = m.cancel.mock.calls.map((c: unknown[]) => c[0])
        expect(cancelled).toContain('live-wt')
        expect(cancelled).not.toContain('live-other')
        expect(cancelled).not.toContain('r2-claude')
        expect(cancelled).not.toContain('r2-wt')
        expect(deleteSessionByEngine.mock.calls.map((c) => c[0])).not.toContain('r2-wt')
        expect(deleteSessionFiles.mock.calls.map((c: unknown[]) => c[0])).not.toContain('r2-wt')
      })

      it('a request for the worktree’s own key deletes just that group, file by file, never wholesale', async () => {
        syncCore.setDirectories(listing(true) as never)

        await deleteProject(manager(), WT_KEY)

        expect(deleteSessionByEngine.mock.calls.map((c) => c[0])).toEqual(['wt-pi'])
        expect(deleteSessionFiles.mock.calls.map((c: unknown[]) => [c[0], c[1]])).toEqual([
          ['wt-claude', WT_KEY]
        ])
        expect(deleteProjectFiles).not.toHaveBeenCalled()
        expect(removeEmptyProjectDir.mock.calls).toEqual([[WT_KEY]])
      })

      it('a group of live, not-yet-listed sessions only: cancelled, storage deleted, no folder wholesale', async () => {
        syncCore.setDirectories(listing(true) as never)
        syncCore.emit('session:created', ['new-claude', { cwd: '/fresh/dir' }])
        syncCore.emit('session:created', ['new-pi', { cwd: '/fresh/dir', engineId: 'pi' }])
        syncCore.emit('session:created', ['elsewhere', { cwd: '/fresh/other' }])
        const m = manager()

        await deleteProject(m, '-fresh-dir')

        expect(m.cancel.mock.calls.map((c: unknown[]) => c[0]).sort()).toEqual([
          'new-claude',
          'new-pi'
        ])
        expect(deleteSessionFiles.mock.calls).toEqual([['new-claude', '-fresh-dir']])
        expect(deleteSessionByEngine).toHaveBeenCalledWith('new-pi', '-fresh-dir', 'pi')
        expect(deleteProjectFiles).not.toHaveBeenCalled()
        expect(syncCore.getCanonicalState().sessions['elsewhere']).toBeDefined()
      })

      it('...but never a session a listed group claims by directory or already holds', async () => {
        syncCore.setDirectories([
          {
            cwd: 'D:\\Work\\x',
            projectKey: 'D--Work-x',
            folderName: 'x',
            sessions: [sess('held', 'D:\\Work\\x', 'D--Work-x', 'claude')]
          }
        ] as never)
        syncCore.emit('session:created', ['claimed', { cwd: 'd:/work/x' }])
        syncCore.emit('session:created', ['held', { cwd: 'd:/work/x' }])
        const m = manager()

        await deleteProject(m, 'd--work-x')

        expect(m.cancel).not.toHaveBeenCalled()
        expect(deleteSessionFiles).not.toHaveBeenCalled()
        expect(deleteProjectFiles).not.toHaveBeenCalled()
      })

      it('a live session another listed group holds is cancelled with its project but its files are not named by cwd', async () => {
        syncCore.setDirectories([
          {
            cwd: '/repo',
            projectKey: '-repo',
            folderName: 'repo',
            sessions: [sess('p1', '/repo', '-repo', 'claude')]
          },
          {
            cwd: '/elsewhere',
            projectKey: '-elsewhere',
            folderName: 'elsewhere',
            sessions: [sess('moved', '/elsewhere', '-elsewhere', 'claude')]
          }
        ] as never)
        // Live in the repo's directory, but a different group lists it.
        syncCore.emit('session:created', ['moved', { cwd: '/repo' }])
        const m = manager()

        await deleteProject(m, '-repo')

        expect(m.cancel.mock.calls.map((c: unknown[]) => c[0])).toContain('moved')
        expect(
          deleteSessionFiles.mock.calls.map((c: unknown[]) => [c[0], c[1]])
        ).not.toContainEqual(['moved', '-repo'])
      })

      it('a key the listing has no group for deletes no folder and no listed session', async () => {
        syncCore.setDirectories(listing(false) as never)

        await deleteProject(manager(), '-gone')

        expect(deleteProjectFiles).not.toHaveBeenCalled()
        expect(deleteSessionFiles).not.toHaveBeenCalled()
        expect(deleteSessionByEngine).not.toHaveBeenCalled()
      })

      it('the live sweep is by directory: "/a-b" is not swept by deleting a repo whose worktree is "/a/b"', async () => {
        syncCore.setDirectories([
          {
            cwd: '/repo',
            projectKey: '-repo',
            folderName: 'repo',
            sessions: [sess('p1', '/repo', '-repo', 'claude')]
          },
          {
            cwd: '/a/b',
            projectKey: '-a-b',
            folderName: 'b',
            linkedWorktree: { worktreePath: '/a/b', repoRoot: '/repo', name: 'b', branch: 'b' },
            sessions: [sess('w1', '/a/b', '-a-b', 'claude')]
          }
        ] as never)
        syncCore.emit('session:created', ['live-lossy', { cwd: '/a-b' }])
        syncCore.emit('session:created', ['live-wt', { cwd: '/a/b' }])
        const m = manager()

        await deleteProject(m, '-repo')

        const cancelled = m.cancel.mock.calls.map((c: unknown[]) => c[0])
        expect(cancelled).toContain('live-wt')
        expect(cancelled).not.toContain('live-lossy')
        expect(syncCore.getCanonicalState().sessions['live-lossy']).toBeDefined()
        expect(deleteSessionFiles.mock.calls.map((c: unknown[]) => c[0])).not.toContain(
          'live-lossy'
        )
      })

      it('the live sweep ignores a drive-letter case or separator difference', async () => {
        syncCore.setDirectories([
          {
            cwd: 'D:\\Work\\repo',
            projectKey: 'D--Work-repo',
            folderName: 'repo',
            sessions: [sess('p1', 'D:\\Work\\repo', 'D--Work-repo', 'claude')]
          }
        ] as never)
        syncCore.emit('session:created', ['live-1', { cwd: 'd:/work/repo' }])
        const m = manager()

        await deleteProject(m, 'D--Work-repo')

        expect(m.cancel.mock.calls.map((c: unknown[]) => c[0])).toContain('live-1')
      })

      it('a live session the listing does not hold also loses its persisted history, by its own cwd key', async () => {
        syncCore.setDirectories(listing(true) as never)
        syncCore.emit('session:created', ['live-claude', { cwd: WT }])
        syncCore.emit('session:created', ['live-pi', { cwd: WT, engineId: 'pi' }])
        syncCore.emit('session:created', ['live-oc', { cwd: '/repo', engineId: 'opencode' }])

        await deleteProject(manager(), '-repo')

        // Claude: the file under the key of the session's own cwd.
        expect(deleteSessionFiles).toHaveBeenCalledWith('live-claude', WT_KEY)
        // opencode and pi: by engine session id, like the listed ones.
        expect(deleteSessionByEngine).toHaveBeenCalledWith('live-pi', WT_KEY, 'pi')
        expect(deleteSessionByEngine).toHaveBeenCalledWith('live-oc', '-repo', 'opencode')
        expect(deleteSessionFiles.mock.calls.map((c: unknown[]) => c[0])).not.toContain('live-pi')
      })

      it('a synthesised parent’s live session loses its history too, and the parent folder stays', async () => {
        syncCore.setDirectories(listing(false) as never)
        syncCore.emit('session:created', ['live-root', { cwd: '/repo' }])

        await deleteProject(manager(), '-repo')

        expect(deleteSessionFiles).toHaveBeenCalledWith('live-root', '-repo')
        expect(deleteProjectFiles).not.toHaveBeenCalled()
      })

      it('repo "/a/b" with no root group and its worktree "/a-b": only that worktree’s sessions, no folder wholesale', async () => {
        syncCore.setDirectories([
          {
            cwd: '/a-b',
            projectKey: '-a-b',
            folderName: 'a-b',
            linkedWorktree: { worktreePath: '/a-b', repoRoot: '/a/b', name: 'a-b', branch: 'b' },
            sessions: [sess('w1', '/a-b', '-a-b', 'claude'), sess('w2', '/a-b', '-a-b', 'pi')]
          }
        ] as never)

        await deleteProject(manager(), '-a-b')

        expect(deleteProjectFiles).not.toHaveBeenCalled()
        expect(deleteSessionFiles.mock.calls.map((c: unknown[]) => [c[0], c[1]])).toEqual([
          ['w1', '-a-b']
        ])
        expect(deleteSessionByEngine.mock.calls.map((c) => c[0])).toEqual(['w2'])
      })

      it('"/a-b" a worktree of "/other", "/wt" a worktree of "/a/b": deleting "-a-b" takes only "/wt"', async () => {
        syncCore.setDirectories([
          {
            cwd: '/a-b',
            projectKey: '-a-b',
            folderName: 'a-b',
            linkedWorktree: { worktreePath: '/a-b', repoRoot: '/other', name: 'a-b', branch: 'b' },
            sessions: [sess('other-wt', '/a-b', '-a-b', 'claude')]
          },
          {
            cwd: '/wt',
            projectKey: '-wt',
            folderName: 'wt',
            linkedWorktree: { worktreePath: '/wt', repoRoot: '/a/b', name: 'wt', branch: 'b' },
            sessions: [sess('mine', '/wt', '-wt', 'claude')]
          }
        ] as never)
        syncCore.emit('session:created', ['live-other', { cwd: '/a-b' }])
        const m = manager()

        await deleteProject(m, '-a-b')

        expect(deleteProjectFiles).not.toHaveBeenCalled()
        expect(deleteSessionFiles.mock.calls.map((c: unknown[]) => [c[0], c[1]])).toEqual([
          ['mine', '-wt']
        ])
        expect(m.cancel.mock.calls.map((c: unknown[]) => c[0])).toEqual(['mine'])
      })
    })

    it('one engine failing does not abandon the rest of the delete', async () => {
      const manager = { cancel: vi.fn(), get: vi.fn(), forEach: vi.fn() } as any
      deleteSessionByEngine.mockImplementation(async (id: string) => {
        if (id === 'oc-1') throw new Error('opencode server down')
      })
      syncCore.setDirectories([
        {
          cwd: '/repo',
          projectKey: '-repo',
          folderName: 'repo',
          sessions: [
            { sessionId: 'oc-1', cwd: '/repo', projectKey: '-repo', engineId: 'opencode' },
            { sessionId: 'pi-1', cwd: '/repo', projectKey: '-repo', engineId: 'pi' }
          ]
        }
      ] as never)

      await expect(deleteProject(manager, '-repo')).resolves.toBeUndefined()
      expect(deleteSessionByEngine).toHaveBeenCalledWith('pi-1', '-repo', 'pi')
      expect(deleteProjectFiles).toHaveBeenCalledWith('-repo')
    })
  })

  // -------------------------------------------------------------------------
  // ADR-105 §5: a deleted session takes its X-Agents with it — but only once the ENGINE has
  // accepted the delete. `session:removed` goes out before the engine is asked, so it cannot be
  // the trigger: a refused delete leaves a surviving parent that must keep its X-Agents.
  // -------------------------------------------------------------------------

  describe('a deleted session’s X-Agents end after the engine accepted the delete', () => {
    let endParent: ReturnType<typeof vi.spyOn>
    beforeEach(() => {
      vi.clearAllMocks()
      syncCore.resetCanonicalForTests()
      endParent = vi.spyOn(crossEngineDispatcher, 'endParent').mockImplementation(() => {})
    })
    afterEach(() => endParent.mockRestore())
    const manager = (): any => ({
      cancel: vi.fn(),
      get: vi.fn(),
      has: vi.fn(() => false),
      forEach: vi.fn()
    })

    it('Claude/opencode/pi: after the engine delete, not before, and not at all when it refuses', async () => {
      const order: string[] = []
      deleteSessionByEngine.mockImplementationOnce(async () => void order.push('engine'))
      endParent.mockImplementation(() => void order.push('end'))
      syncCore.emit('session:created', ['rid-ok', { cwd: '/repo' }])
      await deleteSession(manager(), 'rid-ok', '-repo', 'claude')
      expect(order).toEqual(['engine', 'end'])
      expect(endParent).toHaveBeenCalledWith('rid-ok')

      endParent.mockClear()
      deleteSessionByEngine.mockRejectedValueOnce(new Error('server down'))
      await expect(deleteSession(manager(), 'rid-no', '-repo', 'opencode')).rejects.toThrow(
        /server down/
      )
      expect(endParent).not.toHaveBeenCalled()
    })

    it('a best-effort engine that could not delete (`false`: opencode server down, pi file stuck) leaves the parent its X-Agents and its engine row', async () => {
      for (const engine of ['opencode', 'pi'] as const) {
        setSessionMeta(`${engine}-stuck`, { engineId: engine })
        deleteSessionByEngine.mockResolvedValueOnce(false)
        await deleteSession(manager(), `${engine}-stuck`, '-repo', engine)
        expect(endParent).not.toHaveBeenCalled()
        expect(getSessionMeta(`${engine}-stuck`)?.engineId).toBe(engine)

        deleteSessionByEngine.mockResolvedValueOnce(true)
        await deleteSession(manager(), `${engine}-stuck`, '-repo', engine)
        expect(endParent).toHaveBeenCalledWith(`${engine}-stuck`)
        endParent.mockClear()
      }
    })

    it('deleteProject: an opencode and a pi session whose delete reported `false` are survivors too', async () => {
      deleteSessionByEngine.mockImplementation(async (id: string) => id.endsWith('-ok'))
      for (const id of ['oc-stuck', 'pi-stuck', 'oc-ok']) setSessionMeta(id, { engineId: 'pi' })
      syncCore.setDirectories([
        {
          cwd: '/repo',
          projectKey: '-repo',
          folderName: 'repo',
          sessions: [
            { sessionId: 'oc-stuck', cwd: '/repo', projectKey: '-repo', engineId: 'opencode' },
            { sessionId: 'pi-stuck', cwd: '/repo', projectKey: '-repo', engineId: 'pi' },
            { sessionId: 'oc-ok', cwd: '/repo', projectKey: '-repo', engineId: 'opencode' }
          ]
        }
      ] as never)
      await deleteProject(manager(), '-repo')
      expect(endParent.mock.calls.map((c) => c[0])).toEqual(['oc-ok'])
      expect(getSessionMeta('oc-stuck')).toBeDefined()
      expect(getSessionMeta('oc-ok')).toBeUndefined()
    })

    it('deleteProject: when the whole project dir is removed, a Claude transcript that could not be deleted still keeps its X-Agents', async () => {
      deleteSessionFiles.mockImplementation(async (id: string) => {
        if (id === 'cl-stuck') throw new Error('EBUSY')
      })
      syncCore.setDirectories([
        {
          cwd: '/repo',
          projectKey: '-repo',
          folderName: 'repo',
          sessions: [
            {
              // relocated into a worktree's project dir: deleted one by one, dir or no dir
              sessionId: 'cl-stuck',
              cwd: '/repo',
              projectKey: '-repo--claude-worktrees-wt',
              engineId: 'claude'
            },
            { sessionId: 'cl-fine', cwd: '/repo', projectKey: '-repo', engineId: 'claude' }
          ]
        }
      ] as never)
      await deleteProject(manager(), '-repo')
      expect(deleteProjectFiles).toHaveBeenCalledWith('-repo') // the dir goes either way
      expect(endParent.mock.calls.map((c) => c[0])).toEqual(['cl-fine'])
    })

    it('deleteProject: every session the engines deleted ends; a survivor keeps its X-Agents', async () => {
      deleteSessionByEngine.mockImplementation(async (id: string) => {
        if (id === 'oc-live') throw new Error('opencode server down')
      })
      syncCore.setDirectories([
        {
          cwd: '/repo',
          projectKey: '-repo',
          folderName: 'repo',
          sessions: [
            { sessionId: 'oc-live', cwd: '/repo', projectKey: '-repo', engineId: 'opencode' },
            { sessionId: 'pi-gone', cwd: '/repo', projectKey: '-repo', engineId: 'pi' },
            { sessionId: 'cl-gone', cwd: '/repo', projectKey: '-repo', engineId: 'claude' }
          ]
        }
      ] as never)
      await deleteProject(manager(), '-repo')
      expect(endParent.mock.calls.map((c) => c[0]).sort()).toEqual(['cl-gone', 'pi-gone'])
    })
  })

  // -------------------------------------------------------------------------
  // F4 — clear-conversation is an event, and it never touches the engine
  // -------------------------------------------------------------------------

  describe('clearConversation', () => {
    beforeEach(() => {
      vi.clearAllMocks()
      syncCore.resetCanonicalForTests()
    })

    it('emits the replicated reset with the mode the client resolved', async () => {
      const manager = makeManager(undefined)
      const sink = vi.fn()
      const off = addSyncSubscriber(sink)
      try {
        await clearConversation(manager, 'rid-clear', 'acceptEdits')
        expect(sink).toHaveBeenCalledWith(expect.any(Number), 'session:conversation-cleared', [
          'rid-clear',
          { permissionMode: 'acceptEdits' }
        ])
      } finally {
        off()
      }
    })

    it('drops an unknown mode rather than replicating it (remote-reachable channel)', async () => {
      const manager = makeManager(undefined)
      const sink = vi.fn()
      const off = addSyncSubscriber(sink)
      try {
        await clearConversation(manager, 'rid-clear', 'not-a-mode')
        expect(sink).toHaveBeenCalledWith(expect.any(Number), 'session:conversation-cleared', [
          'rid-clear',
          { permissionMode: undefined }
        ])
      } finally {
        off()
      }
    })

    /**
     * R11. The fold writes `queue: []` into canonical and every replica, so an
     * item left in the engine's own `SessionQueue` would be a queue of record
     * that disagrees with the queue that actually runs (ADR-053) — injected into
     * the next turn with no card, no take-back and no transcript row.
     * `recallQueued` is the honest primitive: the items come back as `recalled`.
     */
    it('empties the engine queue of record before replicating the reset', async () => {
      const order: string[] = []
      const recallQueued = vi.fn(async () => {
        order.push('recall')
        return { recalled: ['later'], notRecalled: 0 }
      })
      const manager = makeManager(makeSessionStub({ recallQueued }))
      const off = addSyncSubscriber((_seq, channel) => void order.push(channel))
      try {
        await clearConversation(manager, 'rid-clear', 'default')
      } finally {
        off()
      }
      // The recall lands BEFORE the fold: replicating first would let a queued
      // item survive into the next turn behind an already-emptied queue card.
      expect(order).toEqual(['recall', 'session:conversation-cleared'])
    })

    it('still replicates the reset when the queue recall throws', async () => {
      // A dead child must not block the reset the user asked for — the fold is
      // what they see.
      const manager = makeManager(
        makeSessionStub({
          recallQueued: vi.fn(async () => {
            throw new Error('child is gone')
          })
        })
      )
      const sink = vi.fn()
      const off = addSyncSubscriber(sink)
      try {
        await expect(clearConversation(manager, 'rid-clear', 'default')).resolves.toBeUndefined()
        expect(sink).toHaveBeenCalledWith(
          expect.any(Number),
          'session:conversation-cleared',
          expect.anything()
        )
      } finally {
        off()
      }
    })
  })

  // -------------------------------------------------------------------------
  // R5 — the pre-spawn echoes are deleted, not merely unused
  // -------------------------------------------------------------------------

  describe('pre-spawn config echoes (deleted — R5)', () => {
    it('setPermissionMode emits NOTHING when no session exists', async () => {
      // It used to emit `session:permission-mode` here "so other clients looking
      // at the same pre-spawn session see the pick". No other client can: a
      // not-yet-spawned session lives only in its creator's replica. With
      // `ensured()` gone the emit reached nobody and still cost a ring entry.
      const manager = makeManager(undefined)
      const sink = vi.fn()
      const off = addSyncSubscriber(sink)
      try {
        await setPermissionMode(manager, 'rid-pre-spawn', 'plan')
        expect(sink).not.toHaveBeenCalled()
      } finally {
        off()
      }
    })

    it('setModel emits NOTHING when no session exists', async () => {
      const manager = { get: vi.fn(() => undefined), forEach: vi.fn() } as any
      const sink = vi.fn()
      const off = addSyncSubscriber(sink)
      try {
        await setModel(manager, 'rid-pre-spawn', 'opus')
        expect(sink).not.toHaveBeenCalled()
      } finally {
        off()
      }
    })

    it('setModel STILL emits for a live session', async () => {
      const manager = {
        get: vi.fn(() => makeSessionStub({ applyConfig: vi.fn(async () => {}) })),
        forEach: vi.fn()
      } as any
      const sink = vi.fn()
      const off = addSyncSubscriber(sink)
      try {
        await setModel(manager, 'rid-live', 'opus')
        expect(sink).toHaveBeenCalledWith(expect.any(Number), 'session:config-changed', [
          'rid-live',
          { model: 'opus', reasoningVariant: null }
        ])
      } finally {
        off()
      }
    })
  })
})

describe('live config host functions delegate to applyConfig', () => {
  it('effort and thinking mode reach applyConfig, the variant and mode emit as before', async () => {
    const applyConfig = vi.fn(async () => {})
    const manager = { get: () => makeSessionStub({ applyConfig }), forEach: vi.fn() } as any
    const sink = vi.fn()
    const off = addSyncSubscriber(sink)
    try {
      await setEffort(manager, 'r', 'high')
      setThinkingMode(manager, 'r', 'adaptive')
      setReasoningVariant(manager, 'r', null)
      expect(applyConfig.mock.calls).toEqual([
        [{ effort: 'high' }],
        [{ thinkingMode: 'adaptive' }],
        [{ reasoningVariant: null }]
      ])
      expect(sink).toHaveBeenCalledWith(expect.any(Number), 'session:config-changed', [
        'r',
        { reasoningVariant: null }
      ])
    } finally {
      off()
    }
  })

  it('a model that takes no effort returns before applyConfig', async () => {
    const applyConfig = vi.fn(async () => {})
    const manager = {
      get: () =>
        makeSessionStub({
          applyConfig,
          capabilities: {
            ...resolveClaudeCapabilities('default'),
            reasoning: { effort: null, thinking: null }
          }
        }),
      forEach: vi.fn()
    } as any
    await setEffort(manager, 'r', 'high')
    expect(applyConfig).not.toHaveBeenCalled()
  })

  it('announceSpawnConfig emits a spawn variant and nothing otherwise', () => {
    const sink = vi.fn()
    const off = addSyncSubscriber(sink)
    try {
      announceSpawnConfig('r', { model: 'm' })
      announceSpawnConfig('r', { reasoningVariant: null })
      announceSpawnConfig('r', undefined)
      expect(sink).not.toHaveBeenCalled()
      announceSpawnConfig('r', { reasoningVariant: 'high' })
      expect(sink).toHaveBeenCalledWith(expect.any(Number), 'session:config-changed', [
        'r',
        { reasoningVariant: 'high' }
      ])
    } finally {
      off()
    }
  })
})

describe('judgeModelSupport — the automode:judge-model-support body', () => {
  beforeEach(() => {
    describeJudgeModels.mockClear()
  })

  it('hands a valid engine and value list to the resolver', async () => {
    await expect(judgeModelSupport('pi', ['openai-codex/gpt-5.4'])).resolves.toEqual({
      'openai-codex/gpt-5.4': { ok: true }
    })
    expect(describeJudgeModels).toHaveBeenCalledWith('pi', ['openai-codex/gpt-5.4'])
  })

  it('refuses an engine without a ClaudeUI judge, and a malformed value list', async () => {
    await expect(judgeModelSupport('claude', ['x'])).rejects.toThrow(/unsupported engine/)
    await expect(judgeModelSupport('opencode', 'openai/gpt-5')).rejects.toThrow(/array of strings/)
    await expect(judgeModelSupport('opencode', ['ok', 7])).rejects.toThrow(/array of strings/)
    expect(describeJudgeModels).not.toHaveBeenCalled()
  })
})

describe('judgeRouteResting — the automode:judge-route-resting body', () => {
  const NOW = Date.UTC(2026, 9, 23, 12, 0, 0)
  const route = routeFor('chatgpt', 'gpt-6-luna')
  const accountRoute = {
    ...route,
    account: { ...route.account, accountId: 'acct-biz', accountKey: 'chatgpt:ws-biz:user-biz' }
  }

  beforeEach(() => {
    resolveJudgeRoute.mockReset()
    clearCooldowns()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
  })
  afterEach(() => {
    vi.useRealTimers()
    clearCooldowns()
  })

  it('a cooling route answers when it recovers', async () => {
    resolveJudgeRoute.mockResolvedValue({ ok: true, route })
    noteRateLimited(judgeRouteKey(route), NOW + 3_600_000)
    await expect(judgeRouteResting('pi', 'openai-codex/gpt-6-luna')).resolves.toEqual({
      until: NOW + 3_600_000
    })
    // No account named → the active one: the resolver is asked the way the primary asks.
    expect(resolveJudgeRoute).toHaveBeenCalledWith('pi', 'openai-codex/gpt-6-luna')
  })

  it('a route that is not cooling is null, and so is one whose rest is over', async () => {
    resolveJudgeRoute.mockResolvedValue({ ok: true, route })
    await expect(judgeRouteResting('opencode', 'openai/gpt-6-luna')).resolves.toBeNull()
    noteRateLimited(judgeRouteKey(route), NOW + 1_000)
    vi.setSystemTime(NOW + 2_000)
    await expect(judgeRouteResting('opencode', 'openai/gpt-6-luna')).resolves.toBeNull()
  })

  it('resolves the route for the named account, and each account rests on its own', async () => {
    resolveJudgeRoute.mockImplementation(async (_e: string, _m: string, _d: object, o?: any) => ({
      ok: true,
      route: o?.chatgptAccountId === 'acct-biz' ? accountRoute : route
    }))
    noteRateLimited(judgeRouteKey(route), NOW + 60_000)

    await expect(judgeRouteResting('pi', 'openai-codex/gpt-6-luna')).resolves.toEqual({
      until: NOW + 60_000
    })
    await expect(judgeRouteResting('pi', 'openai-codex/gpt-6-luna', 'acct-biz')).resolves.toBeNull()
    expect(resolveJudgeRoute).toHaveBeenLastCalledWith(
      'pi',
      'openai-codex/gpt-6-luna',
      {},
      { chatgptAccountId: 'acct-biz' }
    )
    noteRateLimited(judgeRouteKey(accountRoute), NOW + 120_000)
    await expect(judgeRouteResting('pi', 'openai-codex/gpt-6-luna', 'acct-biz')).resolves.toEqual({
      until: NOW + 120_000
    })
  })

  it('a null account (a web client serialises a missing argument as null) is the active one', async () => {
    resolveJudgeRoute.mockResolvedValue({ ok: true, route })
    await expect(judgeRouteResting('pi', 'openai-codex/gpt-6-luna', null)).resolves.toBeNull()
    expect(resolveJudgeRoute).toHaveBeenCalledWith('pi', 'openai-codex/gpt-6-luna')
  })

  it('a model or account ClaudeUI cannot route is null, not an error', async () => {
    resolveJudgeRoute.mockResolvedValue({
      ok: false,
      code: 'no-shared-provider',
      reason: 'Set up inside pi.'
    })
    await expect(judgeRouteResting('pi', 'nonsense/model')).resolves.toBeNull()
    await expect(judgeRouteResting('pi', '')).resolves.toBeNull()
    await expect(judgeRouteResting('pi', 'openai-codex/x', 'removed-account')).resolves.toBeNull()
  })

  it('a resolver that fails (an unreadable vault) is null too', async () => {
    resolveJudgeRoute.mockRejectedValue(new Error('vault unreadable'))
    await expect(judgeRouteResting('pi', 'openai-codex/gpt-6-luna')).resolves.toBeNull()
  })

  it('refuses an engine without a ClaudeUI judge and malformed arguments, before resolving', async () => {
    await expect(judgeRouteResting('claude', 'x')).rejects.toThrow(/unsupported engine/)
    await expect(judgeRouteResting('pi', 7)).rejects.toThrow(/model must be a string/)
    await expect(judgeRouteResting('pi', 'x', 7)).rejects.toThrow(/accountId must be a string/)
    expect(resolveJudgeRoute).not.toHaveBeenCalled()
  })
})

describe('sendPrompt — origin and the held inbox (slice 1a)', () => {
  const CWD = '/tmp/cwd'
  let n = 0

  /** A live session double that records what the engine was asked, in order. */
  function liveSession(rid: string, over: Record<string, unknown> = {}): any {
    const calls: string[] = []
    const session: any = makeSessionStub({
      engineId: 'opencode',
      originLedger: new TurnOriginLedger(),
      getSessionId: () => null,
      calls,
      run: vi.fn((prompt: string) => {
        calls.push(`run:${prompt}`)
        session.willQueue = true
        return Promise.resolve()
      }),
      enqueuePrompt: vi.fn((text: string, _a: unknown, _r: unknown, origin?: string) => {
        calls.push(`enqueue:${text}${origin ? `:${origin}` : ''}`)
      }),
      deliverNonUser: vi.fn(async (item: { text: string }) => {
        calls.push(`deliver:${item.text}`)
        session.willQueue = true
        return 'started'
      }),
      ...over
    })
    syncCore.emit('session:created', [rid, { cwd: CWD }])
    return session
  }
  const ridOf = (): string => `rid-send-${process.pid}-${++n}`

  it('a user prompt resets taint and budget, then runs at once when nothing is held', async () => {
    const rid = ridOf()
    const session = liveSession(rid)
    session.originLedger.nonUserDelivered()
    session.originLedger.agentTurnStarted()
    const out = sendPrompt(makeManager(session), rid, 'hello')
    // Still synchronous: an inbox that is empty costs the prompt path nothing.
    expect(out).toBeUndefined()
    expect(session.calls).toEqual(['run:hello'])
    expect(session.originLedger.userOriginClean).toBe(true)
    expect(session.originLedger.agentTurnStartsSinceUser).toBe(0)
  })

  it('held items go out FIRST, in order, and the prompt then queues behind the turn they start', async () => {
    const rid = ridOf()
    const session = liveSession(rid)
    const manager = makeManager(session)
    // Held while it was idle and nothing woke it.
    const held = { origin: 'agent-note' as const, from: { key: 'k', title: 'T' }, wake: false }
    await deliver(manager, rid, { ...held, text: 'held one' })
    await deliver(manager, rid, { ...held, text: 'held two' })
    expect(session.calls).toEqual([])

    await sendPrompt(manager, rid, 'user prompt')
    expect(session.calls).toEqual(['deliver:held one', 'deliver:held two', 'enqueue:user prompt'])
    expect(session.run).not.toHaveBeenCalled()
    // The turn now carries agent text: the user speaking did not clean it.
    expect(session.originLedger.userOriginClean).toBe(false)
    expect(syncCore.getCanonicalState().sessions[rid].heldCount).toBe(0)
  })

  it('keepInboxHeld (the hand-off instruction) does not lead its turn with the held inbox', async () => {
    const rid = ridOf()
    const session = liveSession(rid)
    const manager = makeManager(session)
    await deliver(manager, rid, {
      origin: 'agent-note',
      from: { key: 'k', title: 'T' },
      wake: false,
      text: 'held one'
    })
    await sendPrompt(manager, rid, 'hand off now', undefined, {
      origin: 'host-instruction',
      keepInboxHeld: true
    })
    expect(session.calls.some((c) => c.startsWith('deliver:'))).toBe(false)
    expect(syncCore.getCanonicalState().sessions[rid].heldCount).toBe(1)
  })

  it('a busy session keeps its inbox: nothing flushes into a turn that is not starting', async () => {
    const rid = ridOf()
    const session = liveSession(rid)
    const manager = makeManager(session)
    await deliver(manager, rid, {
      origin: 'agent-note',
      from: { key: 'k', title: 'T' },
      wake: false,
      text: 'held'
    })
    session.willQueue = true
    sendPrompt(manager, rid, 'while busy')
    expect(session.calls).toEqual(['enqueue:while busy'])
    expect(syncCore.getCanonicalState().sessions[rid].heldCount).toBe(1)
  })

  it('a prompt that only QUEUES behind an agent-started turn leaves taint and budget alone (review M1)', async () => {
    const rid = ridOf()
    const session = liveSession(rid)
    const manager = makeManager(session)
    // A message woke the session: the turn is running with agent text in it.
    expect(
      await deliver(manager, rid, {
        origin: 'session-message',
        from: { key: 'k', title: 'T' },
        wake: false,
        text: 'wake up'
      })
    ).toEqual({ result: 'delivered' })
    expect(session.willQueue).toBe(true)
    expect(session.originLedger.userOriginClean).toBe(false)

    sendPrompt(manager, rid, 'ok')

    expect(session.calls.at(-1)).toBe('enqueue:ok')
    expect(session.originLedger.userOriginClean).toBe(false)
    expect(session.originLedger.agentTurnStartsSinceUser).toBe(1)
  })

  it('a host-instruction is still a user row, marked; queued, it keeps the marker', () => {
    const rid = ridOf()
    const session = liveSession(rid, { engineId: 'claude' })
    const events: Array<[string, unknown]> = []
    const off = addSyncSubscriber((_seq: number, channel: string, args: unknown[]) => {
      if (channel === 'session:user-message') events.push([channel, args[1]])
    })
    try {
      sendPrompt(makeManager(session), rid, 'wrap up now', undefined, {
        origin: 'host-instruction'
      })
      expect(events).toEqual([
        [
          'session:user-message',
          expect.objectContaining({ prompt: 'wrap up now', origin: 'host-instruction' })
        ]
      ])
      const rows = syncCore.getCanonicalState().sessions[rid].messages
      expect(rows).toEqual([expect.objectContaining({ role: 'user', hostInstruction: true })])

      session.willQueue = true
      sendPrompt(makeManager(session), rid, 'again', undefined, { origin: 'host-instruction' })
      expect(session.enqueuePrompt).toHaveBeenLastCalledWith(
        'again',
        undefined,
        undefined,
        'host-instruction'
      )
    } finally {
      off()
    }
  })

  describe('stopTask tells the model the user stopped the agent (a host-instruction, once)', () => {
    const NOTE =
      'The user stopped the "x" subagent started by call call_1. Do not restart it or redo its work unless the user asks.'
    const stoppable = (rid: string, stop: () => Promise<Record<string, unknown>>) =>
      liveSession(rid, { stopTask: vi.fn(stop) })

    it('sends one note through the host-instruction path (queued behind a running turn), and does not leak it to the caller', async () => {
      const rid = ridOf()
      const session = stoppable(rid, async () => ({ success: true, hostNote: NOTE }))
      session.willQueue = true
      const res = await stopTask(makeManager(session), rid, 'call_1')
      expect(res).toEqual({ success: true })
      expect(session.calls).toEqual([`enqueue:${NOTE}:host-instruction`])
    })

    it('an idle session starts a turn on it, as a labelled user row', async () => {
      const rid = ridOf()
      const session = stoppable(rid, async () => ({ success: true, hostNote: NOTE }))
      const events: unknown[] = []
      const off = addSyncSubscriber((_seq: number, channel: string, args: unknown[]) => {
        if (channel === 'session:user-message') events.push(args[1])
      })
      try {
        await stopTask(makeManager(session), rid, 'call_1')
        expect(session.calls).toEqual([`run:${NOTE}`])
        expect(events).toEqual([
          expect.objectContaining({ prompt: NOTE, origin: 'host-instruction' })
        ])
      } finally {
        off()
      }
    })

    it('a stop that interrupted nothing (error result) or came without a note sends nothing', async () => {
      const rid = ridOf()
      const failing = stoppable(rid, async () => ({
        success: false,
        error: 'No running agent for that card'
      }))
      expect(await stopTask(makeManager(failing), rid, 'call_1')).toEqual({
        success: false,
        error: 'No running agent for that card'
      })
      const plain = stoppable(rid, async () => ({ success: true }))
      expect(await stopTask(makeManager(plain), rid, 'call_1')).toEqual({ success: true })
      expect(failing.calls).toEqual([])
      expect(plain.calls).toEqual([])
    })

    it('a note that cannot be sent does not fail the stop', async () => {
      const rid = ridOf()
      const session = stoppable(rid, async () => ({ success: true, hostNote: NOTE }))
      session.run = vi.fn(() => {
        throw new Error('engine gone')
      })
      expect(await stopTask(makeManager(session), rid, 'call_1')).toEqual({ success: true })
    })
  })

  it('the brief a session tool sends keeps the session "started by an agent"; a client prompt clears it (slice 1c)', () => {
    const rid = ridOf()
    const session = liveSession(rid, { engineId: 'claude' })
    session.originLedger.markAgentCreated()
    sendPrompt(makeManager(session), rid, 'Background: …', undefined, {
      origin: 'user',
      agentBrief: true
    })
    expect(session.originLedger.agentCreated).toBe(true)
    // …and the host's own instruction does not clear it either.
    session.willQueue = false
    sendPrompt(makeManager(session), rid, 'wrap up', undefined, { origin: 'host-instruction' })
    expect(session.originLedger.agentCreated).toBe(true)
    expect(session.originLedger.hostInstructionTurn).toBe(true)
    session.willQueue = false
    sendPrompt(makeManager(session), rid, 'typed by the user')
    expect(session.originLedger.agentCreated).toBe(false)
    expect(session.originLedger.hostInstructionTurn).toBe(false)
  })

  it('only a client prompt is recorded on the session’s link, so the wait survives a restart (slice 1c)', async () => {
    const { insertSessionRef, upsertSessionLink, getSessionLink } =
      await import('../../services/db')
    const rid = ridOf()
    const session = liveSession(rid, { engineId: 'claude' })
    const ref = `s-hc${process.pid}-${n}`
    insertSessionRef({ ref, engine: 'claude', sessionId: null, routingId: rid })
    upsertSessionLink({
      childRef: ref,
      parentRef: 's-parent',
      kind: 'started',
      createdBy: 'agent',
      grouped: true,
      state: 'live'
    })
    const prompted = (): number | null | undefined => getSessionLink(ref)?.clientPromptedAt
    sendPrompt(makeManager(session), rid, 'brief', undefined, { origin: 'user', agentBrief: true })
    expect(prompted()).toBeNull()
    session.willQueue = false
    sendPrompt(makeManager(session), rid, 'wrap up', undefined, { origin: 'host-instruction' })
    expect(prompted()).toBeNull()
    session.willQueue = false
    sendPrompt(makeManager(session), rid, 'typed by the user')
    expect(prompted()).toEqual(expect.any(Number))
  })

  it('a brief sent while the child is busy is queued as a brief, not as a typed prompt (slice 1c)', () => {
    const rid = ridOf()
    const session = liveSession(rid, { engineId: 'claude' })
    session.willQueue = true
    sendPrompt(makeManager(session), rid, 'Background: …', undefined, {
      origin: 'user',
      agentBrief: true
    })
    expect(session.enqueuePrompt).toHaveBeenLastCalledWith(
      'Background: …',
      undefined,
      undefined,
      'agent-brief'
    )
    sendPrompt(makeManager(session), rid, 'typed while busy')
    expect(session.enqueuePrompt).toHaveBeenLastCalledWith('typed while busy', undefined, undefined)
  })

  it('a typed prompt carries no marker', () => {
    const rid = ridOf()
    const session = liveSession(rid, { engineId: 'claude' })
    sendPrompt(makeManager(session), rid, 'typed')
    const rows = syncCore.getCanonicalState().sessions[rid].messages
    expect(rows).toEqual([expect.objectContaining({ role: 'user' })])
    expect(rows[0]).not.toHaveProperty('hostInstruction')
  })
})

describe('sendPrompt — a resumed session waits for its own totals seed', () => {
  let n = 0
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 5; i++) await Promise.resolve()
  }

  /** A Claude-shaped double whose `resumeSeedReady` the test controls. */
  function resumed(
    seed: () => Promise<void> | undefined,
    engineId = 'claude'
  ): { rid: string; session: any } {
    const rid = `rid-seedready-${process.pid}-${++n}`
    const calls: string[] = []
    const session: any = makeSessionStub({
      engineId,
      originLedger: new TurnOriginLedger(),
      getSessionId: () => null,
      calls,
      run: vi.fn((prompt: string) => {
        calls.push(`run:${prompt}`)
        session.willQueue = true
        return Promise.resolve()
      }),
      enqueuePrompt: vi.fn((text: string) => calls.push(`enqueue:${text}`)),
      resumeSeedReady: seed
    })
    syncCore.emit('session:created', [rid, { cwd: '/tmp/cwd' }])
    return { rid, session }
  }

  it('a seed that never settles holds the prompt back; settling releases it', async () => {
    let release!: () => void
    const pending = new Promise<void>((r) => (release = r))
    const { rid, session } = resumed(() => pending)
    const out = sendPrompt(makeManager(session), rid, 'hello')
    expect(out).toBeInstanceOf(Promise)
    await flush()
    expect(session.run).not.toHaveBeenCalled() // PRE-FIX: delivered at once, onto zero totals

    release()
    await out
    expect(session.calls).toEqual(['run:hello'])
  })

  it('two sends during the wait go out in the order they arrived', async () => {
    let release!: () => void
    const pending = new Promise<void>((r) => (release = r))
    const { rid, session } = resumed(() => pending)
    const manager = makeManager(session)
    const a = sendPrompt(manager, rid, 'one')
    const b = sendPrompt(manager, rid, 'two')
    release()
    await Promise.all([a, b])
    // The first starts the turn; the second finds it running and queues behind it.
    expect(session.calls).toEqual(['run:one', 'enqueue:two'])
  })

  it("also waits for canonical's own read (both gates, not either)", async () => {
    let releaseSeed!: () => void
    let releaseRead!: () => void
    const totals = new Promise<void>((r) => (releaseSeed = r))
    const { rid, session } = resumed(() => totals)
    syncCore.trackSeed(rid, new Promise<void>((r) => (releaseRead = r)))
    const out = sendPrompt(makeManager(session), rid, 'hello')

    releaseSeed()
    await flush()
    expect(session.run).not.toHaveBeenCalled() // totals landed, canonical's read has not
    releaseRead()
    await out
    expect(session.calls).toEqual(['run:hello'])
  })

  it('stays synchronous when the seed has nothing to wait for (undefined)', () => {
    const { rid, session } = resumed(() => undefined)
    const out = sendPrompt(makeManager(session), rid, 'hello')
    expect(out).toBeUndefined()
    expect(session.calls).toEqual(['run:hello'])
  })

  it('an engine without the hook (opencode, pi) is unaffected', () => {
    for (const engineId of ['opencode', 'pi']) {
      const { rid, session } = resumed(() => new Promise<void>(() => {}), engineId)
      delete session.resumeSeedReady
      const out = sendPrompt(makeManager(session), rid, 'hi')
      expect(out).toBeUndefined()
      expect(session.calls).toEqual(['run:hi'])
    }
  })
})

describe('allowPeerMessages — the session:allow-peer-messages body', () => {
  it('hands the request to the session and returns its answer', async () => {
    const allow = vi.fn(async () => ({ success: true }))
    const manager = makeManager(makeSessionStub({ allowPeerMessages: allow }))
    await expect(allowPeerMessages(manager, 'rid-1')).resolves.toEqual({ success: true })
    expect(allow).toHaveBeenCalledTimes(1)
  })

  it('says no, rather than failing, for a session that holds no peer messages or none at all', async () => {
    const refusal = { success: false, error: 'This session does not hold peer messages' }
    await expect(allowPeerMessages(makeManager(makeSessionStub()), 'rid-1')).resolves.toEqual(
      refusal
    )
    await expect(allowPeerMessages(makeManager(undefined), 'ghost')).resolves.toEqual(refusal)
  })

  it('is the same call over the remote dispatcher as directly (a chat command on the session)', async () => {
    const manager = makeManager(
      makeSessionStub({ allowPeerMessages: vi.fn(async () => ({ success: true })) })
    )
    const registry = new CommandRegistry()
    const dispatcher = new RemoteDispatcher(registry)
    registry.register({
      channel: 'session:allow-peer-messages',
      capability: 'chat',
      kind: 'command',
      sessionIdArg: 0,
      transport: 'remote',
      handler: (rid: string) => allowPeerMessages(manager, rid)
    })
    const viaDispatcher = await dispatcher.handle(
      { type: 'invoke', id: '1', channel: 'session:allow-peer-messages', args: ['rid-1'] },
      makeRemoteConnection('password', null)
    )
    expect(viaDispatcher).toEqual(await allowPeerMessages(manager, 'rid-1'))
  })
})

describe('setWorkspaceTrustAndNotify — the claude:set-workspace-trust body', () => {
  const STATE = { root: '/tmp/repo-a', trusted: true, worktree: false }
  const refresh = () => vi.fn(async () => {})

  beforeEach(() => {
    vi.useFakeTimers()
    setWorkspaceTrust.mockReset()
    setWorkspaceTrust.mockResolvedValue(STATE)
  })
  afterEach(() => vi.useRealTimers())

  it('refreshes only Claude sessions on the same project, once, after the delay', async () => {
    const same = makeSessionStub({ cwd: '/tmp/repo-a', notifySettingsChanged: refresh() })
    const other = makeSessionStub({ cwd: '/tmp/repo-b', notifySettingsChanged: refresh() })
    const oc = makeSessionStub({
      engineId: 'opencode',
      cwd: '/tmp/repo-a',
      notifySettingsChanged: refresh()
    })
    const noSeam = makeSessionStub({ cwd: '/tmp/repo-a' }) // a session without the seam must not throw
    // A session whose key cannot be derived must not abort the refresh (or throw in the main process).
    const broken = makeSessionStub({ cwd: undefined as any, notifySettingsChanged: refresh() })
    const all = [broken, same, other, oc, noSeam]
    const manager = { forEach: (cb: (s: any) => void) => all.forEach(cb) } as any

    await expect(setWorkspaceTrustAndNotify(manager, '/tmp/repo-a', true)).resolves.toEqual(STATE)
    expect(setWorkspaceTrust).toHaveBeenCalledWith('/tmp/repo-a', true)
    expect(same.notifySettingsChanged).not.toHaveBeenCalled()

    vi.advanceTimersByTime(TRUST_REFRESH_DELAY_MS - 1)
    expect(same.notifySettingsChanged).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    vi.advanceTimersByTime(60_000)
    expect(same.notifySettingsChanged).toHaveBeenCalledTimes(1)
    expect(other.notifySettingsChanged).not.toHaveBeenCalled()
    expect(oc.notifySettingsChanged).not.toHaveBeenCalled()
  })

  it('schedules nothing when the write fails', async () => {
    setWorkspaceTrust.mockRejectedValueOnce(new Error('locked'))
    const s = makeSessionStub({ cwd: '/tmp/repo-a', notifySettingsChanged: refresh() })
    await expect(setWorkspaceTrustAndNotify(makeManager(s), '/tmp/repo-a', true)).rejects.toThrow(
      'locked'
    )
    vi.advanceTimersByTime(TRUST_REFRESH_DELAY_MS * 2)
    expect(s.notifySettingsChanged).not.toHaveBeenCalled()
  })
})

describe('loadSkillDetails', () => {
  const SKILL = { name: 'mine', description: 'd', source: 'user', path: '/p', content: 'c' }

  beforeEach(() => resolveCatalog.mockClear())

  it('asks the addressed session, with that session cwd', async () => {
    const discoverSkills = vi.fn(async () => [SKILL])
    const manager = makeManager(makeSessionStub({ cwd: '/sess/cwd', discoverSkills }))

    await expect(loadSkillDetails(manager, 'route-1', '/other')).resolves.toEqual([SKILL])

    expect(manager.get).toHaveBeenCalledWith('route-1')
    expect(discoverSkills).toHaveBeenCalledWith('/sess/cwd')
    expect(resolveCatalog).not.toHaveBeenCalled()
  })

  it('falls back to the catalog for the cwd when no live session answers', async () => {
    resolveCatalog.mockReturnValue({
      entries: [
        {
          name: 'proj',
          description: 'p',
          source: 'project',
          file: '/repo/.claude/skills/proj/SKILL.md',
          body: 'body',
          kind: 'skill',
          userInvocable: true,
          modelInvocable: true,
          claudeOnly: ['context']
        }
      ],
      skipped: []
    })
    const manager = { get: vi.fn(() => undefined) } as any

    const result = await loadSkillDetails(manager, 'gone', '/repo')

    expect(resolveCatalog).toHaveBeenCalledWith('/repo')
    expect(result).toHaveLength(1)
    expect(result[0]).toMatchObject({ name: 'proj', source: 'project', content: 'body' })
    // The fallback is Claude's own view: nothing to flag as unapplied.
    expect(result[0].claudeOnly).toBeUndefined()
  })

  it('uses the catalog when no routing id is given', async () => {
    const manager = { get: vi.fn() } as any
    await loadSkillDetails(manager, null, '/repo')
    expect(manager.get).not.toHaveBeenCalled()
    expect(resolveCatalog).toHaveBeenCalledWith('/repo')
  })
})
