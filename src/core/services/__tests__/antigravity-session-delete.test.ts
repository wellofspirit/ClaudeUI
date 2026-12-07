/**
 * @vitest-environment node
 *
 * Antigravity's delete (ADR-025; S6 spec §4 with the design review's M1–M3, m1–m3, m10–m12, Q7,
 * and the Part C review's MJ1, mi1–mi6): a real temp agy data folder, the real activity registry,
 * brain removal, parser and private HOME, and a FAKE `agy conversations clean` that does to the
 * folder what agy does (P-D3: it removes the root's and its subagents' `.db`, and never enters
 * `brain/`), with its real output (the probes' captures). No agy runs; nothing outside
 * os.tmpdir() is named.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const mocks = vi.hoisted(() => ({
  meta: vi.fn(),
  deleteMeta: vi.fn(),
  findListed: vi.fn(),
  forget: vi.fn(),
  refresh: vi.fn(),
  problem: vi.fn(),
  logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }
}))
vi.mock('../db', () => ({
  getSessionMeta: mocks.meta,
  deleteAgyConversationMeta: mocks.deleteMeta
}))
vi.mock('../antigravity-session-list', () => ({
  findListedAgySession: mocks.findListed,
  forgetAgySession: mocks.forget,
  refreshAgySessionList: mocks.refresh,
  agySessionListProblem: mocks.problem
}))
vi.mock('../logger', () => ({ logger: mocks.logger }))

import {
  deleteAntigravitySession,
  resetAgyDeleteForTests,
  type AgyDeleteDeps
} from '../antigravity-session-delete'
import {
  agyHolders,
  claimAgyConversation,
  isAgyDeleteLocked,
  onAgyConversationChanged,
  reserveAgyConversation,
  resetAgyActivityForTests,
  type AgyProcessHandle
} from '../../antigravity/agy-activity'
import { agyDataDirs, type AgyDataDirs } from '../../antigravity/agy-data-dirs'
import {
  CHILD,
  DELETED_ROOT_WITH_CHILD,
  DRY_RUN_ROOT_WITH_CHILD,
  DRY_RUN_SEED,
  ROOT,
  SEED,
  notFoundStderr,
  rootTable
} from '../../antigravity/__tests__/agy-clean-fixtures'
import { fakeCleanAgy, seedAgyConversation } from '../../antigravity/__tests__/agy-clean-fake'

const THIRD = 'c0ffee00-0000-4000-8000-000000000003'

let base: string
let dirs: AgyDataDirs
let homes: string
let listed: Set<string>

const dbFile = (id: string): string => path.join(dirs.conversationsDir, `${id}.db`)
const brain = (id: string): string => path.join(dirs.brainDir, id)
const has = (p: string): boolean => fs.existsSync(p)
const write = (p: string, content = 'x'): void => {
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, content)
}
const seed = (id: string): void => seedAgyConversation(dirs, id)
/** M3 / mi6: no private HOME (a link to the whole store) outlives a delete, whatever its outcome. */
const noPrivateHome = (): boolean => !has(homes) || fs.readdirSync(homes).length === 0

/** A process the registry tracks; `exitsOnKill: false` ignores SIGKILL (the bound decides). */
function holder(kind: 'live' | 'aux', exitsOnKill = true) {
  let exit!: () => void
  const exited = new Promise<void>((resolve) => {
    exit = resolve
  })
  const h = {
    kind,
    exited,
    exit,
    killTree: vi.fn(() => {
      if (exitsOnKill) exit()
    })
  }
  return h as typeof h & AgyProcessHandle
}

let agy: ReturnType<typeof fakeCleanAgy>
let fileHolders: ReturnType<typeof vi.fn>
let deps: AgyDeleteDeps

