/**
 * opencode's native goal (`packages/core/src/plugin/goal.ts`, ADR-123) as ClaudeUI's engine-neutral
 * `GoalState`. The plugin owns the loop and its caps; we only read it (`opencode.goal/get`, and the
 * `rpc.opencode.goal.changed` event).
 */
import {
  GOAL_SET_NOTE_TITLE,
  goalRoundNoteTitle,
  parseGoalState,
  type GoalAction,
  type GoalState
} from '../../shared/goal'
import type { ChatMessage } from '../../shared/types'
import type { OpencodeGoalState } from './protocol-v2/events'

const STATUS: Record<OpencodeGoalState['status'], GoalState['status']> = {
  active: 'active',
  paused: 'paused',
  complete: 'met'
}

const ACTIONS: Record<GoalState['status'], GoalAction[]> = {
  active: ['stop', 'pause'],
  paused: ['stop', 'resume'],
  met: [],
  checking: [],
  failed: []
}

/** A wire `State` (from `get` or the changed event), or null when absent or malformed. */
export function parseOpencodeGoal(raw: unknown): OpencodeGoalState | null {
  if (typeof raw !== 'object' || raw === null) return null
  const v = raw as Record<string, unknown>
  if (typeof v.id !== 'string' || typeof v.objective !== 'string') return null
  if (v.status !== 'active' && v.status !== 'paused' && v.status !== 'complete') return null
  if (typeof v.rounds !== 'number' || typeof v.maxRounds !== 'number') return null
  if (typeof v.updatedAt !== 'number') return null
  return raw as OpencodeGoalState
}

/** `setAt`: when this goal id was first seen (a new id is a new goal). */
export function toGoalState(goal: OpencodeGoalState, setAt: number): GoalState | null {
  const status = STATUS[goal.status]
  return parseGoalState({
    objective: goal.objective,
    status,
    checks: goal.rounds,
    maxChecks: goal.maxRounds,
    ...(goal.reason ? { reason: goal.reason } : {}),
    setAt,
    ...(status === 'met' ? { endedAt: goal.updatedAt } : {}),
    actions: ACTIONS[status]
  })
}

/** The payload of a goal plugin synthetic message (inbox item or stored row). */
export interface GoalSyntheticPayload {
  text: string
  description?: string
  metadata?: { readonly [key: string]: unknown } | null
}

/** The goal a synthetic message belongs to, or null when it is not the goal plugin's (D9). */
export function goalSyntheticID(payload: GoalSyntheticPayload): string | null {
  const m = payload.metadata
  if (!m || m.source !== 'goal') return null
  return typeof m.goalID === 'string' ? m.goalID : ''
}

/**
 * The timeline row for a goal synthetic message. The kickoff carries a `Goal: <objective>`
 * description; a continuation has none and its text (the continuation template with the
 * reviewer's feedback) is the fragment. `check` is the 1-based round within the goal and is
 * used only for a continuation.
 */
export function goalSyntheticNote(
  id: string,
  payload: GoalSyntheticPayload,
  check: number,
  timestamp: number
): ChatMessage {
  const desc = payload.description?.trim()
  const kickoff = desc !== undefined && desc !== ''
  return {
    id,
    role: 'system',
    content: [
      {
        type: 'context_note',
        title: kickoff ? GOAL_SET_NOTE_TITLE : goalRoundNoteTitle(check),
        fragments: [{ text: kickoff ? desc.replace(/^Goal:\s*/, '') : payload.text }]
      }
    ],
    timestamp
  }
}
