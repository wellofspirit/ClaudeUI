import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ChildRulesetKeeper, type ChildRulesetHost } from '../child-rulesets'
import type { V2Rule } from '../permission-v2'
import type { Agent_Info } from '../protocol-v2/openapi'

vi.mock('../../services/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}))

const ROOT = 'ses_root'
const A = 'ses_a'
const A1 = 'ses_a1'
const REPO = '/work/repo'
const WORKTREE = '/work/repo/.claude/worktrees/w'

const ROOT_RULES: V2Rule[] = [{ action: 'read', resource: '*', effect: 'allow' }]
const isDenyAll = (rules: readonly V2Rule[]) =>
  rules.length === 1 &&
  rules[0].action === '*' &&
  rules[0].resource === '*' &&
  rules[0].effect === 'deny'

describe('ChildRulesetKeeper follows a child through a root move (opencode 2.4.2+)', () => {
  let rootLocation: string
  let located: Record<string, string>
  let patches: Array<{ id: string; deny: boolean }>
  let keeper: ChildRulesetKeeper

  const settle = async () => {
    for (let i = 0; i < 10; i++) await new Promise((done) => setTimeout(done, 0))
  }
  const lastPatch = (id: string) => patches.filter((p) => p.id === id).at(-1)

  beforeEach(() => {
    rootLocation = REPO
    located = { [A]: REPO, [A1]: REPO }
    patches = []
    const host: ChildRulesetHost = {
      client: () =>
        ({
          setSessionPermissions: async (id: string, rules: V2Rule[]) => {
            patches.push({ id, deny: isDenyAll(rules) })
          },
          interrupt: async () => {},
          getSession: async (id: string) => ({ id, location: { directory: located[id] } }),
          listSessions: async () => []
        }) as never,
      rootSessionId: () => ROOT,
      rootRules: () => ROOT_RULES,
      rootLocation: () => rootLocation,
      loadAgents: async () => [] as Agent_Info[],
      agentInfo: () => undefined,
      logSource: 'test'
    }
    keeper = new ChildRulesetKeeper(host)
    keeper.onSessionCreated({ sessionID: A, parentID: ROOT, location: { directory: REPO } })
    keeper.onSessionCreated({ sessionID: A1, parentID: A, location: { directory: REPO } })
  })

  it('a child created on the root’s location gets normal rules', async () => {
    await settle()
    expect(lastPatch(A)).toEqual({ id: A, deny: false })
  })

  it('before PATCH the host backstop checks carved denies through the grandchild’s ancestry', () => {
    const keeper = new ChildRulesetKeeper({
      client: () => null,
      rootSessionId: () => ROOT,
      rootRules: () => ROOT_RULES,
      loadAgents: async () => [],
      agentInfo: (id = 'general') => ({
        id,
        name: id,
        mode: 'subagent',
        request: { settings: {}, headers: {}, body: {} },
        hidden: false,
        permissions:
          id === 'limited'
            ? [
                ...ROOT_RULES,
                { action: 'read', resource: 'private/*', effect: 'deny' },
                { action: 'read', resource: 'private/example', effect: 'allow' }
              ]
            : ROOT_RULES
      }),
      logSource: 'test'
    })
    keeper.onSessionCreated({ sessionID: A, parentID: ROOT, agent: 'limited' })
    keeper.onSessionCreated({ sessionID: A1, parentID: A, agent: 'general' })
    const read = (path: string) => keeper.refusal({ toolName: 'read', patterns: [path] }, A1)
    expect(read('private/notes')).toContain('limited')
    expect(read('private/example')).toBeUndefined()
    keeper.onAgentSelected({ sessionID: A, agent: 'general' })
    expect(read('private/notes')).toBeUndefined()
  })

  it('root moved first: deny-all until the child’s own session.moved, then normal rules', async () => {
    await settle()
    rootLocation = WORKTREE
    keeper.repatchChildren()
    await settle()
    expect(lastPatch(A)?.deny).toBe(true)
    keeper.onMoved({ sessionID: A, location: { directory: WORKTREE } })
    await settle()
    expect(lastPatch(A)?.deny).toBe(false)
  })

  it('child moved first: deny-all while the root is still elsewhere, normal once the root re-roots', async () => {
    await settle()
    keeper.onMoved({ sessionID: A, location: { directory: WORKTREE } })
    await settle()
    expect(lastPatch(A)?.deny).toBe(true)
    rootLocation = WORKTREE
    keeper.repatchChildren()
    await settle()
    expect(lastPatch(A)?.deny).toBe(false)
  })

  it('a grandchild follows its own move; it is re-derived even when its parent’s own patch is unchanged', async () => {
    await settle()
    rootLocation = WORKTREE
    keeper.repatchChildren()
    keeper.onMoved({ sessionID: A, location: { directory: WORKTREE } })
    await settle()
    // The grandchild has not moved: deny-all, whatever its parent's rules are.
    expect(lastPatch(A1)?.deny).toBe(true)
    keeper.onMoved({ sessionID: A1, location: { directory: WORKTREE } })
    await settle()
    expect(lastPatch(A1)?.deny).toBe(false)
  })

  it('a child opencode did not move (no session.moved) stays deny-all on the new root location', async () => {
    await settle()
    rootLocation = WORKTREE
    keeper.repatchChildren()
    await settle()
    expect(lastPatch(A)?.deny).toBe(true)
  })

  it('an unknown session’s move (the root’s own included) changes nothing', async () => {
    await settle()
    const before = patches.length
    keeper.onMoved({ sessionID: ROOT, location: { directory: WORKTREE } })
    keeper.onMoved({ sessionID: 'ses_other', location: { directory: WORKTREE } })
    await settle()
    expect(patches.length).toBe(before)
  })

  /** A keeper whose `getSession` is `read`, the root at the worktree. */
  const keeperReading = (read: (id: string) => Promise<unknown>, interrupt = vi.fn()) =>
    new ChildRulesetKeeper({
      client: () =>
        ({
          setSessionPermissions: async (id: string, rules: V2Rule[]) => {
            patches.push({ id, deny: isDenyAll(rules) })
          },
          interrupt,
          getSession: read,
          listSessions: async () => []
        }) as never,
      rootSessionId: () => ROOT,
      rootRules: () => ROOT_RULES,
      rootLocation: () => WORKTREE,
      loadAgents: async () => [] as Agent_Info[],
      agentInfo: () => undefined,
      logSource: 'test'
    })

  it('a location read in flight does not overwrite a move that landed meanwhile', async () => {
    await settle()
    patches = []
    let answer: (info: unknown) => void = () => {}
    const asked = vi.fn()
    keeper = keeperReading((id) => {
      asked(id)
      return new Promise((done) => (answer = done))
    })
    // Created without a location: it is read on the first patch.
    keeper.onSessionCreated({ sessionID: A, parentID: ROOT })
    await vi.waitFor(() => expect(asked).toHaveBeenCalledWith(A))
    // The move lands while the read is pending; the read then answers with the OLD location.
    keeper.onMoved({ sessionID: A, location: { directory: WORKTREE } })
    answer({ id: A, location: { directory: REPO } })
    await settle()
    expect(lastPatch(A)?.deny).toBe(false)
  })

  it('a child deleted upstream (its read answers 404) is forgotten: no deny-all PATCH, no interrupt', async () => {
    await settle()
    patches = []
    const interrupt = vi.fn()
    keeper = keeperReading(async () => {
      throw Object.assign(new Error('not found'), { status: 404 })
    }, interrupt)
    keeper.onSessionCreated({ sessionID: A, parentID: ROOT })
    await settle()
    expect(keeper.has(A)).toBe(false)
    keeper.relearnLocations()
    await settle()
    expect(patches).toEqual([])
    expect(interrupt).not.toHaveBeenCalled()
  })

  it('a read that fails otherwise counts as off (fail closed) and the child is kept', async () => {
    await settle()
    patches = []
    keeper = keeperReading(async () => {
      throw new Error('boom')
    })
    keeper.onSessionCreated({ sessionID: A, parentID: ROOT })
    await settle()
    expect(keeper.has(A)).toBe(true)
    expect(lastPatch(A)?.deny).toBe(true)
  })

  it('relearnLocations re-reads every child (a reconnect that missed moves) and re-derives', async () => {
    await settle()
    rootLocation = WORKTREE
    located = { [A]: WORKTREE, [A1]: WORKTREE }
    keeper.repatchChildren()
    await settle()
    // Both read off the stale record first…
    keeper.relearnLocations()
    await settle()
    // …then the server's own answer decides.
    expect(lastPatch(A)?.deny).toBe(false)
    expect(lastPatch(A1)?.deny).toBe(false)
  })
})