beforeEach(() => {
  vi.clearAllMocks()
  resetAgyActivityForTests()
  resetAgyDeleteForTests()
  base = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'agy-delete-')))
  dirs = agyDataDirs(path.join(base, 'gemini'))
  homes = path.join(base, 'homes')
  fs.mkdirSync(dirs.conversationsDir, { recursive: true })
  fs.mkdirSync(dirs.brainDir, { recursive: true })
  seed(ROOT)
  seed(CHILD)
  seed(SEED)
  agy = fakeCleanAgy(dirs)
  fileHolders = vi.fn(async () => ({ state: 'free' }))
  // agy lists its root conversations (never a subagent, nor one never prompted).
  listed = new Set([ROOT, SEED, THIRD])
  mocks.findListed.mockImplementation(async (id: string) =>
    listed.has(id) ? { sessionId: id } : undefined
  )
  // A listing can be made now (null: nothing was read, see NM1).
  mocks.refresh.mockResolvedValue([])
  mocks.problem.mockReturnValue(null)
  mocks.meta.mockReturnValue(undefined)
  deps = {
    dataDirs: () => dirs,
    locate: () => ({ launch: { command: '/fake/agy', args: [] }, version: null }),
    runClean: agy.runClean,
    homeBase: homes,
    fileHolders: fileHolders as unknown as AgyDeleteDeps['fileHolders'],
    exitWaitMs: 200,
    closeWaitMs: 100
  }
})
afterEach(() => {
  try {
    fs.chmodSync(dirs.conversationsDir, 0o755)
  } catch {
    /* gone or a link */
  }
  fs.rmSync(base, { recursive: true, force: true })
})

describe('deleteAntigravitySession: the accepted delete', () => {
  it('runs agy’s preview then its delete, removes both brains, and touches nothing else', async () => {
    const changed: Array<string | undefined> = []
    onAgyConversationChanged((id) => changed.push(id))
    await expect(deleteAntigravitySession(ROOT, deps)).resolves.toBe(true)
    expect(agy.calls.map((c) => [c.mode, c.id])).toEqual([
      ['dry-run', ROOT],
      ['yes', ROOT]
    ])
    expect(has(dbFile(ROOT)) || has(dbFile(CHILD))).toBe(false)
    expect(has(brain(ROOT)) || has(brain(CHILD))).toBe(false)
    expect(has(dbFile(SEED)) && has(path.join(brain(SEED), 'scratch', 'notes.md'))).toBe(true)
    expect(mocks.forget).toHaveBeenCalledWith(ROOT)
    expect(mocks.deleteMeta.mock.calls).toEqual([[ROOT]])
    expect(changed).toEqual([ROOT])
    expect(isAgyDeleteLocked(ROOT) || isAgyDeleteLocked(CHILD)).toBe(false)
  })

  it('M3: under the override agy runs with a private HOME whose `.gemini` is the snapshot’s folder, removed afterwards; the folder survives', async () => {
    await deleteAntigravitySession(ROOT, deps)
    for (const call of agy.calls) {
      expect(call.target.geminiDir).toBe(dirs.geminiDir)
      expect(path.dirname(call.target.home!)).toBe(homes)
      expect(call.resolved).toBe(fs.realpathSync(dirs.geminiDir))
    }
    expect(new Set(agy.calls.map((c) => c.target.home)).size).toBe(1)
    expect(noPrivateHome()).toBe(true)
    expect(has(dbFile(SEED))).toBe(true)
  })

  it('without the override no private HOME is made (agy reads the real `$HOME/.gemini`)', async () => {
    const plain: AgyDataDirs = { ...dirs, passGeminiDir: false, geminiDirArgs: [] }
    await expect(deleteAntigravitySession(ROOT, { ...deps, dataDirs: () => plain })).resolves.toBe(
      true
    )
    expect(has(homes)).toBe(false)
    for (const call of agy.calls) expect(call.target).toEqual({ geminiDir: plain.geminiDir })
  })

  it('M1: the locks hold and every holder has exited before agy runs; brains go only after agy’s delete', async () => {
    const aux = holder('aux')
    const live = holder('live')
    // A cold load held it, then a live start took it (an aux claim under a live one is refused).
    expect('release' in claimAgyConversation(ROOT, aux)).toBe(true)
    expect('release' in claimAgyConversation(ROOT, live)).toBe(true)
    const seen: string[] = []
    agy.whileRunning(async (mode) => {
      expect(aux.killTree).toHaveBeenCalled()
      expect(live.killTree).toHaveBeenCalled()
      expect(isAgyDeleteLocked(ROOT)).toBe(true)
      expect(claimAgyConversation(ROOT, holder('live'))).toEqual({ refused: 'deleting' })
      expect(reserveAgyConversation(ROOT)).toEqual({ refused: 'deleting' })
      // mi1: the subagent the preview named is locked for the delete itself.
      if (mode === 'yes') {
        expect(isAgyDeleteLocked(CHILD)).toBe(true)
        expect(claimAgyConversation(CHILD, holder('aux'))).toEqual({ refused: 'deleting' })
      }
      seen.push(`${mode}:${has(brain(ROOT))}`)
    })
    await expect(deleteAntigravitySession(ROOT, deps)).resolves.toBe(true)
    expect(seen).toEqual(['dry-run:true', 'yes:true'])
    expect(has(brain(ROOT))).toBe(false)
    expect(isAgyDeleteLocked(ROOT) || isAgyDeleteLocked(CHILD)).toBe(false)
  })

  it('mi1/mi2: a subagent held by ClaudeUI’s reader is ended before anyone else’s hold is checked', async () => {
    const reader = holder('aux')
    claimAgyConversation(CHILD, reader)
    fileHolders.mockImplementation(async (file: string) => {
      if (file === dbFile(CHILD)) expect(agyHolders(CHILD)).toEqual([])
      return { state: 'free' }
    })
    await expect(deleteAntigravitySession(ROOT, deps)).resolves.toBe(true)
    expect(reader.killTree).toHaveBeenCalled()
    expect(fileHolders).toHaveBeenCalledWith(dbFile(CHILD))
  })
})

