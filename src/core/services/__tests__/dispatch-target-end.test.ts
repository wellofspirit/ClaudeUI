/**
 * @vitest-environment node
 *
 * Ending an X-Agent for good (ADR-105 §5), as far as its ledger row alone can do it: the
 * harness-side state an ended X-Agent leaves behind (opencode's session, pi's session
 * directory), and the boot sweep of X-Agents whose parent session no longer exists.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

vi.mock('../logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}))
// The sweep's default check reads ~/.claude; every test here injects its own.
vi.mock('../opencode-session-list', () => ({
  deleteOpencodeSession: vi.fn(async () => {})
}))

import {
  prepareAgyDataDir,
  removeHarnessState,
  sweepAgyOrphanFolders,
  sweepOrphanDispatchTargets
} from '../dispatch-target-end'
import type { DispatchTargetRow } from '../dispatch-target-ledger'
import { ensurePiScratchpad, removePiScratchpad } from '../../pi/pi-scratchpad'

const row = (over: Partial<DispatchTargetRow> = {}): DispatchTargetRow => ({
  id: 's-abc123',
  engine: 'pi',
  harnessRef: 'harness-1',
  parentSessionId: 'parent-1',
  parentEngine: 'claude',
  parentToolUseId: 'toolu_1',
  cwd: '/proj',
  parentCwd: '/proj',
  model: 'm',
  launchMode: 'default',
  accountKey: null,
  callerRestriction: null,
  name: null,
  description: null,
  handBack: false,
  state: 'idle',
  createdAt: 1,
  lastActiveAt: 1,
  ...over
})

describe('removeHarnessState', () => {
  let home = ''
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-end-'))
  })
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }))

  const piDir = (id: string): string => path.join(home, '.claude', 'ui', 'dispatch', 'pi', id)

  it('agy cleanup only removes a real ref folder; links inside never delete their referent', async () => {
    const dir = await prepareAgyDataDir('s-abc123', true, home)
    const outside = path.join(home, 'outside')
    fs.mkdirSync(outside)
    fs.writeFileSync(path.join(outside, 'keep'), 'safe')
    fs.symlinkSync(outside, path.join(dir, 'nested'), 'junction')
    const end = (id: string) => removeHarnessState(row({ id, engine: 'antigravity' }), { home })
    await end('s-abc123')
    expect(fs.existsSync(dir)).toBe(false)
    await end('s-abc123')
    await end('../../outside')
    fs.symlinkSync(outside, dir, 'junction')
    await end('s-abc123')
    expect(fs.lstatSync(dir).isSymbolicLink()).toBe(true)
    expect(fs.readFileSync(path.join(outside, 'keep'), 'utf8')).toBe('safe')
    const parent = path.dirname(dir)
    fs.rmSync(parent, { recursive: true })
    fs.symlinkSync(outside, parent, 'junction')
    fs.mkdirSync(path.join(outside, 's-abc123'))
    await end('s-abc123')
    expect(fs.existsSync(path.join(outside, 's-abc123'))).toBe(true)
  })

  it('uses a linked Claude config root, but never follows links inside the pinned root', async () => {
    const storage = path.join(home, 'dotfiles')
    fs.mkdirSync(storage)
    fs.symlinkSync(storage, path.join(home, '.claude'), 'junction')
    const dir = await prepareAgyDataDir('s-111111', true, home)
    expect(dir).toBe(
      path.join(fs.realpathSync.native(storage), 'ui', 'dispatch', 'antigravity', 's-111111')
    )
    expect(await prepareAgyDataDir('s-111111', false, home)).toBe(dir)
    await removeHarnessState(row({ id: 's-111111', engine: 'antigravity' }), { home })
    expect(fs.existsSync(dir)).toBe(false)
  })

  it('removes an agy target of a proven-gone Claude parent, but not a live foreign owner’s folder', async () => {
    const rows = ['s-000001', 's-000002'].map((id) => row({ id, engine: 'antigravity' }))
    const dirs = await Promise.all(rows.map((r) => prepareAgyDataDir(r.id, true, home)))
    const update = vi.fn()
    expect(
      sweepOrphanDispatchTargets({
        home,
        rows: () => rows,
        goneParents: () => ['parent-1'],
        ledger: {
          get: (id) => rows.find((r) => r.id === id),
          update,
          ownedByOtherLiveInstance: (id) => id === rows[1].id
        },
        deferOpencodeDelete: vi.fn()
      })
    ).toBe(1)
    expect(update).toHaveBeenCalledTimes(1)
    expect(update).toHaveBeenCalledWith(rows[0].id, expect.objectContaining({ state: 'stopped' }))
    await vi.waitFor(() => expect(fs.existsSync(dirs[0])).toBe(false))
    expect(fs.existsSync(dirs[1])).toBe(true)
  })

  it('sweeps only an old real ref directory with no ledger row (even stopped rows are kept)', async () => {
    const dir = await prepareAgyDataDir('s-000001', true, home),
      parent = path.dirname(dir)
    const old = (d: string) => fs.utimesSync(d, new Date(0), new Date(0))
    old(dir)
    const recorded = await prepareAgyDataDir('s-000002', true, home)
    old(recorded)
    await prepareAgyDataDir('s-000003', true, home)
    const bad = path.join(parent, 'bad-id')
    fs.mkdirSync(bad)
    old(bad)
    fs.symlinkSync(bad, path.join(parent, 's-000004'), 'junction')
    const file = path.join(parent, 's-000005')
    fs.writeFileSync(file, 'not a folder')
    old(file)
    await sweepAgyOrphanFolders(home, (id) =>
      id === 's-000002' ? row({ id, state: 'stopped' }) : undefined
    )
    expect(fs.readdirSync(parent).sort()).toEqual([
      'bad-id',
      's-000002',
      's-000003',
      's-000004',
      's-000005'
    ])
  })

  it('removes a pi X-Agent’s session directory — that one and nothing beside it', async () => {
    for (const id of ['s-abc123', 's-other1']) {
      fs.mkdirSync(path.join(piDir(id), 'nested'), { recursive: true })
      fs.writeFileSync(path.join(piDir(id), 'session.jsonl'), '{}\n')
    }
    await removeHarnessState(row({ id: 's-abc123', engine: 'pi' }), { home })
    expect(fs.existsSync(piDir('s-abc123'))).toBe(false)
    expect(fs.existsSync(path.join(piDir('s-other1'), 'session.jsonl'))).toBe(true)
  })

  it('removes a pi X-Agent’s scratchpad (ADR-110) by its ledger id — its own, not another X-Agent’s or a session’s', async () => {
    const own = ensurePiScratchpad('/proj', 'dispatch-s-abc123', { tmpdir: () => home })!
    const other = ensurePiScratchpad('/proj', 'dispatch-s-other1', { tmpdir: () => home })!
    const session = ensurePiScratchpad('/proj', 's-abc123', { tmpdir: () => home })!
    fs.writeFileSync(path.join(own.dir, 'x.txt'), 'x')
    await removeHarnessState(row({ id: 's-abc123', engine: 'pi' }), {
      home,
      removeScratchpad: (key) => removePiScratchpad(key, { tmpdir: () => home })
    })
    expect(fs.existsSync(own.dir)).toBe(false)
    expect(fs.existsSync(other.dir)).toBe(true)
    expect(fs.existsSync(session.dir)).toBe(true)
  })

  it('only a pi row asks for a scratchpad removal', async () => {
    const removeScratchpad = vi.fn()
    for (const engine of ['claude', 'opencode'] as const)
      await removeHarnessState(row({ engine }), {
        home,
        removeScratchpad,
        deleteOpencodeSession: async () => true
      })
    expect(removeScratchpad).not.toHaveBeenCalled()
    await removeHarnessState(row({ engine: 'pi' }), { home, removeScratchpad })
    expect(removeScratchpad).toHaveBeenCalledWith('dispatch-s-abc123')
  })

  it('a directory that is already gone is not an error', async () => {
    await expect(removeHarnessState(row({ engine: 'pi' }), { home })).resolves.toBe(true)
  })

  it('deletes an opencode X-Agent’s session by its harness id', async () => {
    const del = vi.fn(async () => true)
    const end = (): Promise<boolean> =>
      removeHarnessState(row({ engine: 'opencode', harnessRef: 'ses_1' }), {
        deleteOpencodeSession: del
      })
    expect(await end()).toBe(true)
    expect(del).toHaveBeenCalledWith('ses_1')
    // The server is down: the session is still there, and the caller must know.
    del.mockResolvedValueOnce(false)
    expect(await end()).toBe(false)
  })

  it('leaves a Claude transcript alone', async () => {
    const del = vi.fn(async () => true)
    const rm = vi.fn(async () => {})
    await removeHarnessState(row({ engine: 'claude' }), {
      deleteOpencodeSession: del,
      removeDir: rm
    })
    expect(del).not.toHaveBeenCalled()
    expect(rm).not.toHaveBeenCalled()
  })

  it('never throws: a failing delete or a path that is not a ref only logs', async () => {
    const boom = vi.fn(async () => {
      throw new Error('server down')
    })
    await expect(
      removeHarnessState(row({ engine: 'opencode' }), { deleteOpencodeSession: boom })
    ).resolves.toBe(false)
    await expect(
      removeHarnessState(row({ id: '../../etc', engine: 'pi' }), { home })
    ).resolves.toBe(false)
    expect(fs.existsSync(home)).toBe(true)
  })
})

describe('sweepOrphanDispatchTargets', () => {
  function setup(rows: DispatchTargetRow[], gone: string[]) {
    const update = vi.fn()
    const removed = vi.fn(async () => {})
    // The boot sweep never deletes an opencode session itself: that would start a server.
    const immediate = vi.fn(async () => true)
    const deferred = vi.fn<(sessionId: string, onDeleted: () => void) => void>()
    const asked: string[][] = []
    const ended = sweepOrphanDispatchTargets({
      rows: () => rows,
      goneParents: (ids) => {
        asked.push(ids)
        return ids.filter((id) => gone.includes(id))
      },
      ledger: { update },
      deleteOpencodeSession: immediate,
      deferOpencodeDelete: deferred,
      removeDir: removed,
      now: () => 99
    })
    return { ended, update, removed, immediate, deferred, asked }
  }

  it('ends the X-Agents of a parent that is positively gone and leaves every other one alone', async () => {
    const t = setup(
      [
        row({ id: 's-g00001', parentSessionId: 'gone' }),
        row({ id: 's-g00002', parentSessionId: 'gone', engine: 'opencode', harnessRef: 'ses_9' }),
        row({ id: 's-h00001', parentSessionId: 'here' })
      ],
      ['gone']
    )
    expect(t.ended).toBe(2)
    expect(t.update).toHaveBeenCalledTimes(2)
    expect(t.update).toHaveBeenCalledWith('s-g00001', { state: 'stopped', lastActiveAt: 99 })
    expect(t.update).toHaveBeenCalledWith('s-g00002', { state: 'stopped', lastActiveAt: 99 })
    expect(t.update).not.toHaveBeenCalledWith('s-h00001', expect.anything())
    // Their harness state goes too: pi's directory at once, opencode's session when a
    // server is up anyway — never by starting one at boot.
    expect(t.removed).toHaveBeenCalledTimes(1)
    expect(t.deferred).toHaveBeenCalledWith('ses_9', expect.any(Function))
    expect(t.deferred).toHaveBeenCalledTimes(1)
    expect(t.immediate).not.toHaveBeenCalled()
    // `ended` says the state IS gone: pi's now; opencode's only once a server deleted it, so a quit
    // before that leaves a row the next start's sweep finds again.
    await vi.waitFor(() => expect(t.update).toHaveBeenCalledWith('s-g00001', { state: 'ended' }))
    expect(t.update).not.toHaveBeenCalledWith('s-g00002', { state: 'ended' })
    t.deferred.mock.calls[0][1]()
    await vi.waitFor(() => expect(t.update).toHaveBeenCalledWith('s-g00002', { state: 'ended' }))
  })

  it('only a CLAUDE parent can be proven gone: another engine’s parent is never asked about', () => {
    const t = setup(
      [
        row({ id: 's-oc0001', parentSessionId: 'oc-parent', parentEngine: 'opencode' }),
        row({ id: 's-pi0001', parentSessionId: 'pi-parent', parentEngine: 'pi' }),
        row({ id: 's-ag0001', parentSessionId: 'agy-parent', parentEngine: 'antigravity' })
      ],
      ['oc-parent', 'pi-parent']
    )
    expect(t.ended).toBe(0)
    expect(t.update).not.toHaveBeenCalled()
    expect(t.asked).toEqual([]) // nothing to ask about
  })

  it('asks once per parent, and a parent it cannot classify (store unreadable) stays', () => {
    const t = setup(
      [
        row({ id: 's-a00001', parentSessionId: 'p' }),
        row({ id: 's-a00002', parentSessionId: 'p' })
      ],
      [] // the check proved nothing
    )
    expect(t.asked).toEqual([['p']])
    expect(t.ended).toBe(0)
    expect(t.update).not.toHaveBeenCalled()
  })

  it('keeps the harness state of a row it could not mark stopped, and never throws', () => {
    const removed = vi.fn(async () => {})
    const ended = sweepOrphanDispatchTargets({
      rows: () => [row({ id: 's-b00001', parentSessionId: 'gone', engine: 'opencode' })],
      goneParents: (ids) => ids,
      ledger: {
        update: () => {
          throw new Error('locked')
        }
      },
      deferOpencodeDelete: removed
    })
    expect(ended).toBe(0)
    expect(removed).not.toHaveBeenCalled()
    expect(
      sweepOrphanDispatchTargets({
        rows: () => {
          throw new Error('no ledger')
        }
      })
    ).toBe(0)
  })
})
