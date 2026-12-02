/**
 * @vitest-environment node
 *
 * Claude's `/goal` state machine and the transcript reader (docs/protocol-cc/16-goal.md).
 * Frame shapes are the recorded cli.js 2.1.330 ones.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {
  applyGoalCommand,
  applyGoalInformational,
  applyGoalStatusRow,
  applyStopHookFeedback,
  applyUserSend,
  goalFeedbackReason,
  goalCommandText,
  goalFromStatusRow,
  parseLastGoalStatus,
  readLastGoalStatus,
  RESUME_GOAL_TAIL
} from '../claude-goal'
import type { GoalState } from '../../../shared/goal'

const frame = (text: string, command = 'goal'): Record<string, unknown> => ({
  type: 'assistant',
  message: { content: [{ type: 'text', text }] },
  local_command_source: `<local-command-stdout>${text}</local-command-stdout>`,
  local_command_run: { command, args: 'x' }
})
const active = (extra: Partial<GoalState> = {}): GoalState => ({
  objective: 'tests pass',
  status: 'active',
  checks: 0,
  setAt: 1_000_000,
  actions: ['stop'],
  ...extra
})
const att = (a: Record<string, unknown>, ts = '2026-11-29T10:00:00.000Z'): string =>
  JSON.stringify({ type: 'attachment', timestamp: ts, attachment: { type: 'goal_status', ...a } })
const row = (text: string) => parseLastGoalStatus(text)!

describe('goal command replies', () => {
  it('reads the text for goal and /goal only', () => {
    expect(goalCommandText(frame('Goal set: x'))).toBe('Goal set: x')
    expect(goalCommandText(frame('Goal set: x', '/goal'))).toBe('Goal set: x')
    expect(goalCommandText(frame('hi', 'compact'))).toBeNull()
    expect(goalCommandText({ type: 'assistant', message: { content: [] } })).toBeNull()
  })

  it('Goal set starts an active goal; clear and No goal set remove it; status text changes nothing', () => {
    expect(applyGoalCommand(null, 'Goal set: all green', 5)).toEqual({
      objective: 'all green',
      status: 'active',
      checks: 0,
      setAt: 5,
      actions: ['stop']
    })
    expect(applyGoalCommand(active(), 'Goal cleared: tests pass', 5)).toBeNull()
    expect(applyGoalCommand(active(), 'No goal set', 5)).toBeNull()
    expect(applyGoalCommand(null, 'No goal set', 5)).toBeUndefined()
    expect(applyGoalCommand(active(), 'Goal active: tests pass (2 checks)', 5)).toBeUndefined()
    expect(
      applyGoalCommand(active(), 'Goal condition is limited to 4000 characters', 5)
    ).toBeUndefined()
  })
})

describe('verdicts, pauses, sends', () => {
  it('each Stop hook feedback while active counts a check and keeps the reason', () => {
    // Takes the reason goalFeedbackReason already pulled out of the frame.
    const one = applyStopHookFeedback(active(), 'still failing') as GoalState
    expect(one).toMatchObject({ checks: 1, reason: 'still failing' })
    expect(applyStopHookFeedback(one, 'now 2 fail')).toMatchObject({ checks: 2 })
    expect(applyStopHookFeedback(active({ status: 'paused' }), 'x')).toBeUndefined()
    expect(applyStopHookFeedback(null, 'x')).toBeUndefined()
  })

  it('pause notices pause with the notice as reason; retry notices change nothing; error clears', () => {
    expect(applyGoalInformational(active(), 'Goal paused after 3 automatic retries')).toMatchObject(
      {
        status: 'paused',
        reason: 'Goal paused after 3 automatic retries',
        actions: ['stop']
      }
    )
    expect(
      applyGoalInformational(active(), 'Goal still active · retrying in 5 min')
    ).toBeUndefined()
    expect(
      applyGoalInformational(active(), 'A hook blocked the turn from ending 8 consecutive times')
    ).toBeUndefined()
    expect(applyGoalInformational(active(), 'Goal cleared after an unrecoverable error')).toBeNull()
    expect(applyGoalInformational(null, 'Goal paused · x')).toBeUndefined()
  })

  it('a user send resumes only a paused goal', () => {
    expect(applyUserSend(active({ status: 'paused' }))).toMatchObject({ status: 'active' })
    expect(applyUserSend(active())).toBeUndefined()
    expect(applyUserSend(null)).toBeUndefined()
  })
})

describe('transcript rows against the live goal', () => {
  const met = {
    met: true,
    condition: 'tests pass',
    reason: 'all green',
    iterations: 3,
    durationMs: 9000,
    tokens: 1234
  }

  it('met carries iterations, tokens and reason; failed marks failed; actions empty', () => {
    expect(applyGoalStatusRow(active({ checks: 2 }), row(att(met)), 0)).toMatchObject({
      status: 'met',
      checks: 3,
      tokens: 1234,
      reason: 'all green',
      actions: []
    })
    const failed = row(att({ met: false, failed: true, condition: 'x', reason: 'impossible' }))
    expect(applyGoalStatusRow(active(), failed, 0)).toMatchObject({
      status: 'failed',
      reason: 'impossible'
    })
  })

  it('sentinel met clears, sentinel set and a plain not-met row change nothing', () => {
    expect(
      applyGoalStatusRow(active(), row(att({ met: true, sentinel: true, condition: 'x' })), 0)
    ).toBeNull()
    expect(
      applyGoalStatusRow(active(), row(att({ met: false, sentinel: true, condition: 'x' })), 0)
    ).toBeUndefined()
    expect(
      applyGoalStatusRow(active(), row(att({ met: false, condition: 'x' })), 0)
    ).toBeUndefined()
  })

  it("ignores a previous goal's row and never touches a finished goal", () => {
    const old = row(att(met, '2026-11-29T09:00:00.000Z'))
    const setAt = Date.parse('2026-11-29T09:30:00.000Z')
    expect(applyGoalStatusRow(active({ setAt }), old, 0)).toBeUndefined()
    expect(applyGoalStatusRow(active({ status: 'met' }), row(att(met)), 0)).toBeUndefined()
  })

  it('cold start: the last row decides', () => {
    expect(goalFromStatusRow(null)).toBeNull()
    expect(goalFromStatusRow(row(att({ met: true, sentinel: true, condition: 'x' })))).toBeNull()
    expect(
      goalFromStatusRow(row(att({ met: false, sentinel: true, condition: 'x' })))
    ).toMatchObject({ status: 'active', objective: 'x', actions: ['stop'] })
    expect(goalFromStatusRow(row(att(met)))).toMatchObject({
      status: 'met',
      checks: 3,
      actions: []
    })
  })
})

describe('transcript reader', () => {
  let dir: string
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-tail-'))
  })
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('takes the last goal_status row, skipping malformed and other attachments', () => {
    const text = [
      att({ met: false, sentinel: true, condition: 'a' }),
      att({ met: true, condition: 'a', iterations: 2 }),
      '{"type":"attachment","attachment":{"type":"goal_status","met":tr',
      JSON.stringify({ type: 'attachment', attachment: { type: 'queued_command' } }),
      JSON.stringify({ type: 'user', message: { content: 'goal_status' } })
    ].join('\n')
    expect(parseLastGoalStatus(text)).toMatchObject({ met: true, condition: 'a', iterations: 2 })
    expect(parseLastGoalStatus('nothing here')).toBeNull()
  })

  it('finds a row beyond the first tail window; null for goal-less or missing files', async () => {
    const file = path.join(dir, 's.jsonl')
    const filler = JSON.stringify({ type: 'user', message: { content: 'x'.repeat(1000) } })
    const body = [
      att({ met: false, sentinel: true, condition: 'deep' }),
      ...Array(600).fill(filler)
    ].join('\n')
    fs.writeFileSync(file, body)
    expect(fs.statSync(file).size).toBeGreaterThan(256 * 1024)
    expect(await readLastGoalStatus(file)).toMatchObject({ condition: 'deep' })
    fs.writeFileSync(file, filler)
    expect(await readLastGoalStatus(file)).toBeNull()
    expect(await readLastGoalStatus(path.join(dir, 'missing.jsonl'))).toBeNull()
  })

  it('maxTail bounds the walk: a row beyond it is not found, the default walk still finds it', async () => {
    const file = path.join(dir, 'big.jsonl')
    const filler = JSON.stringify({ type: 'user', message: { content: 'x'.repeat(1000) } })
    fs.writeFileSync(
      file,
      [att({ met: false, sentinel: true, condition: 'far' }), ...Array(2500).fill(filler)].join(
        '\n'
      )
    )
    expect(fs.statSync(file).size).toBeGreaterThan(RESUME_GOAL_TAIL)
    expect(await readLastGoalStatus(file, RESUME_GOAL_TAIL)).toBeNull()
    expect(await readLastGoalStatus(file)).toMatchObject({ condition: 'far' })
  })
})

describe('goalFeedbackReason', () => {
  it('takes the reason of this goal verdict, dropping the [condition]: head', () => {
    expect(
      goalFeedbackReason('Stop hook feedback:\n[make ok.txt]: still missing ok.txt', 'make ok.txt')
    ).toBe('still missing ok.txt')
    // An objective containing `]:` is matched whole, not cut at its first `]:`.
    expect(goalFeedbackReason('Stop hook feedback:\n[a]: b]: why', 'a]: b')).toBe('why')
  })
  it('is null for any other Stop hook block (a user lint or test gate) or another goal', () => {
    expect(goalFeedbackReason('Stop hook feedback:\nlint failed', 'make ok.txt')).toBeNull()
    expect(goalFeedbackReason('Stop hook feedback:\n[other]: x', 'make ok.txt')).toBeNull()
    expect(goalFeedbackReason('something else', 'make ok.txt')).toBeNull()
  })
})
