/**
 * The goal tab and its drawer (ADR-123). Pure: the container owns the store and the sends.
 *
 * Same geometry contract as the agent tab (`agents/AgentTab.tsx`): absolutely positioned on the
 * composer's top edge so it costs zero layout height, the drawer opens UPWARD and is
 * `max-w-full` of the composer (never viewport units: SessionView's `zoom` multiplies them).
 */
import type { JSX } from 'react'
import type { GoalAction, GoalState, GoalStatus } from '../../../../../shared/goal'
import { goalEnded } from '../../../../../shared/goal'
import { formatDuration } from '../../../lib/elapsed'

export const GOAL_STATUS_LABEL: Record<GoalStatus, string> = {
  active: 'Goal active',
  checking: 'Checking',
  paused: 'Goal paused',
  met: 'Goal met',
  failed: 'Goal failed'
}

const STATUS_TONE: Record<GoalStatus, { text: string; tab: string }> = {
  active: { text: 'text-accent', tab: 'border-accent/40 bg-accent/15 hover:bg-accent/20' },
  checking: { text: 'text-accent', tab: 'border-accent/40 bg-accent/15 hover:bg-accent/20' },
  paused: { text: 'text-warning', tab: 'border-warning/40 bg-warning/10 hover:bg-warning/15' },
  met: { text: 'text-success', tab: 'border-success/40 bg-success/10 hover:bg-success/15' },
  failed: { text: 'text-danger', tab: 'border-danger/40 bg-danger/10 hover:bg-danger/15' }
}

const SVG = { width: 10, height: 10, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor' }

export function GoalGlyph({ status }: { status: GoalStatus }): JSX.Element {
  switch (status) {
    case 'active':
      return (
        <svg {...SVG} strokeWidth={1.8} aria-hidden>
          <circle cx="8" cy="8" r="6" />
          <circle cx="8" cy="8" r="2.2" fill="currentColor" />
        </svg>
      )
    case 'checking':
      return (
        <svg {...SVG} strokeWidth={2} className="animate-spin" aria-hidden>
          <circle cx="8" cy="8" r="6" opacity={0.3} />
          <path d="M8 2a6 6 0 0 1 6 6" strokeLinecap="round" />
        </svg>
      )
    case 'paused':
      return (
        <svg {...SVG} strokeWidth={2.4} strokeLinecap="round" aria-hidden>
          <path d="M5.5 3.5v9M10.5 3.5v9" />
        </svg>
      )
    case 'met':
      return (
        <svg {...SVG} strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <path d="M3 8.5l3.2 3.2L13 4.8" />
        </svg>
      )
    case 'failed':
      return (
        <svg {...SVG} strokeWidth={2.2} strokeLinecap="round" aria-hidden>
          <path d="M4 4l8 8M12 4l-8 8" />
        </svg>
      )
  }
}

/** `check 3`, or `round 3/50` when the engine caps the count. */
export function goalCounter(goal: GoalState): string {
  return goal.maxChecks ? `round ${goal.checks}/${goal.maxChecks}` : `check ${goal.checks}`
}

const BUTTON =
  'text-[11px] px-2 py-px leading-[14px] rounded border border-border bg-bg-tertiary text-text-secondary hover:text-text-primary transition-colors cursor-default'
const STOP_BUTTON =
  'text-[11px] px-2 py-px leading-[14px] rounded bg-danger/10 text-danger hover:bg-danger/20 transition-colors cursor-default'
const ACTION_LABEL: Record<GoalAction, string> = {
  stop: 'Stop goal',
  pause: 'Pause',
  resume: 'Resume'
}

export interface GoalDockViewProps {
  goal: GoalState
  open: boolean
  isMobile: boolean
  /** Wall-clock now, for the duration of a goal that has not ended. */
  now: number
  onToggle: () => void
  onAction: (action: GoalAction) => void
  onDismiss: () => void
}

export function GoalDockView(props: GoalDockViewProps): JSX.Element {
  const { goal, open, isMobile, now, onToggle, onAction, onDismiss } = props
  const tone = STATUS_TONE[goal.status]
  const counter = goalCounter(goal)
  const duration = formatDuration(Math.max(0, (goal.endedAt ?? now) - goal.setAt))
  const stats = [counter, duration, goal.tokens !== undefined ? `${goal.tokens} tokens` : null]
    .filter(Boolean)
    .join(' · ')
  return (
    <div data-testid="GoalDock" data-status={goal.status} className="contents">
      {open && (
        <div
          data-testid="GoalDock.drawer"
          className="absolute bottom-full left-1/2 -translate-x-1/2 mb-[18px] w-[520px] max-w-full max-h-[300px] overflow-y-auto rounded-lg border border-border bg-bg-secondary shadow-2xl z-50 animate-fade-in p-3 flex flex-col gap-2"
        >
          <div className={`text-[11px] font-semibold ${tone.text}`}>
            {GOAL_STATUS_LABEL[goal.status]}
          </div>
          <div
            data-testid="GoalDock.objective"
            className="text-[13px] text-text-primary whitespace-pre-wrap break-words"
          >
            {goal.objective}
          </div>
          {goal.reason && (
            <div className="flex flex-col gap-0.5">
              <div className="text-[10px] uppercase tracking-wider text-text-muted">
                {goal.status === 'met' ? 'Evidence' : 'Last check'}
              </div>
              <div
                data-testid="GoalDock.reason"
                className="text-[12px] text-text-secondary whitespace-pre-wrap break-words"
              >
                {goal.reason}
              </div>
            </div>
          )}
          <div data-testid="GoalDock.stats" className="text-[11px] text-text-muted tabular-nums">
            {stats}
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            {goal.actions.map((action) => (
              <button
                key={action}
                data-testid={`GoalDock.${action}`}
                onClick={() => onAction(action)}
                className={action === 'stop' ? STOP_BUTTON : BUTTON}
              >
                {ACTION_LABEL[action]}
              </button>
            ))}
            {goalEnded(goal) && (
              <button data-testid="GoalDock.dismiss" onClick={onDismiss} className={BUTTON}>
                Dismiss
              </button>
            )}
          </div>
        </div>
      )}
      <button
        data-testid="GoalDock.toggle"
        data-open={open}
        onClick={onToggle}
        title={`${GOAL_STATUS_LABEL[goal.status]}: ${goal.objective}`}
        aria-label={`${GOAL_STATUS_LABEL[goal.status]}, ${counter}`}
        aria-expanded={open}
        className={`absolute bottom-full left-1/2 -translate-x-1/2 max-w-[60%] px-1.5 pt-0.5 pb-px rounded-t text-[9px] font-semibold tracking-wider border border-b-0 flex items-center gap-1 cursor-default transition-colors ${tone.tab} ${tone.text}`}
      >
        <GoalGlyph status={goal.status} />
        {!isMobile && <span aria-hidden>🎯</span>}
        {!isMobile && <span className="uppercase shrink-0">{GOAL_STATUS_LABEL[goal.status]}</span>}
        <span data-testid="GoalDock.counter" className="tabular-nums shrink-0">
          {counter}
        </span>
        {!isMobile && (
          <span className="normal-case font-normal truncate min-w-0 text-text-secondary">
            {goal.objective}
          </span>
        )}
      </button>
    </div>
  )
}
