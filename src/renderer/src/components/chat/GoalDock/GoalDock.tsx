/**
 * The composer's goal tab (ADR-123): reads the replicated `goal` and drives it through the
 * paths the app already has. Stop = interrupt a running turn, then send `/goal clear`;
 * Pause / Resume send `/goal pause` / `/goal resume`; Dismiss is view-only (`goalDismissedFor`).
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { JSX } from 'react'
import { useActiveSession, useSessionStore } from '../../../stores/session-store'
import { useTicker } from '../../../lib/elapsed'
import { goalEnded } from '../../../../../shared/goal'
import type { GoalAction } from '../../../../../shared/goal'
import { GoalDockView } from './View'

export function GoalDock({ isMobile }: { isMobile: boolean }): JSX.Element | null {
  const sessionId = useSessionStore((s) => s.activeSessionId)
  const goal = useActiveSession((s) => s.goal)
  const dismissedFor = useActiveSession((s) => s.goalDismissedFor)
  const running = useActiveSession((s) => s.status.state === 'running')
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)
  // The goal status last seen while mounted (by setAt): the drawer opens by itself only on a
  // live change into paused/met/failed, never because a session with an ended goal was opened.
  const lastSeen = useRef<{ setAt: number; status: string } | null>(null)

  const visible = goal !== null && goal.setAt !== dismissedFor
  const now = useTicker(visible && goal !== null && !goalEnded(goal))

  const status = goal?.status
  const setAt = goal?.setAt
  useEffect(() => {
    const prev = lastSeen.current
    lastSeen.current = setAt === undefined || status === undefined ? null : { setAt, status }
    if (!prev || prev.setAt !== setAt || prev.status === status) return
    const outcome = status === 'paused' || status === 'met' || status === 'failed'
    const wasLive = prev.status === 'active' || prev.status === 'checking'
    if (outcome && wasLive) setOpen(true)
  }, [status, setAt])

  // Escape and outside-click close it, like every other composer overlay.
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        setOpen(false)
      }
    }
    const onClick = (e: MouseEvent): void => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('keydown', onKey, true)
    document.addEventListener('mousedown', onClick)
    return () => {
      document.removeEventListener('keydown', onKey, true)
      document.removeEventListener('mousedown', onClick)
    }
  }, [open])

  useEffect(() => {
    if (!visible && open) setOpen(false)
  }, [visible, open])

  const onAction = useCallback(
    (action: GoalAction) => {
      if (!sessionId) return
      void (async () => {
        if (action === 'stop') {
          if (running) await window.api.interruptSession(sessionId)
          await window.api.sendPrompt(sessionId, '/goal clear')
        } else {
          await window.api.sendPrompt(sessionId, `/goal ${action}`)
        }
      })().catch((err) => window.api.logError('GoalDock', `goal ${action} failed: ${err}`))
    },
    [sessionId, running]
  )

  const onDismiss = useCallback(() => {
    if (!sessionId || !goal) return
    useSessionStore.setState((s) => {
      const session = s.sessions[sessionId]
      if (!session) return s
      return {
        sessions: { ...s.sessions, [sessionId]: { ...session, goalDismissedFor: goal.setAt } }
      }
    })
  }, [sessionId, goal])

  if (!visible || !goal) return null
  return (
    <div ref={wrapRef} className="contents">
      <GoalDockView
        goal={goal}
        open={open}
        isMobile={isMobile}
        now={now}
        onToggle={() => setOpen((o) => !o)}
        onAction={onAction}
        onDismiss={onDismiss}
      />
    </div>
  )
}
