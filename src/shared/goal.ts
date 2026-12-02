/**
 * Goal mode (ADR-123): `/goal <condition>` keeps a session working until an independent
 * judge says the condition holds. Claude and opencode run it natively; pi runs it through
 * the ClaudeUI bridge. Every engine reports the same `GoalState`, synced per session as
 * `session:goal`, so the composer's goal tab never branches on the engine: what a user can
 * do is `actions`.
 *
 * Pure and import-free, so the engines, the reducer and the renderer share one shape and
 * one guard.
 */

export type GoalStatus = 'active' | 'checking' | 'paused' | 'met' | 'failed'

/**
 * What the goal tab offers. `stop` interrupts a running turn and clears the goal (every
 * engine); `pause` / `resume` exist only where the engine has them (opencode). Dismissing a
 * met or failed goal is view-only and not an action.
 */
export type GoalAction = 'stop' | 'pause' | 'resume'

export interface GoalState {
  /** The user's condition, at most {@link MAX_GOAL_OBJECTIVE} characters. */
  objective: string
  status: GoalStatus
  /** Judge verdicts so far: Claude's iterations, pi's checks, opencode's rounds. */
  checks: number
  /** A cap on `checks` the engine enforces itself (opencode's rounds), when it has one. */
  maxChecks?: number
  /** The last judge reason, why the goal paused, or the evidence once met. */
  reason?: string
  /** When the goal was set (epoch ms). Also its identity: a new goal has a new `setAt`. */
  setAt: number
  /** When the goal was met or failed (epoch ms). */
  endedAt?: number
  /** Tokens the session spent since the goal was set, when the engine reports it. */
  tokens?: number
  actions: GoalAction[]
}

export const MAX_GOAL_OBJECTIVE = 4000

/**
 * `/goal <word>` with one of these clears the goal: Claude's own set, which pi's bridge mirrors.
 * opencode clears only on `clear` (any other word becomes the objective), so shared code that
 * clears a goal sends `/goal clear`.
 */
export const GOAL_CLEAR_WORDS: readonly string[] = [
  'clear',
  'stop',
  'off',
  'reset',
  'none',
  'cancel'
]

const STATUSES: readonly GoalStatus[] = ['active', 'checking', 'paused', 'met', 'failed']
const ACTIONS: readonly GoalAction[] = ['stop', 'pause', 'resume']

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

/**
 * The reducer's guard: a well-formed `GoalState` (unknown keys dropped), or null for
 * anything else, so an older or hostile peer cannot put a malformed goal in canonical state.
 */
export function parseGoalState(raw: unknown): GoalState | null {
  if (typeof raw !== 'object' || raw === null) return null
  const v = raw as Record<string, unknown>
  if (typeof v.objective !== 'string' || v.objective.length === 0) return null
  if (!STATUSES.includes(v.status as GoalStatus)) return null
  if (!finite(v.checks) || v.checks < 0 || !finite(v.setAt)) return null
  if (!Array.isArray(v.actions)) return null
  const goal: GoalState = {
    objective: v.objective.slice(0, MAX_GOAL_OBJECTIVE),
    status: v.status as GoalStatus,
    checks: Math.floor(v.checks),
    setAt: v.setAt,
    actions: [
      ...new Set(v.actions.filter((a): a is GoalAction => ACTIONS.includes(a as GoalAction)))
    ]
  }
  if (finite(v.maxChecks) && v.maxChecks > 0) goal.maxChecks = Math.floor(v.maxChecks)
  if (typeof v.reason === 'string' && v.reason.length > 0) goal.reason = v.reason
  if (finite(v.endedAt)) goal.endedAt = v.endedAt
  if (finite(v.tokens) && v.tokens >= 0) goal.tokens = v.tokens
  return goal
}

/** A goal that has finished: the tab shows its outcome until dismissed. */
export function goalEnded(goal: GoalState): boolean {
  return goal.status === 'met' || goal.status === 'failed'
}

/** Title of the timeline row for a goal's kickoff (D9); its fragment is the objective. */
export const GOAL_SET_NOTE_TITLE = 'Goal set'

/** Title of the timeline row for a not-met verdict (D9); its fragment is the judge's reason. */
export function goalCheckNoteTitle(check: number): string {
  return `Goal check ${check} · not met`
}

/**
 * Title of an opencode goal continuation row: opencode sends the same continuation after a
 * "continue" verdict and after `/goal resume`, so the row names the round, not a verdict.
 */
export function goalRoundNoteTitle(round: number): string {
  return `Goal round ${round}`
}