describe('deleteAntigravitySession: a live start racing the delete (minor 5)', () => {
  it('a start that reserved before the lock lands into the quiesce and is ended before agy runs', async () => {
    const start = reserveAgyConversation(ROOT)
    if ('refused' in start) throw new Error('reserved')
    const late = holder('live')
    agy.whileRunning(() => {
      expect(late.killTree).toHaveBeenCalled()
    })
    const deleting = deleteAntigravitySession(ROOT, deps)
    // The start's process comes up while the delete waits for it.
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(agy.calls).toEqual([])
    start.land(late)
    await expect(deleting).resolves.toBe(true)
    expect(late.killTree).toHaveBeenCalled()
  })

  it('a start after the lock is refused; one that gave up lets the delete go on', async () => {
    const abandoned = reserveAgyConversation(ROOT)
    if ('refused' in abandoned) throw new Error('reserved')
    agy.whileRunning(() => {
      expect(reserveAgyConversation(ROOT)).toEqual({ refused: 'deleting' })
    })
    const deleting = deleteAntigravitySession(ROOT, deps)
    setTimeout(() => abandoned.cancel(), 10)
    await expect(deleting).resolves.toBe(true)
  })

  it('a start that never lands or gives up: false, and agy never runs', async () => {
    const stuck = reserveAgyConversation(ROOT)
    if ('refused' in stuck) throw new Error('reserved')
    await expect(deleteAntigravitySession(ROOT, deps)).resolves.toBe(false)
    expect(agy.calls).toEqual([])
    expect(has(dbFile(ROOT)) && has(brain(ROOT))).toBe(true)
    expect(mocks.deleteMeta).not.toHaveBeenCalled()
    stuck.cancel()
  })
})

