/**
 * @vitest-environment node
 *
 * A reopened Claude session shows each goal not-met verdict (cli.js persists it as an `isMeta`
 * user row `Stop hook feedback:\n<reason>`) as a compact "Goal check N · not met" note (D9),
 * numbered per goal; any other isMeta row is still dropped.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'

const TMP_HOME = vi.hoisted(() => `${__dirname}/.tmp-home-goal-rows-${process.pid}`)

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>()
  return { ...actual, homedir: (): string => TMP_HOME }
})

import { loadSessionHistory } from '../session-history'

const PROJECT_KEY = 'test-project-goal-rows'
const SESSION_ID = '6b1d2e3f-4051-4b6c-9d7e-8f90a1b2c3d4'
const TS = '2026-11-20T10:00:00.000Z'

function writeTranscript(lines: Array<Record<string, unknown>>): void {
  const dir = path.join(TMP_HOME, '.claude', 'projects', PROJECT_KEY)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, `${SESSION_ID}.jsonl`),
    lines.map((l) => JSON.stringify(l)).join('\n') + '\n'
  )
}

const meta = (uuid: string, content: string): Record<string, unknown> => ({
  type: 'user',
  uuid,
  timestamp: TS,
  isMeta: true,
  message: { role: 'user', content }
})
const goalSet = (uuid: string): Record<string, unknown> => ({
  type: 'attachment',
  uuid,
  timestamp: TS,
  attachment: { type: 'goal_status', met: false, sentinel: true, condition: 'tests pass' }
})

beforeEach(() => fs.rmSync(TMP_HOME, { recursive: true, force: true }))
afterEach(() => fs.rmSync(TMP_HOME, { recursive: true, force: true }))

describe('loadSessionHistory: goal check rows', () => {
  it('numbers verdicts per goal, restarts at a goal-set row, and still drops other meta rows', async () => {
    writeTranscript([
      goalSet('g1'),
      meta('f1', 'Stop hook feedback:\n[tests pass]: 2 failing'),
      meta('skill', 'Base directory for this skill: x'),
      // A user's own blocking Stop hook while the goal runs: same prefix, not the judge's verdict.
      meta('lint', 'Stop hook feedback:\nlint failed'),
      meta('f2', 'Stop hook feedback:\n[tests pass]: 1 failing'),
      goalSet('g2'),
      meta('f3', 'Stop hook feedback:\n[tests pass]: still failing')
    ])
    const { messages } = await loadSessionHistory(SESSION_ID, PROJECT_KEY)
    expect(messages.map((m) => m.id)).toEqual(['f1', 'f2', 'f3'])
    expect(messages.map((m) => m.role)).toEqual(['system', 'system', 'system'])
    expect(messages.map((m) => m.content[0])).toEqual([
      { type: 'context_note', title: 'Goal check 1 · not met', fragments: [{ text: '2 failing' }] },
      { type: 'context_note', title: 'Goal check 2 · not met', fragments: [{ text: '1 failing' }] },
      {
        type: 'context_note',
        title: 'Goal check 1 · not met',
        fragments: [{ text: 'still failing' }]
      }
    ])
  })

  it('drops Stop-hook feedback rows when no goal is live (no goal, or after a met / cleared goal)', async () => {
    const goalEnd = (uuid: string, att: Record<string, unknown>): Record<string, unknown> => ({
      type: 'attachment',
      uuid,
      timestamp: TS,
      attachment: { type: 'goal_status', condition: 'tests pass', ...att }
    })
    writeTranscript([meta('n1', 'Stop hook feedback:\nlint failed')])
    expect((await loadSessionHistory(SESSION_ID, PROJECT_KEY)).messages).toEqual([])

    writeTranscript([
      goalSet('g1'),
      meta('f1', 'Stop hook feedback:\n[tests pass]: failing'),
      goalEnd('g2', { met: true }),
      meta('n2', 'Stop hook feedback:\nlint failed'),
      goalSet('g3'),
      goalEnd('g4', { met: true, sentinel: true }),
      meta('n3', 'Stop hook feedback:\nlint failed')
    ])
    const { messages } = await loadSessionHistory(SESSION_ID, PROJECT_KEY)
    expect(messages.map((m) => m.id)).toEqual(['f1'])
  })
})
