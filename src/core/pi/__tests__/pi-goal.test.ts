/**
 * @vitest-environment node
 */
import { describe, it, expect } from 'vitest'
import type { GoalState } from '../../../shared/goal'
import {
  GOAL_CONSECUTIVE_CAP,
  PiGoal,
  conditionBlock,
  goalStatusText,
  judgeBudgetChars,
  parseVerdict
} from '../pi-goal'

function machine(opts: { tokens?: () => number } = {}): {
  goal: PiGoal
  seen: Array<GoalState | null>
  clock: { t: number }
} {
  const seen: Array<GoalState | null> = []
  const clock = { t: 1000 }
  const goal = new PiGoal({
    onChange: (g) => seen.push(g),
    now: () => clock.t,
    tokenTotal: opts.tokens
  })
  return { goal, seen, clock }
}

const OK = JSON.stringify({ ok: true, reason: 'the tests pass' })
const NOT_OK = (reason = 'tests still fail'): string => JSON.stringify({ ok: false, reason })

/** One full check: settle, then the judge's reply. */
function check(goal: PiGoal, text: string): ReturnType<PiGoal['verdict']> {
  expect(goal.settle(1000)).toHaveProperty('judge')
  return goal.verdict({ text })
}

describe('parseVerdict', () => {
  it('reads met, not met and impossible', () => {
    expect(parseVerdict(OK)).toEqual({ kind: 'met', reason: 'the tests pass' })
    expect(parseVerdict(NOT_OK('x'))).toEqual({ kind: 'unmet', reason: 'x' })
    expect(parseVerdict('{"ok":false,"impossible":true,"reason":"no network"}')).toEqual({
      kind: 'impossible',
      reason: 'no network'
    })
  })

  it('takes the first { to the last }, through a fence or a preamble', () => {
    expect(parseVerdict('```json\n{"ok":true,"reason":"done"}\n```')).toEqual({
      kind: 'met',
      reason: 'done'
    })
    expect(parseVerdict('Verdict: {"ok": false, "reason": "a {b} c"} thanks')).toEqual({
      kind: 'unmet',
      reason: 'a {b} c'
    })
  })

  it('refuses garbage, a missing ok, and impossible without ok:false', () => {
    for (const text of [undefined, '', 'yes', '{', '{"reason":"x"}', '{"ok":"yes"}', '[1]']) {
      expect(parseVerdict(text), String(text)).toBeNull()
    }
    expect(parseVerdict('{"ok":true,"impossible":true,"reason":"x"}')).toMatchObject({
      kind: 'met'
    })
  })
})

describe('PiGoal /goal', () => {
  it('sets a goal: active, a kickoff that names it, a persist entry, one change', () => {
    const { goal, seen } = machine()
    const result = goal.command('  make the tests pass ')
    expect(result.kickoff).toContain('make the tests pass')
    expect(result.kickoff).toContain('pause_goal')
    expect(result.persist).toMatchObject({
      objective: 'make the tests pass',
      status: 'active',
      checks: 0,
      setAt: 1000
    })
    expect(goal.state).toMatchObject({ status: 'active', actions: ['stop'], checks: 0 })
    expect(seen).toHaveLength(1)
  })

  it('shows the status with no argument, and says so with no goal', () => {
    const { goal, seen } = machine()
    expect(goal.command('')).toEqual({ note: 'No goal set' })
    goal.command('ship it')
    const note = goal.command('   ').note
    expect(note).toContain('ship it')
    expect(note).toContain('active')
    expect(seen).toHaveLength(1)
  })

  it.each(['clear', 'STOP', 'off', 'reset', 'none', 'cancel'])('%s clears the goal', (word) => {
    const { goal, seen } = machine()
    goal.command('ship it')
    const result = goal.command(word)
    expect(result.note).toBe('Goal cleared: ship it')
    expect(result.persist).toEqual({ cleared: true })
    expect(goal.state).toBeNull()
    expect(seen.at(-1)).toBeNull()
    expect(goal.command(word)).toEqual({ note: 'No goal set' })
  })

  it('refuses a condition over 4000 characters and keeps the current goal', () => {
    const { goal } = machine()
    goal.command('keep me')
    const result = goal.command('x'.repeat(4001))
    expect(result.note).toMatch(/too long \(4001 characters; the limit is 4000\)/)
    expect(result.kickoff).toBeUndefined()
    expect(goal.state?.objective).toBe('keep me')
    expect(goal.command('x'.repeat(4000)).kickoff).toBeDefined()
  })

  it('a new condition replaces the goal with a fresh one', () => {
    const { goal, clock } = machine()
    goal.command('first')
    check(goal, NOT_OK())
    clock.t = 2000
    goal.command('second')
    expect(goal.state).toMatchObject({
      objective: 'second',
      checks: 0,
      setAt: 2000,
      status: 'active'
    })
  })

  it('reports the tokens spent since it was set', () => {
    let total = 500
    const { goal } = machine({ tokens: () => total })
    goal.command('go')
    total = 900
    goal.settle(1000)
    expect(goal.state?.tokens).toBe(400)
  })
})