describe('deleteAntigravitySession: who may be deleted (m11, MJ1)', () => {
  it.each([['../x'], [ROOT.toUpperCase()], [ROOT.slice(0, 8)], ['-rf'], ['']])(
    'refuses %j before anything runs',
    async (id) => {
      await expect(deleteAntigravitySession(id, deps)).rejects.toThrow(
        /Invalid Antigravity conversation id/
      )
      expect(agy.runClean).not.toHaveBeenCalled()
      expect(mocks.findListed).not.toHaveBeenCalled()
    }
  )

  it('refuses an id agy does not list and ClaudeUI never opened (after one refresh)', async () => {
    listed.clear()
    await expect(deleteAntigravitySession(ROOT, deps)).rejects.toThrow(
      /neither lists it nor opened/
    )
    expect(mocks.refresh).toHaveBeenCalledWith('explicit')
    mocks.meta.mockReturnValue({ engineId: 'claude' }) // another engine's row is not one
    await expect(deleteAntigravitySession(ROOT, deps)).rejects.toThrow(/neither lists/)
    expect(agy.runClean).not.toHaveBeenCalled()
    expect(has(brain(ROOT))).toBe(true)
  })

  it('MJ1: a meta row (client-writable) never admits an id agy still has: refused, nothing touched', async () => {
    listed.clear()
    mocks.meta.mockImplementation((id: string) =>
      id === ROOT ? { engineId: 'antigravity' } : undefined
    )
    const live = holder('live')
    claimAgyConversation(ROOT, live)
    await expect(deleteAntigravitySession(ROOT, deps)).rejects.toThrow(
      /not one ClaudeUI can delete/
    )
    expect(agy.runClean).not.toHaveBeenCalled()
    expect(live.killTree).not.toHaveBeenCalled()
    expect(has(dbFile(ROOT)) && has(brain(ROOT)) && has(brain(CHILD))).toBe(true)
    expect(mocks.forget).not.toHaveBeenCalled()
  })

  it('MJ1: a subagent named directly (its meta row planted) is refused, nothing touched', async () => {
    mocks.meta.mockImplementation((id: string) =>
      id === CHILD ? { engineId: 'antigravity' } : undefined
    )
    await expect(deleteAntigravitySession(CHILD, deps)).rejects.toThrow(
      /not one ClaudeUI can delete/
    )
    expect(agy.runClean).not.toHaveBeenCalled()
    expect(has(dbFile(CHILD)) && has(brain(CHILD))).toBe(true)
  })

  it('MJ1: an opened, unlisted id with no database is a ghost: agy confirms it has none (NM2), then only its orphan brain goes', async () => {
    fs.rmSync(dbFile(ROOT))
    listed.clear()
    mocks.meta.mockImplementation((id: string) =>
      id === ROOT ? { engineId: 'antigravity' } : undefined
    )
    const changed: Array<string | undefined> = []
    onAgyConversationChanged((id) => changed.push(id))
    await expect(deleteAntigravitySession(ROOT, deps)).resolves.toBe(true)
    // Only a dry run (it deletes nothing), under the same private HOME, removed afterwards.
    expect(agy.calls.map((c) => [c.mode, c.id])).toEqual([['dry-run', ROOT]])
    expect(agy.calls[0].resolved).toBe(fs.realpathSync(dirs.geminiDir))
    expect(noPrivateHome()).toBe(true)
    expect(has(brain(ROOT))).toBe(false)
    expect(has(brain(CHILD)) && has(dbFile(CHILD))).toBe(true)
    expect(mocks.forget).toHaveBeenCalledWith(ROOT)
    expect(changed).toEqual([ROOT])
    expect(isAgyDeleteLocked(ROOT)).toBe(false)
  })

  it('MJ1: a ghost whose database appears while its holders end is refused after all', async () => {
    fs.rmSync(dbFile(ROOT))
    listed.clear()
    mocks.meta.mockImplementation((id: string) =>
      id === ROOT ? { engineId: 'antigravity' } : undefined
    )
    const writer = holder('live')
    writer.killTree.mockImplementation(() => {
      write(dbFile(ROOT), 'sqlite')
      writer.exit()
    })
    claimAgyConversation(ROOT, writer)
    await expect(deleteAntigravitySession(ROOT, deps)).rejects.toThrow(
      /not one ClaudeUI can delete/
    )
    expect(has(brain(ROOT))).toBe(true)
    expect(isAgyDeleteLocked(ROOT)).toBe(false)
  })

  it('MJ1: listing wins: a listed id with a meta row goes through agy', async () => {
    mocks.meta.mockReturnValue({ engineId: 'antigravity' })
    await expect(deleteAntigravitySession(SEED, deps)).resolves.toBe(true)
    expect(agy.calls.map((c) => c.mode)).toEqual(['dry-run', 'yes'])
  })
})

