import { describe, expect, it } from 'vitest'
import { MAX_GOAL_OBJECTIVE, goalEnded, parseGoalState } from '../goal'

const base = { objective: 'ship', status: 'active', checks: 1, setAt: 5, actions: ['stop'] }

describe('parseGoalState', () => {
  it('accepts a well-formed goal and drops unknown keys and actions', () => {
    const parsed = parseGoalState({ ...base, extra: 1, actions: ['stop', 'stop', 'nuke', 'pause'] })
    expect(parsed).toEqual({ ...base, actions: ['stop', 'pause'] })
  })

  it('keeps the optional fields only when well-formed', () => {
    const parsed = parseGoalState({
      ...base,
      maxChecks: 50,
      reason: 'why',
      endedAt: 9,
      tokens: 12
    })
    expect(parsed).toMatchObject({ maxChecks: 50, reason: 'why', endedAt: 9, tokens: 12 })
    const bad = parseGoalState({ ...base, maxChecks: 0, reason: '', endedAt: 'x', tokens: -1 })
    expect(bad).toEqual(base)
  })

  it('rejects malformed input', () => {
    for (const raw of [
      null,
      'x',
      { ...base, objective: '' },
      { ...base, status: 'done' },
      { ...base, checks: -1 },
      { ...base, setAt: NaN },
      { ...base, actions: 'stop' }
    ])
      expect(parseGoalState(raw)).toBeNull()
  })

  it('truncates an over-long objective', () => {
    const parsed = parseGoalState({ ...base, objective: 'a'.repeat(MAX_GOAL_OBJECTIVE + 5) })
    expect(parsed?.objective.length).toBe(MAX_GOAL_OBJECTIVE)
  })
})

describe('goalEnded', () => {
  it('is true for met and failed only', () => {
    const at = (status: string): boolean => goalEnded({ ...base, status } as never)
    expect([at('met'), at('failed'), at('active'), at('paused'), at('checking')]).toEqual([
      true,
      true,
      false,
      false,
      false
    ])
  })
})
