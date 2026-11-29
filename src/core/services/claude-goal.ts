/**
 * Claude's `/goal` state, derived from what reaches us (ADR-123; wire facts in
 * docs/protocol-cc/16-goal.md). cli.js 2.1.330 keeps the goal in its own session state and
 * never puts `goal_status` / `active_goal` on stdout in headless mode, so the live state is
 * rebuilt from frames - the command's own reply, one `Stop hook feedback:` user frame per
 * not-met verdict, `Goal paused` informationals - and the outcome (met / failed / cleared,
 * iterations, duration, tokens) is read from the `goal_status` attachment rows cli.js writes
 * to the transcript JSONL.
 *
 * Pure but for {@link readLastGoalStatus}, which reads the transcript tail.
 */
import * as fs from 'fs'
import { MAX_GOAL_OBJECTIVE, goalCheckNoteTitle, type GoalState } from '../../shared/goal'
import type { ChatMessage } from '../../shared/types'

/** What cli.js writes as `{type:'attachment', attachment:{type:'goal_status', ...}}`. */
export interface GoalStatusRow {
  met: boolean
  failed?: boolean
  /** The marker row for a goal being set (met false) or cleared (met true). */
  sentinel?: boolean
  condition: string
  reason?: string
  iterations?: number
  durationMs?: number
  tokens?: number
  /** The row's own timestamp (epoch ms), when it carries one. */
  at?: number
}

export const STOP_HOOK_FEEDBACK_PREFIX = 'Stop hook feedback:'

/** `undefined` = no change; `null` = no goal. */
export type GoalChange = GoalState | null | undefined

const STOP: GoalState['actions'] = ['stop']

/** The text of a `/goal` command reply frame (an assistant frame the command printed), else null. */
export function goalCommandText(msg: Record<string, unknown>): string | null {
  const run = msg.local_command_run as { command?: unknown } | undefined
  if (!run || typeof run.command !== 'string') return null
  if (run.command.replace(/^\//, '') !== 'goal') return null
  const content = (msg.message as { content?: unknown } | undefined)?.content
  if (!Array.isArray(content)) return null
  for (const block of content as Array<{ type?: string; text?: unknown }>) {
    if (block?.type === 'text' && typeof block.text === 'string') return block.text
  }
  return null
}

/** The command's reply: `Goal set: X` sets, `Goal cleared: X` / `No goal set` clear, anything else leaves it. */
export function applyGoalCommand(current: GoalState | null, text: string, now: number): GoalChange {
  if (text.startsWith('Goal set: ')) {
    const objective = text.slice('Goal set: '.length).trim().slice(0, MAX_GOAL_OBJECTIVE)
    if (!objective) return undefined
    return { objective, status: 'active', checks: 0, setAt: now, actions: STOP }
  }
  if (text.startsWith('Goal cleared:') || text.trim() === 'No goal set') {
    return current === null ? undefined : null
  }
  return undefined
}

/**
 * The goal judge's reason in a `Stop hook feedback:` text, or null when the text is not this
 * goal's verdict. cli.js writes the goal's as `Stop hook feedback:` + newline +
 * `[<condition>]: <reason>`, and every other blocking Stop hook (a user's lint or test gate)
 * with the same prefix, so only the `[<objective>]:` head tells the judge's apart.
 */
export function goalFeedbackReason(text: string, objective: string): string | null {
  if (!text.startsWith(STOP_HOOK_FEEDBACK_PREFIX) || !objective) return null
  const body = text.slice(STOP_HOOK_FEEDBACK_PREFIX.length).replace(/^\s+/, '')
  const head = `[${objective}]:`
  return body.startsWith(head) ? body.slice(head.length).trim() : null
}

/**
 * The text of a `Stop hook feedback:` user frame, else null. On stdout cli.js sends it as one
 * text block (`[{type:'text', text}]`); the transcript stores it as a string.
 */
export function stopHookFeedbackText(content: unknown): string | null {
  let text: string | null = null
  if (typeof content === 'string') text = content
  else if (Array.isArray(content) && content.length === 1) {
    const block = content[0] as { type?: unknown; text?: unknown } | null
    if (block?.type === 'text' && typeof block.text === 'string') text = block.text
  }
  return text !== null && text.startsWith(STOP_HOOK_FEEDBACK_PREFIX) ? text : null
}

/** A not-met verdict: cli.js feeds the judge's reason back as a synthetic user frame. */
export function applyStopHookFeedback(current: GoalState | null, reason: string): GoalChange {
  if (!current || current.status !== 'active') return undefined
  return { ...current, checks: current.checks + 1, ...(reason ? { reason } : {}) }
}

/** The `system/informational` notices: pause and unrecoverable-error clear; the rest are no change. */
export function applyGoalInformational(current: GoalState | null, content: string): GoalChange {
  if (!current) return undefined
  if (content.startsWith('Goal cleared')) return null
  if (content.startsWith('Goal paused') && current.status !== 'paused') {
    return { ...current, status: 'paused', reason: content, actions: STOP }
  }
  return undefined
}

/** A user message resumes a paused goal (cli.js re-arms the stop hook on the next turn). */
export function applyUserSend(current: GoalState | null): GoalChange {
  if (!current || current.status !== 'paused') return undefined
  return { ...current, status: 'active', actions: STOP }
}

/**
 * A transcript `goal_status` row against the live goal. `result` is where the outcome is
 * authoritative, so the set marker is no change; a met / failed / cleared row older than the
 * goal is the previous goal's and is ignored.
 */
export function applyGoalStatusRow(
  current: GoalState | null,
  row: GoalStatusRow,
  now: number
): GoalChange {
  if (!current || current.status === 'met' || current.status === 'failed') return undefined
  if (row.at !== undefined && row.at < current.setAt - 2000) return undefined
  if (row.sentinel) return row.met ? null : undefined
  if (!row.met && !row.failed) return undefined
  return {
    ...current,
    status: row.failed ? 'failed' : 'met',
    checks: row.iterations ?? current.checks,
    ...(row.reason ? { reason: row.reason } : {}),
    endedAt: row.at ?? now,
    ...(row.tokens !== undefined ? { tokens: row.tokens } : {}),
    actions: []
  }
}

/** The goal a reopened session starts with: the last `goal_status` row, as of its own time. */
export function goalFromStatusRow(row: GoalStatusRow | null): GoalState | null {
  if (!row || (row.sentinel && row.met)) return null
  const objective = row.condition.slice(0, MAX_GOAL_OBJECTIVE)
  if (!objective) return null
  const at = row.at ?? 0
  if (row.sentinel || (!row.met && !row.failed)) {
    return { objective, status: 'active', checks: 0, setAt: at, actions: STOP }
  }
  return {
    objective,
    status: row.failed ? 'failed' : 'met',
    checks: row.iterations ?? 0,
    ...(row.reason ? { reason: row.reason } : {}),
    setAt: row.durationMs !== undefined ? at - row.durationMs : at,
    endedAt: at,
    ...(row.tokens !== undefined ? { tokens: row.tokens } : {}),
    actions: []
  }
}

/** The last `goal_status` row in JSONL text; lines that do not parse (a cut first line) are skipped. */
export function parseLastGoalStatus(jsonl: string): GoalStatusRow | null {
  const lines = jsonl.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]
    if (!line.includes('goal_status')) continue
    try {
      const obj = JSON.parse(line) as { type?: string; timestamp?: string; attachment?: unknown }
      const att = obj.attachment as Record<string, unknown> | undefined
      if (obj.type !== 'attachment' || att?.type !== 'goal_status') continue
      if (typeof att.met !== 'boolean' || typeof att.condition !== 'string') continue
      const at = obj.timestamp ? Date.parse(obj.timestamp) : NaN
      const num = (v: unknown): number | undefined =>
        typeof v === 'number' && Number.isFinite(v) ? v : undefined
      return {
        met: att.met,
        ...(att.failed === true ? { failed: true } : {}),
        ...(att.sentinel === true ? { sentinel: true } : {}),
        condition: att.condition,
        ...(typeof att.reason === 'string' && att.reason ? { reason: att.reason } : {}),
        ...(num(att.iterations) !== undefined ? { iterations: num(att.iterations) } : {}),
        ...(num(att.durationMs) !== undefined ? { durationMs: num(att.durationMs) } : {}),
        ...(num(att.tokens) !== undefined ? { tokens: num(att.tokens) } : {}),
        ...(Number.isFinite(at) ? { at } : {})
      }
    } catch {
      // a partial line or a row still being written
    }
  }
  return null
}