describe('deleteAntigravitySession: agy still has it (false: the session survives)', () => {
  it('no agy, or no data folder: nothing runs', async () => {
    await expect(deleteAntigravitySession(ROOT, { ...deps, locate: () => null })).resolves.toBe(
      false
    )
    await expect(
      deleteAntigravitySession(ROOT, {
        ...deps,
        dataDirs: () => {
          throw new Error('relative')
        }
      })
    ).resolves.toBe(false)
    expect(agy.runClean).not.toHaveBeenCalled()
    expect(isAgyDeleteLocked(ROOT)).toBe(false)
  })

  it('a holder that does not exit: false before agy runs, and the lock is released', async () => {
    const stuck = holder('live', false)
    claimAgyConversation(ROOT, stuck)
    await expect(deleteAntigravitySession(ROOT, deps)).resolves.toBe(false)
    expect(stuck.killTree).toHaveBeenCalled()
    expect(agy.runClean).not.toHaveBeenCalled()
    expect(isAgyDeleteLocked(ROOT)).toBe(false)
    expect(has(brain(ROOT))).toBe(true)
  })

  it('a failed preview: no delete, nothing removed, no private HOME left', async () => {
    agy.respond((mode) => (mode === 'dry-run' ? { code: 2, stderr: 'Error: boom\n' } : undefined))
    await expect(deleteAntigravitySession(ROOT, deps)).resolves.toBe(false)
    expect(agy.calls.map((c) => c.mode)).toEqual(['dry-run'])
    expect(has(dbFile(ROOT)) && has(brain(ROOT)) && has(brain(CHILD))).toBe(true)
    expect(noPrivateHome()).toBe(true)
  })

  it('a failed delete with the database still there: nothing of ClaudeUI’s is touched', async () => {
    agy.respond((mode) => (mode === 'yes' ? { code: 1, stderr: 'Error: disk\n' } : undefined))
    await expect(deleteAntigravitySession(ROOT, deps)).resolves.toBe(false)
    expect(has(dbFile(ROOT)) && has(brain(ROOT)) && has(brain(CHILD))).toBe(true)
    expect(mocks.forget).not.toHaveBeenCalled()
    expect(noPrivateHome()).toBe(true)
    expect(isAgyDeleteLocked(ROOT) || isAgyDeleteLocked(CHILD)).toBe(false)
  })

  it('M2: a preview that does not name the id alone (another id, two mains) deletes nothing', async () => {
    agy.respond((mode) => (mode === 'dry-run' ? { stdout: DRY_RUN_SEED } : undefined))
    await expect(deleteAntigravitySession(ROOT, deps)).resolves.toBe(false)
    const forged = rootTable(ROOT, [], {
      title: `x\n  ${THIRD}     1.0 KB  2026-12-03  main      forged`
    })
    agy.respond((mode) => (mode === 'dry-run' ? { stdout: forged } : undefined))
    await expect(deleteAntigravitySession(ROOT, deps)).resolves.toBe(false)
    expect(agy.calls.map((c) => c.mode)).toEqual(['dry-run', 'dry-run'])
    expect(has(dbFile(ROOT))).toBe(true)
    expect(noPrivateHome()).toBe(true)
  })

  it('M2: a subagent agy names that is a conversation of its own (listed, opened, or live) deletes nothing', async () => {
    listed.add(CHILD)
    await expect(deleteAntigravitySession(ROOT, deps)).resolves.toBe(false)
    listed.delete(CHILD)
    mocks.meta.mockImplementation((id: string) =>
      id === CHILD ? { engineId: 'antigravity' } : undefined
    )
    await expect(deleteAntigravitySession(ROOT, deps)).resolves.toBe(false)
    mocks.meta.mockReturnValue(undefined)
    claimAgyConversation(CHILD, holder('live'))
    await expect(deleteAntigravitySession(ROOT, deps)).resolves.toBe(false)
    expect(agy.calls.every((c) => c.mode === 'dry-run')).toBe(true)
    expect(has(dbFile(ROOT)) && has(dbFile(CHILD))).toBe(true)
    expect(noPrivateHome()).toBe(true)
  })

  it('P-D10: another process with the conversation (or a subagent) open: refused, "close it there first"', async () => {
    fileHolders.mockImplementation(async (file: string) =>
      file === dbFile(ROOT) ? { state: 'held', pids: [4242] } : { state: 'free' }
    )
    await expect(deleteAntigravitySession(ROOT, deps)).resolves.toBe(false)
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      'AntigravityDelete',
      expect.stringContaining('close it there first')
    )
    fileHolders.mockImplementation(async (file: string) =>
      file === dbFile(CHILD) ? { state: 'held', pids: [4243] } : { state: 'free' }
    )
    await expect(deleteAntigravitySession(ROOT, deps)).resolves.toBe(false)
    expect(agy.calls.every((c) => c.mode === 'dry-run')).toBe(true)
    expect(has(dbFile(ROOT))).toBe(true)
    expect(noPrivateHome()).toBe(true)
    expect(isAgyDeleteLocked(CHILD)).toBe(false)
  })

  it('mi2: an inexact preview still checks every subagent row it names', async () => {
    agy.respond((mode) =>
      mode === 'dry-run' ? { stdout: rootTable(ROOT, [CHILD], { header: 2 }) } : undefined
    )
    fileHolders.mockImplementation(async (file: string) =>
      file === dbFile(CHILD) ? { state: 'held', pids: [7] } : { state: 'free' }
    )
    await expect(deleteAntigravitySession(ROOT, deps)).resolves.toBe(false)
    expect(agy.calls.map((c) => c.mode)).toEqual(['dry-run'])
  })

  it('mi3: a check that ran and gave no answer refuses; only no check at all goes on, logged', async () => {
    fileHolders.mockResolvedValue({ state: 'failed', reason: 'lsof gave no answer (timed out)' })
    await expect(deleteAntigravitySession(ROOT, deps)).resolves.toBe(false)
    expect(agy.calls.map((c) => c.mode)).toEqual(['dry-run'])
    expect(noPrivateHome()).toBe(true)
    fileHolders.mockResolvedValue({ state: 'unknown', reason: 'no lsof and no /proc' })
    await expect(deleteAntigravitySession(ROOT, deps)).resolves.toBe(true)
    expect(fileHolders).toHaveBeenCalledWith(dbFile(ROOT))
    expect(fileHolders).toHaveBeenCalledWith(dbFile(CHILD))
    expect(mocks.logger.info).toHaveBeenCalledWith(
      'AntigravityDelete',
      expect.stringContaining('no lsof and no /proc')
    )
  })
})