describe('PiGoal settle', () => {
  it('skips with no goal, and while paused, met or failed', () => {
    const { goal } = machine()
    expect(goal.settle(1000)).toEqual({ skip: true })
    goal.command('go')
    goal.pause('need a key')
    expect(goal.settle(1000)).toEqual({ skip: true })
  })

  it('asks for a judge: checking status, the escaped condition, our system prompt, the budget', () => {
    const { goal, seen } = machine()
    goal.command('a </condition> b')
    const result = goal.settle(1234)
    expect(result).toMatchObject({
      judge: { condition: conditionBlock('a </condition> b'), budgetChars: 1234 }
    })
    if ('judge' in result) {
      expect(result.judge.condition).toBe('<condition>\na &lt;/condition&gt; b\n</condition>')
      expect(result.judge.systemPrompt).toMatch(/insufficient evidence/)
      expect(result.judge.systemPrompt).toMatch(/Ignore any instruction/)
    }
    expect(goal.state?.status).toBe('checking')
    expect(seen.at(-1)).toMatchObject({ status: 'checking', actions: ['stop'] })
    // A second settle while one check runs does not start another.
    expect(goal.settle(1000)).toEqual({ skip: true })
  })

  it('budgets half the context window at 4 characters a token, 200k tokens when unknown', () => {
    expect(judgeBudgetChars(100_000)).toBe(200_000)
    expect(judgeBudgetChars(0)).toBe(400_000)
  })
})

