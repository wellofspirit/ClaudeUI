/**
 * @vitest-environment node
 *
 * `deleteSession` / `deleteProject` with Antigravity sessions, end to end through the engine
 * dispatcher (`session-delete.ts` → `engine-history.ts` → `antigravity-session-delete.ts`): the
 * caller's bookkeeping on the delete's verdict (ADR-025) — the engine/model row is dropped on
 * `true`, kept on `false` and on a refusal, X-Agents end only with an accepted delete — and a
 * project's agy sessions are deleted strictly one after another. Only agy itself is faked (its
 * `conversations clean` acts on a real temp data folder, `agy-clean-fake.ts`), and the listing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const h = vi.hoisted(() => ({
  agy: null as null | {
    runClean: (...args: unknown[]) => Promise<unknown>
  },
  listed: new Set<string>()
}))

vi.mock('../../services/claude-settings', () => ({ saveCleanupPeriodDays: vi.fn() }))
vi.mock('../../services/ui-config', () => ({
  saveSessionConfig: vi.fn(),
  loadEngineConfig: vi.fn(() => ({}))
}))
vi.mock('../../services/sync-seed', () => ({ refreshCanonicalDirectories: vi.fn() }))
vi.mock('../../services/session-watcher', () => ({ unwatchSession: vi.fn() }))
vi.mock('../../automode/judge-route', () => ({
  describeJudgeModels: vi.fn(),
  resolveJudgeRoute: vi.fn()
}))
vi.mock('../../services/antigravity-session-list', () => ({
  findListedAgySession: vi.fn(async (id: string) =>
    h.listed.has(id) ? { sessionId: id } : undefined
  ),
  forgetAgySession: vi.fn(),
  refreshAgySessionList: vi.fn(async () => []),
  agySessionListProblem: vi.fn(() => null),
  listAgySessionsGlobal: vi.fn(async () => []),
  loadAntigravitySessionHistory: vi.fn()
}))
vi.mock('../../antigravity/agy-locate', () => ({
  agyBinaryAvailable: () => true,
  locateAgy: () => ({ launch: { command: '/fake/agy', args: [] }, version: null })
}))
vi.mock('../../antigravity/agy-conversations-cli', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  runAgyClean: (...args: unknown[]) => h.agy!.runClean(...args),
  findFileHolders: async () => ({ state: 'free' })
}))

import { deleteProject, deleteSession } from '../handlers-core'
import { syncCore } from '../../services/sync-host'
import { crossEngineDispatcher } from '../../services/cross-engine-dispatcher'
import { getSessionMeta, setSessionMeta } from '../../services/db'
import { resetAgyDeleteForTests } from '../../services/antigravity-session-delete'
import { resetAgyActivityForTests } from '../../antigravity/agy-activity'
import { AGY_GEMINI_DIR_ENV, agyDataDirs, type AgyDataDirs } from '../../antigravity/agy-data-dirs'
import { CHILD, ROOT, SEED } from '../../antigravity/__tests__/agy-clean-fixtures'
import { fakeCleanAgy, seedAgyConversation } from '../../antigravity/__tests__/agy-clean-fake'

const THIRD = 'c0ffee00-0000-4000-8000-000000000003'

let base: string
let dirs: AgyDataDirs
let agy: ReturnType<typeof fakeCleanAgy>
let savedEnv: string | undefined

const manager = (): any => ({
  cancel: vi.fn(),
  get: vi.fn(),
  has: vi.fn(() => false),
  forEach: vi.fn()
})
const has = (p: string): boolean => fs.existsSync(p)
const brain = (id: string): string => path.join(dirs.brainDir, id)

beforeEach(() => {
  vi.clearAllMocks()
  resetAgyActivityForTests()
  resetAgyDeleteForTests()
  syncCore.resetCanonicalForTests()
  base = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'agy-handlers-delete-')))
  savedEnv = process.env[AGY_GEMINI_DIR_ENV]
  process.env[AGY_GEMINI_DIR_ENV] = path.join(base, 'gemini')
  dirs = agyDataDirs()
  for (const id of [ROOT, CHILD, SEED, THIRD]) seedAgyConversation(dirs, id)
  agy = fakeCleanAgy(dirs)
  h.agy = agy as never
  h.listed = new Set([ROOT, SEED, THIRD])
  for (const id of [ROOT, SEED, THIRD]) setSessionMeta(id, { engineId: 'antigravity' })
})
afterEach(() => {
  if (savedEnv === undefined) delete process.env[AGY_GEMINI_DIR_ENV]
  else process.env[AGY_GEMINI_DIR_ENV] = savedEnv
  fs.rmSync(base, { recursive: true, force: true })
})

describe('deleteSession with an Antigravity session', () => {
  it('an accepted delete drops the engine row and ends the X-Agents; agy’s files and the brains are gone', async () => {
    const endParent = vi.spyOn(crossEngineDispatcher, 'endParent')
    await deleteSession(manager(), ROOT, '-repo', 'antigravity')
    expect(getSessionMeta(ROOT)).toBeUndefined()
    expect(endParent).toHaveBeenCalledWith(ROOT)
    expect(has(path.join(dirs.conversationsDir, `${ROOT}.db`))).toBe(false)
    expect(has(brain(ROOT)) || has(brain(CHILD))).toBe(false)
  })

  it('agy still has it (`false`): the row and the X-Agents stay, nothing of ClaudeUI’s is removed', async () => {
    const endParent = vi.spyOn(crossEngineDispatcher, 'endParent')
    agy.respond((mode) => (mode === 'yes' ? { code: 1, stderr: 'Error: disk\n' } : undefined))
    await deleteSession(manager(), ROOT, '-repo', 'antigravity')
    expect(getSessionMeta(ROOT)?.engineId).toBe('antigravity')
    expect(endParent).not.toHaveBeenCalledWith(ROOT)
    expect(has(brain(ROOT))).toBe(true)
  })

  it('a refusal (an opened conversation agy hides, its database present) throws and keeps the row', async () => {
    h.listed.delete(ROOT)
    await expect(deleteSession(manager(), ROOT, '-repo', 'antigravity')).rejects.toThrow(
      /not one ClaudeUI can delete/
    )
    expect(getSessionMeta(ROOT)?.engineId).toBe('antigravity')
    expect(agy.runClean).not.toHaveBeenCalled()
    expect(has(brain(ROOT)) && has(path.join(dirs.conversationsDir, `${ROOT}.db`))).toBe(true)
  })
})

describe('deleteProject with Antigravity sessions', () => {
  it('deletes them strictly one after another; a survivor keeps its row, the rest lose theirs', async () => {
    let active = 0
    let most = 0
    agy.whileRunning(async () => {
      active++
      most = Math.max(most, active)
      await new Promise((resolve) => setTimeout(resolve, 10))
      active--
    })
    agy.respond((mode, id) =>
      id === SEED && mode === 'yes' ? { code: 1, stderr: 'x\n' } : undefined
    )
    syncCore.setDirectories([
      {
        cwd: '/repo',
        projectKey: '-repo',
        folderName: 'repo',
        sessions: [ROOT, SEED, THIRD].map((sessionId) => ({
          sessionId,
          cwd: '/repo',
          projectKey: '-repo',
          engineId: 'antigravity'
        }))
      }
    ] as never)

    await deleteProject(manager(), '-repo')

    expect(most).toBe(1)
    expect(getSessionMeta(ROOT)).toBeUndefined()
    expect(getSessionMeta(THIRD)).toBeUndefined()
    expect(getSessionMeta(SEED)?.engineId).toBe('antigravity')
    expect(has(brain(SEED))).toBe(true)
    expect(has(brain(ROOT)) || has(brain(THIRD))).toBe(false)
  })
})