describe('deleteAntigravitySession: reconciliation against the files (m1–m3)', () => {
  it('m1: not found with the database absent finishes an earlier delete’s cleanup (root brain only)', async () => {
    fs.rmSync(dbFile(ROOT))
    await expect(deleteAntigravitySession(ROOT, deps)).resolves.toBe(true)
    expect(agy.calls.map((c) => c.mode)).toEqual(['dry-run'])
    expect(has(brain(ROOT))).toBe(false)
    expect(has(brain(CHILD))).toBe(true)
    expect(mocks.forget).toHaveBeenCalledWith(ROOT)
  })

  it('m1: not found while ClaudeUI sees the database: the folders disagree → false', async () => {
    agy.respond(() => ({ code: 1, stderr: notFoundStderr(ROOT) }))
    await expect(deleteAntigravitySession(ROOT, deps)).resolves.toBe(false)
    expect(mocks.logger.error).toHaveBeenCalled()
    expect(has(brain(ROOT))).toBe(true)
    expect(noPrivateHome()).toBe(true)
  })

  it('m3: agy finds it but ClaudeUI sees no database before the delete → false, nothing deleted', async () => {
    fs.rmSync(dbFile(ROOT))
    agy.respond((mode) => (mode === 'dry-run' ? { stdout: DRY_RUN_ROOT_WITH_CHILD } : undefined))
    await expect(deleteAntigravitySession(ROOT, deps)).resolves.toBe(false)
    expect(agy.calls.map((c) => c.mode)).toEqual(['dry-run'])
    expect(has(brain(ROOT))).toBe(true)
    expect(noPrivateHome()).toBe(true)
  })

  it('m3: an unreadable `conversations/` counts as present, never absent → false', async () => {
    agy.respond((mode) => (mode === 'dry-run' ? { stdout: DRY_RUN_ROOT_WITH_CHILD } : undefined))
    // POSIX mode 000 cannot simulate an ACL refusal on Windows (or as root).
    const lstat = fs.promises.lstat.bind(fs.promises)
    const stat = vi.spyOn(fs.promises, 'lstat').mockImplementation((p, opts) => {
      if (p === dbFile(ROOT))
        return Promise.reject(Object.assign(new Error('denied'), { code: 'EACCES' }))
      return lstat(p, opts)
    })
    try {
      await expect(deleteAntigravitySession(ROOT, deps)).resolves.toBe(false)
      expect(stat).toHaveBeenCalledWith(dbFile(ROOT))
      expect(agy.calls.map((c) => c.mode)).toEqual(['dry-run'])
      expect(has(brain(ROOT))).toBe(true)
    } finally {
      stat.mockRestore()
    }
  })

  it('m2: a non-zero exit with the database gone is accepted; unnamed subagents keep their brains', async () => {
    agy.respond((mode) => {
      if (mode !== 'yes') return undefined
      fs.rmSync(dbFile(ROOT))
      fs.rmSync(dbFile(CHILD))
      return { code: null, signal: 'SIGKILL', timedOut: true }
    })
    await expect(deleteAntigravitySession(ROOT, deps)).resolves.toBe(true)
    expect(has(brain(ROOT))).toBe(false)
    expect(has(brain(CHILD))).toBe(true)
  })

  it('m2: exit 0 with the database still there: the folders disagree → false, nothing removed', async () => {
    agy.respond((mode) => (mode === 'yes' ? { stdout: DELETED_ROOT_WITH_CHILD } : undefined))
    await expect(deleteAntigravitySession(ROOT, deps)).resolves.toBe(false)
    expect(mocks.logger.error).toHaveBeenCalled()
    expect(has(brain(ROOT)) && has(brain(CHILD))).toBe(true)
  })

  it('a subagent whose database agy kept keeps its brain; a dangling `.db` link counts as present', async () => {
    agy.respond((mode) => {
      if (mode !== 'yes') return undefined
      fs.rmSync(dbFile(ROOT))
      fs.rmSync(dbFile(CHILD))
      fs.symlinkSync(path.join(base, 'nowhere.db'), dbFile(CHILD)) // dangling
      return { stdout: DELETED_ROOT_WITH_CHILD }
    })
    await expect(deleteAntigravitySession(ROOT, deps)).resolves.toBe(true)
    expect(has(brain(ROOT))).toBe(false)
    expect(has(brain(CHILD))).toBe(true)
  })

  it('a `conversations/` that is not a real directory: agy deletes, no brain is removed', async () => {
    const real = path.join(base, 'real-conversations')
    fs.renameSync(dirs.conversationsDir, real)
    fs.symlinkSync(real, dirs.conversationsDir)
    await expect(deleteAntigravitySession(ROOT, deps)).resolves.toBe(true)
    expect(has(path.join(real, `${ROOT}.db`))).toBe(false)
    expect(has(brain(ROOT)) && has(brain(CHILD))).toBe(true)
  })

  it('M2: subagents named inexactly keep their brains (a count mismatch, or a set that changed)', async () => {
    agy.respond((mode) =>
      mode === 'dry-run' ? { stdout: rootTable(ROOT, [CHILD], { header: 2 }) } : undefined
    )
    await expect(deleteAntigravitySession(ROOT, deps)).resolves.toBe(true)
    expect(has(brain(ROOT))).toBe(false)
    expect(has(brain(CHILD))).toBe(true)

    seed(ROOT)
    seed(CHILD)
    agy.respond((mode) => {
      if (mode !== 'yes') return undefined
      fs.rmSync(dbFile(ROOT))
      fs.rmSync(dbFile(CHILD))
      return { stdout: rootTable(ROOT, [THIRD], { mode: 'yes' }) }
    })
    await expect(deleteAntigravitySession(ROOT, deps)).resolves.toBe(true)
    expect(has(brain(CHILD))).toBe(true)
  })

  it('a brain that cannot be removed safely is left and logged; the delete still answers true', async () => {
    write(path.join(brain(ROOT), 'scratch', 'wt', '.git'), 'gitdir: /repo/.git/worktrees/wt\n')
    await expect(deleteAntigravitySession(ROOT, deps)).resolves.toBe(true)
    expect(has(path.join(brain(ROOT), 'scratch', 'wt', '.git'))).toBe(true)
    expect(has(brain(CHILD))).toBe(false)
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      'AntigravityDelete',
      expect.stringContaining('git worktree')
    )
  })
})

