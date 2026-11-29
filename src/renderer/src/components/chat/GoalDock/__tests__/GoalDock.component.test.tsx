/**
 * The composer's goal tab (ADR-123): renders the replicated goal, its actions go through the
 * normal send and interrupt paths, and the drawer opens by itself when a goal it watched ends.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { EMPTY_SESSION_STATE, useSessionStore } from '../../../../stores/session-store'
import type { GoalState } from '../../../../../../shared/goal'
import { GoalDock } from '../GoalDock'

vi.mock('electron', async () => await import('../../../../../../test/stubs/electron-shim'))

const api = {
  sendPrompt: vi.fn(),
  interruptSession: vi.fn(),
  logError: vi.fn()
}

let initial: ReturnType<typeof useSessionStore.getState>
beforeEach(() => {
  initial = useSessionStore.getState()
  api.sendPrompt.mockReset().mockResolvedValue(undefined)
  api.interruptSession.mockReset().mockResolvedValue(undefined)
  ;(window as unknown as { api: typeof api }).api = {
    ...(window as unknown as { api?: object }).api,
    ...api
  } as never
})
afterEach(() => {
  cleanup()
  useSessionStore.setState(initial, true)
})

const GOAL: GoalState = {
  objective: 'all tests pass',
  status: 'active',
  checks: 2,
  setAt: 1000,
  actions: ['stop']
}

function show(goal: GoalState | null, running = false): void {
  useSessionStore.setState({
    activeSessionId: 'X',
    sessions: {
      X: {
        ...EMPTY_SESSION_STATE,
        goal,
        status: { ...EMPTY_SESSION_STATE.status, state: running ? 'running' : 'idle' }
      }
    }
  })
}

describe('GoalDock', () => {
  it('renders nothing without a goal', () => {
    show(null)
    render(<GoalDock isMobile={false} />)
    expect(screen.queryByTestId('GoalDock')).toBeNull()
  })

  it.each([
    ['active', 'Goal active'],
    ['checking', 'Checking'],
    ['paused', 'Goal paused'],
    ['met', 'Goal met'],
    ['failed', 'Goal failed']
  ] as const)('shows the %s status, counter and objective collapsed', (status, label) => {
    show({ ...GOAL, status })
    render(<GoalDock isMobile={false} />)
    expect(screen.getByTestId('GoalDock').getAttribute('data-status')).toBe(status)
    const toggle = screen.getByTestId('GoalDock.toggle')
    expect(toggle.textContent).toContain(label)
    expect(toggle.textContent).toContain('check 2')
    expect(toggle.textContent).toContain('all tests pass')
  })

  it('shows round N/M when the engine caps the count, and only glyph + counter on mobile', () => {
    show({ ...GOAL, maxChecks: 50 })
    render(<GoalDock isMobile />)
    const toggle = screen.getByTestId('GoalDock.toggle')
    expect(screen.getByTestId('GoalDock.counter').textContent).toBe('round 2/50')
    expect(toggle.textContent).not.toContain('all tests pass')
    expect(toggle.textContent).not.toContain('Goal active')
  })

  it('offers the buttons the goal lists, and Dismiss only once it ended', () => {
    show({ ...GOAL, actions: ['stop', 'pause'], reason: 'tests still red', tokens: 900 })
    render(<GoalDock isMobile={false} />)
    expect(screen.queryByTestId('GoalDock.drawer')).toBeNull()
    fireEvent.click(screen.getByTestId('GoalDock.toggle'))
    expect(screen.getByTestId('GoalDock.stop')).toBeInTheDocument()
    expect(screen.getByTestId('GoalDock.pause')).toBeInTheDocument()
    expect(screen.queryByTestId('GoalDock.resume')).toBeNull()
    expect(screen.queryByTestId('GoalDock.dismiss')).toBeNull()
    expect(screen.getByTestId('GoalDock.drawer').textContent).toContain('Last check')
    expect(screen.getByTestId('GoalDock.stats').textContent).toContain('900 tokens')
  })

  it('labels the reason Evidence when met', () => {
    show({ ...GOAL, status: 'met', reason: 'bun test: 12 passed', endedAt: 4000, actions: [] })
    render(<GoalDock isMobile={false} />)
    // A goal that had already ended when the session was opened stays collapsed.
    expect(screen.queryByTestId('GoalDock.drawer')).toBeNull()
    fireEvent.click(screen.getByTestId('GoalDock.toggle'))
    expect(screen.getByTestId('GoalDock.drawer').textContent).toContain('Evidence')
    expect(screen.getByTestId('GoalDock.stats').textContent).toContain('3.0s')
  })

  it('auto-expands once when the goal ends; closing it stays closed', () => {
    show(GOAL)
    render(<GoalDock isMobile={false} />)
    expect(screen.queryByTestId('GoalDock.drawer')).toBeNull()
    act(() => show({ ...GOAL, status: 'paused', actions: ['stop', 'resume'] }))
    expect(screen.getByTestId('GoalDock.drawer')).toBeInTheDocument()
    expect(screen.getByTestId('GoalDock.resume')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('GoalDock.toggle'))
    expect(screen.queryByTestId('GoalDock.drawer')).toBeNull()
    act(() => show({ ...GOAL, status: 'met', actions: [] }))
    expect(screen.queryByTestId('GoalDock.drawer')).toBeNull()
  })

  it('Escape closes the drawer', () => {
    show(GOAL)
    render(<GoalDock isMobile={false} />)
    fireEvent.click(screen.getByTestId('GoalDock.toggle'))
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByTestId('GoalDock.drawer')).toBeNull()
  })

  it('Stop interrupts a running turn, then sends /goal clear', async () => {
    show(GOAL, true)
    render(<GoalDock isMobile={false} />)
    fireEvent.click(screen.getByTestId('GoalDock.toggle'))
    fireEvent.click(screen.getByTestId('GoalDock.stop'))
    await waitFor(() => expect(api.sendPrompt).toHaveBeenCalledWith('X', '/goal clear'))
    expect(api.interruptSession).toHaveBeenCalledWith('X')
    expect(api.interruptSession.mock.invocationCallOrder[0]).toBeLessThan(
      api.sendPrompt.mock.invocationCallOrder[0]
    )
  })

  it('Stop on an idle session only sends /goal clear', async () => {
    show(GOAL, false)
    render(<GoalDock isMobile={false} />)
    fireEvent.click(screen.getByTestId('GoalDock.toggle'))
    fireEvent.click(screen.getByTestId('GoalDock.stop'))
    await waitFor(() => expect(api.sendPrompt).toHaveBeenCalledWith('X', '/goal clear'))
    expect(api.interruptSession).not.toHaveBeenCalled()
  })

  it('Pause and Resume send their slash commands', async () => {
    show({ ...GOAL, actions: ['stop', 'pause'] })
    render(<GoalDock isMobile={false} />)
    fireEvent.click(screen.getByTestId('GoalDock.toggle'))
    fireEvent.click(screen.getByTestId('GoalDock.pause'))
    await waitFor(() => expect(api.sendPrompt).toHaveBeenCalledWith('X', '/goal pause'))
    act(() => show({ ...GOAL, status: 'paused', actions: ['stop', 'resume'] }))
    fireEvent.click(screen.getByTestId('GoalDock.resume'))
    await waitFor(() => expect(api.sendPrompt).toHaveBeenCalledWith('X', '/goal resume'))
  })

  it('Dismiss hides a finished goal, and a new goal shows again', () => {
    show({ ...GOAL, status: 'failed', actions: [] })
    render(<GoalDock isMobile={false} />)
    fireEvent.click(screen.getByTestId('GoalDock.toggle'))
    fireEvent.click(screen.getByTestId('GoalDock.dismiss'))
    expect(screen.queryByTestId('GoalDock')).toBeNull()
    expect(useSessionStore.getState().sessions['X'].goalDismissedFor).toBe(1000)
    act(() => {
      useSessionStore.setState((s) => ({
        sessions: { X: { ...s.sessions['X'], goal: { ...GOAL, setAt: 2000 } } }
      }))
    })
    expect(screen.getByTestId('GoalDock')).toBeInTheDocument()
  })
})