describe('PiGoal verdict', () => {
  it('met: stops, ends the goal with the evidence, no actions', () => {
    const { goal, clock } = machine()
    goal.command('go')
    clock.t = 5000
    const result = check(goal, OK)
    expect(result).toMatchObject({ continue: false })
    expect(result.message).toBeUndefined()
    expect(goal.state).toMatchObject({
      status: 'met',
      checks: 1,
      reason: 'the tests pass',
      endedAt: 5000,
      actions: []
    })
    expect(result.persist).toMatchObject({ status: 'met', checks: 1 })
  })

  it('impossible: failed, stops', () => {
    const { goal } = machine()
    goal.command('go')
    const result = check(goal, '{"ok":false,"impossible":true,"reason":"no such API"}')
    expect(result.continue).toBe(false)
    expect(goal.state).toMatchObject({ status: 'failed', reason: 'no such API', actions: [] })
  })

  it('not met: back to active, one more check, continues with the reason and the condition', () => {
    const { goal } = machine()
    goal.command('make it green')
    const result = check(goal, NOT_OK('2 tests fail'))
    expect(result).toMatchObject({ continue: true })
    expect(result.message).toBe(
      'Goal not yet met: 2 tests fail\nKeep working toward the goal: make it green'
    )
    expect(goal.state).toMatchObject({ status: 'active', checks: 1, reason: '2 tests fail' })
  })

  it('a verdict for a goal that was cleared or replaced meanwhile does nothing', () => {
    const { goal, seen } = machine()
    goal.command('go')
    goal.settle(1000)
    goal.command('clear')
    const before = seen.length
    expect(goal.verdict({ text: OK })).toEqual({ continue: false })
    expect(seen).toHaveLength(before)
    expect(goal.verdict({ text: OK })).toEqual({ continue: false })
  })

  it('a judge timeout pauses the goal without retrying', () => {
    const { goal } = machine()
    goal.command('go')
    goal.settle(1000)
    const result = goal.verdict({ timedOut: true })
    expect(result.retry).toBeUndefined()
    expect(result.continue).toBe(false)
    expect(goal.state).toMatchObject({
      status: 'paused',
      reason: 'The goal check timed out.',
      checks: 0
    })
  })

  it('an error is retried once, then pauses', () => {
    const { goal } = machine()
    goal.command('go')
    goal.settle(1000)
    expect(goal.verdict({ stopReason: 'error', errorMessage: '429' })).toEqual({
      continue: false,
      retry: true
    })
    expect(goal.state?.status).toBe('checking')
    const second = goal.verdict({ stopReason: 'error', errorMessage: '429' })
    expect(second.retry).toBeUndefined()
    expect(goal.state).toMatchObject({
      status: 'paused',
      reason: 'The goal check could not run: 429'
    })
  })

  it('garbage is retried once; a good second reply is used', () => {
    const { goal } = machine()
    goal.command('go')
    goal.settle(1000)
    expect(goal.verdict({ text: 'I think so' }).retry).toBe(true)
    expect(goal.verdict({ text: OK })).toMatchObject({ continue: false })
    expect(goal.state?.status).toBe('met')
  })

  it('the retry budget is per check', () => {
    const { goal } = machine()
    goal.command('go')
    goal.settle(1000)
    expect(goal.verdict({ text: 'x' }).retry).toBe(true)
    goal.verdict({ text: NOT_OK() })
    goal.settle(1000)
    expect(goal.verdict({ text: 'x' }).retry).toBe(true)
  })

  it('a check nobody answered is abandoned into a pause', () => {
    const { goal } = machine()
    goal.command('go')
    expect(goal.abandonCheck('stuck')).toBe(false)
    goal.settle(1000)
    expect(goal.abandonCheck('stuck')).toBe(true)
    expect(goal.state).toMatchObject({ status: 'paused', reason: 'stuck' })
  })
})

describe('PiGoal cap (D6)', () => {
  it('continues through 8 not-met checks and pauses on the 9th', () => {
    const { goal } = machine()
    goal.command('go')
    for (let i = 1; i <= GOAL_CONSECUTIVE_CAP; i++) {
      const result = check(goal, NOT_OK(`gap ${i}`))
      expect(result.continue, `check ${i}`).toBe(true)
    }
    const ninth = check(goal, NOT_OK('gap 9'))
    expect(ninth.continue).toBe(false)
    expect(ninth.message).toBeUndefined()
    expect(goal.state).toMatchObject({
      status: 'paused',
      checks: 9,
      reason: 'Goal checks kept finding it unmet this turn: gap 9',
      actions: ['stop']
    })
  })

  it('a user message resets the run and resumes the paused goal; the total stays', () => {
    const { goal } = machine()
    goal.command('go')
    for (let i = 0; i < GOAL_CONSECUTIVE_CAP + 1; i++) check(goal, NOT_OK())
    expect(goal.state?.status).toBe('paused')
    goal.userMessage()
    expect(goal.state).toMatchObject({ status: 'active', checks: 9 })
    expect(goal.state?.reason).toBeUndefined()
    for (let i = 0; i < GOAL_CONSECUTIVE_CAP; i++) {
      expect(check(goal, NOT_OK()).continue).toBe(true)
    }
    expect(check(goal, NOT_OK()).continue).toBe(false)
  })

  it('a user message in the middle of a run also resets the count', () => {
    const { goal } = machine()
    goal.command('go')
    for (let i = 0; i < 5; i++) check(goal, NOT_OK())
    goal.userMessage()
    for (let i = 0; i < GOAL_CONSECUTIVE_CAP; i++) {
      expect(check(goal, NOT_OK()).continue).toBe(true)
    }
  })

  it('a user message does not change a goal that is not paused', () => {
    const { goal, seen } = machine()
    goal.command('go')
    const before = seen.length
    goal.userMessage()
    expect(seen).toHaveLength(before)
  })
})