describe('deleteAntigravitySession: one at a time (§4.4, m10), and the crash sweep (mi4)', () => {
  it('concurrent deletes (a project delete) run strictly one after another; a false does not stop the rest', async () => {
    seed(THIRD)
    let active = 0
    let most = 0
    agy.whileRunning(async () => {
      active++
      most = Math.max(most, active)
      await new Promise((resolve) => setTimeout(resolve, 15))
      active--
    })
    agy.respond((_mode, id) => (id === SEED ? { code: 2, stderr: 'Error: x\n' } : undefined))
    const results = await Promise.allSettled([
      deleteAntigravitySession(ROOT, deps),
      deleteAntigravitySession(SEED, deps),
      deleteAntigravitySession(THIRD, deps)
    ])
    expect(results.map((r) => (r.status === 'fulfilled' ? r.value : 'threw'))).toEqual([
      true,
      false,
      true
    ])
    expect(most).toBe(1)
    expect(agy.calls.map((c) => c.id)).toEqual([ROOT, ROOT, SEED, THIRD, THIRD])
  })

  it('m10: a clean that never closed after its kill holds the next delete back until it does', async () => {
    let closeIt!: () => void
    const done = new Promise<void>((resolve) => {
      closeIt = resolve
    })
    agy.respond((mode) => {
      if (mode !== 'yes') return undefined
      fs.rmSync(dbFile(ROOT))
      fs.rmSync(dbFile(CHILD))
      return { code: null, signal: 'SIGKILL', timedOut: true, closed: false, done }
    })
    await expect(deleteAntigravitySession(ROOT, deps)).resolves.toBe(true)
    agy.respond(undefined)
    await expect(deleteAntigravitySession(SEED, deps)).resolves.toBe(false)
    expect(agy.calls.filter((c) => c.id === SEED)).toEqual([])
    closeIt()
    await expect(deleteAntigravitySession(SEED, deps)).resolves.toBe(true)
  })

  it('mi4: a private HOME a crash left behind is swept before the next delete; the store survives', async () => {
    const leftover = path.join(homes, 'h-crashed')
    fs.mkdirSync(leftover, { recursive: true })
    fs.symlinkSync(dirs.geminiDir, path.join(leftover, '.gemini'))
    const hourAgo = new Date(Date.now() - 60 * 60_000)
    fs.utimesSync(leftover, hourAgo, hourAgo)
    await expect(deleteAntigravitySession(SEED, deps)).resolves.toBe(true)
    expect(has(leftover)).toBe(false)
    expect(has(dbFile(ROOT)) && has(brain(ROOT)) && has(brain(CHILD))).toBe(true)
  })
})

