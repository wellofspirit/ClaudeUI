/**
 * @vitest-environment node
 *
 * The goal loop's hidden pi traffic as compact timeline rows (ADR-123): live
 * (`message_end` custom for the kickoff, `entry_appended` for a continuation draft) and
 * cold (stored `custom_message` entries), with unrelated hidden messages unchanged.
 */
import { describe, it, expect } from 'vitest'
import { createPiMapperState, mapPiEvent } from '../event-mapper'
import { convertPiSessionEntries } from '../history'
import { PiGoal } from '../pi-goal'
import type { PiEvent, PiSessionEntry } from '../pi-protocol'

const KICK = { kind: 'kickoff', objective: 'tests green', setAt: 99 }
const CHECK = { kind: 'check', check: 2, objective: 'tests green', reason: 'two tests fail' }

const noteOf = (m: unknown): unknown => (m as { content: unknown[] }).content[0]

const customEnd = (customType: string, details: unknown, display = false): PiEvent =>
  ({
    type: 'message_end',
    message: { role: 'custom', customType, content: 'hidden text', display, details }
  }) as unknown as PiEvent

const draft = (details: unknown, customType = 'claudeui-goal'): PiEvent =>
  ({
    type: 'entry_appended',
    entry: {
      type: 'custom_message',
      id: 'e7',
      customType,
      content: 'Goal not yet met: x',
      display: false,
      details
    }
  }) as unknown as PiEvent

describe('pi goal rows, live', () => {
  it('a kickoff message_end is a "Goal set" row keyed by setAt', () => {
    const out = mapPiEvent(customEnd('claudeui-goal', KICK), createPiMapperState())
    expect(out).toHaveLength(1)
    const o = out[0] as { kind: string; message: { id: string } }
    expect(o.kind).toBe('message')
    expect(o.message.id).toBe('goal-set-99')
    expect(noteOf(o.message)).toMatchObject({
      type: 'context_note',
      title: 'Goal set',
      fragments: [{ text: 'tests green' }]
    })
    expect(noteOf(o.message) as object).not.toHaveProperty('source')
  })

  it('a continuation arrives as entry_appended: one row, id = the entry id', () => {
    const out = mapPiEvent(draft(CHECK), createPiMapperState())
    const o = out[0] as { kind: string; message: { id: string } }
    expect(o.kind).toBe('message')
    expect(o.message.id).toBe('e7')
    expect(noteOf(o.message)).toMatchObject({
      title: 'Goal check 2 · not met',
      fragments: [{ text: 'two tests fail' }]
    })
  })

  it('a message_end echo of a continuation is ignored (no duplicate row)', () => {
    expect(mapPiEvent(customEnd('claudeui-goal', CHECK), createPiMapperState())).toEqual([
      { kind: 'ignore' }
    ])
  })

  it('a goal message without usable details, and other hidden messages, stay hidden', () => {
    const state = createPiMapperState()
    expect(mapPiEvent(customEnd('claudeui-goal', undefined), state)).toEqual([{ kind: 'ignore' }])
    expect(mapPiEvent(customEnd('other-ext', KICK), state)).toEqual([{ kind: 'ignore' }])
    expect(mapPiEvent(draft(CHECK, 'other-ext'), state)).toEqual([{ kind: 'ignore' }])
  })
})

describe('PiGoal message details', () => {
  it('the kickoff and a not-met continuation carry the details the rows are built from', () => {
    const goal = new PiGoal({ onChange: () => {}, now: () => 42 })
    const cmd = goal.command('tests green')
    expect(cmd.kickoffDetails).toEqual({ kind: 'kickoff', objective: 'tests green', setAt: 42 })
    goal.settle(1000)
    const v = goal.verdict({ text: '{"ok":false,"reason":"two tests fail"}' })
    expect(v.messageDetails).toEqual({
      kind: 'check',
      check: 1,
      objective: 'tests green',
      reason: 'two tests fail'
    })
  })
})

describe('pi goal rows, cold', () => {
  const entry = (id: string, customType: string, details: unknown, display = false) =>
    ({
      type: 'custom_message',
      id,
      parentId: null,
      timestamp: '2026-11-20T00:00:00Z',
      customType,
      content: 'hidden',
      display,
      details
    }) as unknown as PiSessionEntry

  it('turns the claudeui-goal entries into the same rows, and leaves other hidden ones out', () => {
    const rows = convertPiSessionEntries([
      entry('k1', 'claudeui-goal', KICK),
      entry('e7', 'claudeui-goal', CHECK),
      entry('x1', 'other-ext', KICK)
    ])
    expect(rows.map((r) => r.id)).toEqual(['goal-set-99', 'e7'])
    expect(noteOf(rows[0])).toMatchObject({ title: 'Goal set' })
    expect(noteOf(rows[1])).toMatchObject({ title: 'Goal check 2 · not met' })
  })
})