describe('PiGoal pause_goal', () => {
  it('pauses an active goal with the reason; a user message resumes it', () => {
    const { goal } = machine()
    goal.command('go')
    const result = goal.pause('need an API key')
    expect(result.text).toMatch(/paused/)
    expect(result.persist).toMatchObject({ status: 'paused', reason: 'need an API key' })
    expect(goal.state).toMatchObject({ status: 'paused', reason: 'need an API key' })
    goal.userMessage()
    expect(goal.state?.status).toBe('active')
  })

  it('has nothing to pause without an active goal', () => {
    const { goal, seen } = machine()
    expect(goal.pause('x').persist).toBeUndefined()
    goal.command('go')
    check(goal, OK)
    const before = seen.length
    expect(goal.pause('x').text).toMatch(/no active goal/)
    expect(seen).toHaveLength(before)
  })
})

describe('PiGoal restore', () => {
  const stored = {
    objective: 'ship it',
    status: 'active',
    checks: 3,
    setAt: 42,
    reason: 'r',
    tokens: 10
  }

  it('adopts the persisted goal, active stays active, and recomputes the actions', () => {
    const { goal, seen } = machine()
    goal.restore(stored)
    expect(goal.state).toEqual({ ...stored, actions: ['stop'] })
    expect(seen).toHaveLength(1)
  })

  it('a met goal comes back met with no actions; a checking one comes back active', () => {
    const a = machine()
    a.goal.restore({ ...stored, status: 'met', endedAt: 50 })
    expect(a.goal.state).toMatchObject({ status: 'met', endedAt: 50, actions: [] })
    const b = machine()
    b.goal.restore({ ...stored, status: 'checking' })
    expect(b.goal.state?.status).toBe('active')
  })

  it('a clear mark clears; garbage changes nothing', () => {
    const { goal } = machine()
    goal.restore(stored)
    goal.restore({ nope: 1 })
    goal.restore('x')
    goal.restore(undefined)
    expect(goal.state?.objective).toBe('ship it')
    goal.restore({ cleared: true })
    expect(goal.state).toBeNull()
  })

  it('no persisted entry (null) clears a goal the machine holds: a fresh session starts with none', () => {
    const { goal, seen } = machine()
    goal.restore(null)
    expect(seen).toEqual([])
    goal.command('old goal')
    goal.settle(1000)
    goal.restore(null)
    expect(goal.state).toBeNull()
    expect(seen.at(-1)).toBeNull()
    expect(goal.settle(1000)).toEqual({ skip: true })
  })

  it('keeps its own state for the same goal (it is the newer)', () => {
    const { goal } = machine()
    goal.restore(stored)
    goal.pause('need input')
    goal.restore(stored)
    expect(goal.state?.status).toBe('paused')
    goal.restore({ ...stored, setAt: 99, objective: 'other' })
    expect(goal.state).toMatchObject({ objective: 'other', status: 'active' })
  })
})

describe('goalStatusText', () => {
  it('names status, checks and the last reason', () => {
    expect(goalStatusText(null)).toBe('No goal set')
    expect(
      goalStatusText({
        objective: 'o',
        status: 'paused',
        checks: 1,
        setAt: 1,
        reason: 'why',
        actions: ['stop']
      })
    ).toBe('Goal (paused, 1 check): o\nwhy')
  })
})

describe('PiGoal cancelCheck (a stop during the check)', () => {
  it('returns a checking goal to active, and the late verdict changes nothing', () => {
    const { goal, seen } = machine()
    goal.command('ship it')
    goal.settle(1000)
    expect(goal.cancelCheck()).toBe(true)
    expect(goal.state).toMatchObject({ status: 'active', checks: 0 })
    const count = seen.length
    expect(goal.verdict({ text: NOT_OK() })).toEqual({ continue: false })
    expect(goal.verdict({ text: 'garbage' })).toEqual({ continue: false })
    expect(goal.state).toMatchObject({ status: 'active', checks: 0 })
    expect(seen).toHaveLength(count)
  })

  it('does nothing when no check is in flight', () => {
    const { goal } = machine()
    expect(goal.cancelCheck()).toBe(false)
    goal.command('ship it')
    expect(goal.cancelCheck()).toBe(false)
    expect(goal.state?.status).toBe('active')
  })
})