/** Tail sizes tried in turn: a goal row is almost always in the first; a long session may need more. */
const TAIL_STEPS = [256 * 1024, 2 * 1024 * 1024, 16 * 1024 * 1024]

/** A resume reads one bounded tail: most sessions have no goal, and none must cost a 16 MB walk. */
export const RESUME_GOAL_TAIL = 2 * 1024 * 1024

/**
 * The last `goal_status` row of a transcript file, reading only its tail; null if none or
 * unreadable. `maxTail` caps the walk (a resume wants one bounded read: no row means no goal).
 */
export async function readLastGoalStatus(
  file: string,
  maxTail = Infinity
): Promise<GoalStatusRow | null> {
  let handle: fs.promises.FileHandle | undefined
  try {
    handle = await fs.promises.open(file, 'r')
    const { size } = await handle.stat()
    for (const step of TAIL_STEPS) {
      if (step > maxTail) break
      const length = Math.min(size, step)
      const buffer = Buffer.alloc(length)
      await handle.read(buffer, 0, length, size - length)
      const row = parseLastGoalStatus(buffer.toString('utf8'))
      if (row || length === size) return row
    }
    return null
  } catch {
    return null
  } finally {
    await handle?.close().catch(() => {})
  }
}

/**
 * The timeline row for one not-met verdict, built the same from the live `Stop hook feedback:`
 * frame and from its transcript row: the judge's reason ({@link goalFeedbackReason}), verbatim.
 */
export function goalCheckNote(input: {
  id: string
  check: number
  reason: string
  timestamp: number
}): ChatMessage {
  const reason = input.reason || '(no reason given)'
  return {
    id: input.id,
    role: 'system',
    content: [
      {
        type: 'context_note',
        title: goalCheckNoteTitle(input.check),
        fragments: [{ text: reason }]
      }
    ],
    timestamp: input.timestamp
  }
}
