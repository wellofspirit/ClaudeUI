/**
 * Settings › Sessions & autonomy › Session tools: the start gate's two switches and the two turn
 * caps (ADR-104 §6). Both switches default on; a cap takes a whole number, 0 reads "unlimited", and
 * an emptied field goes back to the default.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { DEFAULT_SETTINGS, type AppSettings } from '../../../stores/session-store'
import { pageOf } from '../settings-pages'

vi.mock('electron', async () => await import('../../../../../test/stubs/electron-shim'))

afterEach(cleanup)

function mount(key: string, patch: Partial<AppSettings> = {}): ReturnType<typeof vi.fn> {
  const group = pageOf('sessions').groups.find((g) => g.id === 'session-tools')
  const found = group?.items?.find((i) => i.key === key)
  if (!found) throw new Error(`${key} is not in the Session tools group`)
  const update = vi.fn()
  const row = found.render as unknown as (
    settings: AppSettings,
    update: (p: Partial<AppSettings>) => void
  ) => React.JSX.Element
  render(row({ ...DEFAULT_SETTINGS, ...patch }, update))
  return update
}

describe('Session start gate switches', () => {
  it.each([
    ['sessionToolsTaintGate', 'SettingsSessionTaintGate'],
    ['sessionToolsAgentStartGate', 'SettingsSessionAgentStartGate']
  ] as const)('%s is on by default and turns off by writing false', (key, testid) => {
    const update = mount(key)
    expect(screen.getByTestId(testid).getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(screen.getByTestId(testid))
    expect(update).toHaveBeenCalledWith({ [key]: false })
  })
})

describe('Session turn caps', () => {
  const input = (testid: string): HTMLInputElement =>
    screen.getByTestId(`${testid}.input`) as HTMLInputElement

  it('shows the default, and 0 as unlimited', () => {
    mount('sessionToolsAgentTurnBudget')
    expect(input('SettingsSessionAgentTurnBudget').value).toBe('10')
    cleanup()
    mount('sessionToolsDispatchWakeCap', { sessionToolsDispatchWakeCap: 0 })
    expect(screen.getByTestId('SettingsSessionDispatchWakeCap').textContent).toMatch(/unlimited/)
  })

  it('writes a whole, non-negative number; an empty field resets to the default', () => {
    const update = mount('sessionToolsAgentTurnBudget')
    const field = input('SettingsSessionAgentTurnBudget')
    fireEvent.change(field, { target: { value: '0' } })
    fireEvent.blur(field)
    expect(update).toHaveBeenLastCalledWith({ sessionToolsAgentTurnBudget: 0 })
    fireEvent.change(field, { target: { value: '-4' } })
    fireEvent.blur(field)
    expect(update).toHaveBeenLastCalledWith({ sessionToolsAgentTurnBudget: 0 })
    fireEvent.change(field, { target: { value: '7.6' } })
    fireEvent.blur(field)
    expect(update).toHaveBeenLastCalledWith({ sessionToolsAgentTurnBudget: 8 })
    fireEvent.change(field, { target: { value: '' } })
    fireEvent.blur(field)
    expect(update).toHaveBeenLastCalledWith({ sessionToolsAgentTurnBudget: 10 })
  })
})
