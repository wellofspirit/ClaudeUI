/**
 * @vitest-environment node
 *
 * Antigravity's history seam: the list and the read go to Antigravity's own
 * (`antigravity-session-list.ts`), a fork anchor is refused, and a delete goes to
 * Antigravity's own delete (`antigravity-session-delete.ts`, its verdict passed
 * through: ADR-025). None of it may fall through to another engine's store.
 */
import { describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  claudeRead: vi.fn(),
  claudeDelete: vi.fn(),
  claudeFork: vi.fn(),
  agyDelete: vi.fn(),
  agyList: vi.fn(async () => [] as unknown[]),
  agyRead: vi.fn()
}))
vi.mock('../session-history', () => ({
  loadSessionHistory: mocks.claudeRead,
  listDirectories: vi.fn(async () => []),
  resolveForkAnchor: mocks.claudeFork
}))
vi.mock('../delete-session-files', () => ({ deleteSessionFiles: mocks.claudeDelete }))
vi.mock('../antigravity-session-delete', () => ({ deleteAntigravitySession: mocks.agyDelete }))
vi.mock('../antigravity-session-list', () => ({
  listAgySessionsGlobal: mocks.agyList,
  loadAntigravitySessionHistory: mocks.agyRead
}))

import { historyFor } from '../engine-history'
import { deleteSessionByEngine } from '../session-delete'

describe('historyFor("antigravity")', () => {
  const history = historyFor('antigravity')

  it('lists agy’s own conversations', async () => {
    const row = { sessionId: 'x', engineId: 'antigravity' }
    mocks.agyList.mockResolvedValueOnce([row])
    await expect(history.list()).resolves.toEqual([row])
  })

  it('reads agy’s replay in the engine-neutral shape, and passes a refusal on', async () => {
    const id = '3e462673-0000-4000-8000-000000000000'
    const message = { id: 'm', role: 'user', content: [], timestamp: 1 }
    mocks.agyRead.mockResolvedValueOnce({ messages: [message], statusLine: null, lastModel: null })
    await expect(history.read(id, 'key')).resolves.toMatchObject({
      messages: [message],
      statusLine: null,
      customTitle: null,
      taskNotifications: [],
      warnings: []
    })
    expect(mocks.agyRead).toHaveBeenLastCalledWith(id)
    mocks.agyRead.mockRejectedValueOnce(new Error('sign in'))
    await expect(history.read(id, 'key')).rejects.toThrow('sign in')
  })

  it('refuses a fork anchor', async () => {
    await expect(history.forkAnchor('s1', '/repo', 'm1', 0)).rejects.toThrow(
      'Antigravity fork is not implemented'
    )
  })

  it('deletes through Antigravity’s own delete and passes its verdict on', async () => {
    const id = '3e462673-0000-4000-8000-000000000000'
    mocks.agyDelete.mockResolvedValueOnce(false)
    await expect(history.delete(id, 'key')).resolves.toBe(false)
    expect(mocks.agyDelete).toHaveBeenLastCalledWith(id)
    mocks.agyDelete.mockResolvedValueOnce(false)
    await expect(deleteSessionByEngine(id, 'key', 'antigravity')).resolves.toBe(false)
    mocks.agyDelete.mockResolvedValueOnce(true)
    await expect(deleteSessionByEngine(id, 'key', 'antigravity')).resolves.toBe(true)
    mocks.agyDelete.mockRejectedValueOnce(new Error('refused'))
    await expect(deleteSessionByEngine(id, 'key', 'antigravity')).rejects.toThrow('refused')
  })

  it('never reaches Claude’s transcript store', async () => {
    await history.list()
    await history.read('s1', 'key').catch(() => undefined)
    await history.delete('s1', 'key')
    await history.forkAnchor('s1', '/repo', 'm1', 0).catch(() => undefined)
    expect(mocks.claudeRead).not.toHaveBeenCalled()
    expect(mocks.claudeDelete).not.toHaveBeenCalled()
    expect(mocks.claudeFork).not.toHaveBeenCalled()
  })
})