describe('deleteAntigravitySession: no listing available (re-check NM1)', () => {
  const openedRoot = (): void => {
    listed.clear()
    mocks.refresh.mockResolvedValue(null)
    mocks.meta.mockImplementation((id: string) =>
      id === ROOT ? { engineId: 'antigravity' } : undefined
    )
  }

  it.each([
    ['signed out', 'Antigravity needs you to sign in to list its conversations'],
    ['the list backing off after a failure', 'aux reader failed: boom'],
    ['a gate that cannot start', 'no Node runtime for the permission gate']
  ])(
    '%s: an opened conversation with its database answers false with the reason, never the refusal',
    async (_case, why) => {
      openedRoot()
      mocks.problem.mockReturnValue(why)
      await expect(deleteAntigravitySession(ROOT, deps)).resolves.toBe(false)
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        'AntigravityDelete',
        expect.stringContaining(`Antigravity's conversation list is unavailable: ${why}`)
      )
      expect(agy.runClean).not.toHaveBeenCalled()
      expect(has(dbFile(ROOT)) && has(brain(ROOT))).toBe(true)
    }
  )

  it('agy not installed: false with that reason', async () => {
    openedRoot()
    await expect(deleteAntigravitySession(ROOT, { ...deps, locate: () => null })).resolves.toBe(
      false
    )
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      'AntigravityDelete',
      expect.stringContaining('unavailable: agy is not installed')
    )
    expect(has(brain(ROOT))).toBe(true)
  })

  it('an id ClaudeUI never opened: false with the reason, not a refusal', async () => {
    listed.clear()
    mocks.refresh.mockResolvedValue(null)
    mocks.problem.mockReturnValue('aux reader failed: boom')
    await expect(deleteAntigravitySession(ROOT, deps)).resolves.toBe(false)
    expect(agy.runClean).not.toHaveBeenCalled()
  })

  it('a ghost never needed the listing: it still goes once agy confirms', async () => {
    openedRoot()
    mocks.problem.mockReturnValue('Antigravity needs you to sign in to list its conversations')
    fs.rmSync(dbFile(ROOT))
    await expect(deleteAntigravitySession(ROOT, deps)).resolves.toBe(true)
    expect(has(brain(ROOT))).toBe(false)
  })
})

describe('deleteAntigravitySession: a ghost needs agy’s own "not found" (re-check NM2)', () => {
  beforeEach(() => {
    fs.rmSync(dbFile(ROOT))
    listed.clear()
    mocks.meta.mockImplementation((id: string) =>
      id === ROOT ? { engineId: 'antigravity' } : undefined
    )
  })

  it('agy still has it (another layout, one store): the brain is kept, false', async () => {
    agy.respond((mode) => (mode === 'dry-run' ? { stdout: DRY_RUN_ROOT_WITH_CHILD } : undefined))
    await expect(deleteAntigravitySession(ROOT, deps)).resolves.toBe(false)
    expect(agy.calls.map((c) => c.mode)).toEqual(['dry-run'])
    expect(has(brain(ROOT))).toBe(true)
    expect(mocks.forget).not.toHaveBeenCalled()
    expect(noPrivateHome()).toBe(true)
  })

  it.each([
    ['an error', { code: 2, stderr: 'Error: boom\n' }],
    ['a timeout', { code: null, signal: 'SIGKILL' as const, timedOut: true }],
    ['another id’s not-found', { code: 1, stderr: notFoundStderr(SEED) }]
  ])('%s from agy keeps the brain', async (_label, answer) => {
    agy.respond(() => answer)
    await expect(deleteAntigravitySession(ROOT, deps)).resolves.toBe(false)
    expect(has(brain(ROOT))).toBe(true)
  })

  it('no agy to ask: the brain is kept, false', async () => {
    await expect(deleteAntigravitySession(ROOT, { ...deps, locate: () => null })).resolves.toBe(
      false
    )
    expect(agy.runClean).not.toHaveBeenCalled()
    expect(has(brain(ROOT))).toBe(true)
  })
})
