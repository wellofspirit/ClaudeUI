/**
 * Layer 1: Unit tests for ModelPicker's "free" badge + filter (opencode zen
 * free-tier models). Verifies:
 *   - a "free" badge renders next to shortName only for flagged models
 *   - the "Free" filter chip appears only when at least one model is free
 *   - activating the filter hides non-free models AND groups that become empty
 *   - a stale active filter is ignored when the list loses all free models
 *     (chip unmounts → user can't un-toggle → must not dead-end empty)
 *   - an OPEN menu (both variants) is an Escape layer, and a CLOSED one is not
 */

import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent, within } from '@testing-library/react'
import { EnginePicker, ModelPicker, type ModelDisplay } from '../InlinePickers'
import { __escapeLayerCount } from '../use-escape-layer'

const claudeModel: ModelDisplay = {
  value: 'claude-opus-4-7',
  displayName: 'Opus 4.7',
  description: 'Opus 4.7 · Anthropic',
  shortName: 'Opus 4.7',
  engineId: 'claude',
  vendorId: 'anthropic'
}

const zenFreeModel: ModelDisplay = {
  value: 'opencode/free1',
  displayName: 'Free One',
  description: 'Free One · OpenCode Zen',
  shortName: 'Free One',
  engineId: 'opencode',
  vendorId: 'zen',
  free: true
}

const zenPaidModel: ModelDisplay = {
  value: 'opencode/paid1',
  displayName: 'Paid One',
  description: 'Paid One · OpenCode Zen',
  shortName: 'Paid One',
  engineId: 'opencode',
  vendorId: 'zen'
}

function openDropdown(): void {
  fireEvent.click(screen.getByTestId('ModelPicker.trigger'))
}

/** The menu has no testid of its own; it is the root's second child. */
function menu(): HTMLElement {
  return screen.getByTestId('ModelPicker').lastElementChild as HTMLElement
}

function optionByValue(value: string): HTMLElement {
  const options = screen.getAllByTestId('ModelPicker.option')
  const match = options.find((o) => o.getAttribute('data-value') === value)
  if (!match) throw new Error(`No ModelPicker.option with data-value="${value}"`)
  return match
}

describe('ModelPicker — free badge + filter', () => {
  it('renders a free badge only for flagged models', () => {
    render(
      <ModelPicker
        models={[claudeModel, zenFreeModel, zenPaidModel]}
        selectedModel={claudeModel}
        onSelectModel={vi.fn()}
      />
    )
    openDropdown()

    expect(
      within(optionByValue('opencode/free1')).getByTestId('ModelPicker.freeBadge')
    ).toBeInTheDocument()
    expect(
      within(optionByValue('opencode/paid1')).queryByTestId('ModelPicker.freeBadge')
    ).toBeNull()
    expect(
      within(optionByValue('claude-opus-4-7')).queryByTestId('ModelPicker.freeBadge')
    ).toBeNull()

    // Exactly one badge rendered across the whole dropdown.
    expect(screen.getAllByTestId('ModelPicker.freeBadge')).toHaveLength(1)
  })

  it('shows the Free filter chip only when at least one model is free', () => {
    const { unmount } = render(
      <ModelPicker
        models={[claudeModel, zenFreeModel, zenPaidModel]}
        selectedModel={claudeModel}
        onSelectModel={vi.fn()}
      />
    )
    openDropdown()
    expect(screen.getByTestId('ModelPicker.freeFilter')).toBeInTheDocument()
    unmount()

    render(
      <ModelPicker
        models={[claudeModel, zenPaidModel]}
        selectedModel={claudeModel}
        onSelectModel={vi.fn()}
      />
    )
    openDropdown()
    expect(screen.queryByTestId('ModelPicker.freeFilter')).toBeNull()
  })

  it('activating the filter hides non-free models and empties the Claude group', () => {
    render(
      <ModelPicker
        models={[claudeModel, zenFreeModel, zenPaidModel]}
        selectedModel={claudeModel}
        onSelectModel={vi.fn()}
      />
    )
    openDropdown()
    expect(screen.getAllByTestId('ModelPicker.option')).toHaveLength(3)

    fireEvent.click(screen.getByTestId('ModelPicker.freeFilter'))

    const remaining = screen.getAllByTestId('ModelPicker.option')
    expect(remaining).toHaveLength(1)
    expect(remaining[0].getAttribute('data-value')).toBe('opencode/free1')
    expect(screen.getByTestId('ModelPicker.freeFilter').getAttribute('aria-pressed')).toBe('true')

    // Toggling off restores the full list.
    fireEvent.click(screen.getByTestId('ModelPicker.freeFilter'))
    expect(screen.getAllByTestId('ModelPicker.option')).toHaveLength(3)
  })

  it('ignores a stale active filter when the model list loses all free models', () => {
    const { rerender } = render(
      <ModelPicker
        models={[claudeModel, zenFreeModel, zenPaidModel]}
        selectedModel={claudeModel}
        onSelectModel={vi.fn()}
      />
    )
    openDropdown()
    fireEvent.click(screen.getByTestId('ModelPicker.freeFilter'))
    expect(screen.getAllByTestId('ModelPicker.option')).toHaveLength(1)

    // The session becomes engine-locked to Claude → upstream filtering strips
    // all opencode (free) models. The chip unmounts, so the user could never
    // un-toggle — the stale filter must be ignored, not leave an empty dropdown.
    rerender(
      <ModelPicker
        models={[claudeModel, zenPaidModel]}
        selectedModel={claudeModel}
        onSelectModel={vi.fn()}
      />
    )
    expect(screen.queryByTestId('ModelPicker.freeFilter')).toBeNull()
    const options = screen.getAllByTestId('ModelPicker.option')
    expect(options.map((o) => o.getAttribute('data-value')).sort()).toEqual([
      'claude-opus-4-7',
      'opencode/paid1'
    ])
  })
})

describe('EnginePicker', () => {
  it('offers every registered engine and invokes the selected engine', () => {
    const onSelectEngine = vi.fn()
    render(
      <EnginePicker selectedEngineId="claude" locked={false} onSelectEngine={onSelectEngine} />
    )

    fireEvent.click(screen.getByTestId('EnginePicker.trigger'))
    expect(
      screen.getAllByTestId('EnginePicker.option').map((option) => option.dataset.engine)
    ).toEqual(['claude', 'opencode', 'pi', 'antigravity'])
    const piOption = screen
      .getAllByTestId('EnginePicker.option')
      .find((option) => option.dataset.engine === 'pi')
    if (!piOption) throw new Error('Pi engine option not found')
    fireEvent.click(piOption)
    expect(onSelectEngine).toHaveBeenCalledWith('pi')
  })

  it('stays visible but disabled when the session engine is locked', () => {
    const onSelectEngine = vi.fn()
    render(<EnginePicker selectedEngineId="pi" locked onSelectEngine={onSelectEngine} />)

    const trigger = screen.getByTestId('EnginePicker.trigger')
    expect(trigger).toBeDisabled()
    expect(trigger).toHaveAttribute(
      'title',
      'Harness cannot change after session initialization or for historical sessions'
    )
    fireEvent.click(trigger)
    expect(screen.queryByTestId('EnginePicker.option')).toBeNull()
    expect(onSelectEngine).not.toHaveBeenCalled()
  })
})

describe('ModelPicker — field variant', () => {
  it('defaults to compact: the composer keeps its bare 8px caret', () => {
    render(
      <ModelPicker models={[claudeModel]} selectedModel={claudeModel} onSelectModel={vi.fn()} />
    )
    // The InputBox controls bar is out of scope for the settings row look —
    // guard it against accidental restyling.
    expect(screen.getByTestId('ModelPicker').getAttribute('data-variant')).toBe('compact')
    expect(screen.queryByTestId('ModelPicker.chevron')).toBeNull()
  })

  it('renders the SelectField look and the shared chevron when field', () => {
    render(
      <ModelPicker
        variant="field"
        models={[claudeModel]}
        selectedModel={claudeModel}
        onSelectModel={vi.fn()}
      />
    )
    expect(screen.getByTestId('ModelPicker').getAttribute('data-variant')).toBe('field')

    const trigger = screen.getByTestId('ModelPicker.trigger')
    // The tokens that make it read as one control with `SelectField`.
    for (const token of ['bg-bg-input', 'text-[12px]', 'items-center', 'justify-between']) {
      expect(trigger.className).toContain(token)
    }
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(screen.getByTestId('ModelPicker.chevron').getAttribute('data-open')).toBe('false')
  })

  it('flips the chevron while open and restores it on selection', () => {
    const onSelectModel = vi.fn()
    render(
      <ModelPicker
        variant="field"
        models={[claudeModel]}
        selectedModel={claudeModel}
        onSelectModel={onSelectModel}
      />
    )
    const trigger = screen.getByTestId('ModelPicker.trigger')

    openDropdown()
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    const chevron = screen.getByTestId('ModelPicker.chevron')
    expect(chevron.getAttribute('data-open')).toBe('true')
    expect(chevron.getAttribute('class')).toContain('rotate-180')

    fireEvent.click(optionByValue('claude-opus-4-7'))
    expect(onSelectModel).toHaveBeenCalledWith('claude-opus-4-7')
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(screen.getByTestId('ModelPicker.chevron').getAttribute('data-open')).toBe('false')
  })
})

describe('ModelPicker — menu placement', () => {
  it('places the FIELD menu as a fixed overlay so the group card cannot clip it', () => {
    render(
      <ModelPicker
        variant="field"
        placement="down"
        models={[claudeModel]}
        selectedModel={claudeModel}
        onSelectModel={vi.fn()}
      />
    )
    openDropdown()
    const list = menu()
    // Settings group cards are `overflow-hidden` (and the page scrolls, and a
    // sheet adds a third scroll body) — an absolute menu was clipped by all
    // three. See use-anchored-menu.
    expect(list.style.position).toBe('fixed')
    expect(list.className).not.toContain('absolute')
    expect(list.getAttribute('data-side')).toBe('down')
  })

  it('leaves the COMPACT composer menu exactly as it was', () => {
    render(
      <ModelPicker models={[claudeModel]} selectedModel={claudeModel} onSelectModel={vi.fn()} />
    )
    openDropdown()
    const list = menu()
    // The InputBox controls bar is clipped by nothing and is out of scope: it
    // keeps its absolute, 14rem list and never registers the hook's listeners.
    expect(list.style.position).toBe('')
    expect(list.className).toContain('absolute')
    expect(list.className).toContain('bottom-full')
    expect(list.className).toContain('w-56')
    expect(list.getAttribute('data-side')).toBeNull()
  })

  it('closes the FIELD menu on an outside scroll, which a fixed list cannot follow', () => {
    render(
      <ModelPicker
        variant="field"
        placement="down"
        models={[claudeModel]}
        selectedModel={claudeModel}
        onSelectModel={vi.fn()}
      />
    )
    openDropdown()
    fireEvent.scroll(document.body)
    expect(screen.queryByTestId('ModelPicker.option')).toBeNull()
  })

  it('keeps the COMPACT menu open on an outside scroll (no listener at all)', () => {
    render(
      <ModelPicker models={[claudeModel]} selectedModel={claudeModel} onSelectModel={vi.fn()} />
    )
    openDropdown()
    fireEvent.scroll(document.body)
    expect(screen.getAllByTestId('ModelPicker.option')).toHaveLength(1)
  })
})

describe('ModelPicker — pinned non-model rows', () => {
  it('pins emptyOption FIRST and trailingOption LAST, outside the Free filter', () => {
    const onSelectModel = vi.fn()
    render(
      <ModelPicker
        models={[zenFreeModel, zenPaidModel]}
        selectedModel={zenPaidModel}
        onSelectModel={onSelectModel}
        emptyOption={{ label: 'Default' }}
        trailingOption={{ value: '__custom__', label: 'Custom model ID...' }}
      />
    )
    fireEvent.click(screen.getByTestId('ModelPicker.trigger'))
    expect(screen.getAllByTestId('ModelPicker.option').map((o) => o.dataset.value)).toEqual([
      '',
      'opencode/free1',
      'opencode/paid1',
      '__custom__'
    ])

    // Neither pinned row is a model, so the Free filter must not hide them.
    fireEvent.click(screen.getByTestId('ModelPicker.freeFilter'))
    expect(screen.getAllByTestId('ModelPicker.option').map((o) => o.dataset.value)).toEqual([
      '',
      'opencode/free1',
      '__custom__'
    ])
  })

  it('passes the trailingOption value straight through to onSelectModel', () => {
    const onSelectModel = vi.fn()
    render(
      <ModelPicker
        models={[claudeModel]}
        selectedModel={claudeModel}
        onSelectModel={onSelectModel}
        trailingOption={{ value: '__custom__', label: 'Custom model ID...' }}
      />
    )
    fireEvent.click(screen.getByTestId('ModelPicker.trigger'))
    const custom = screen
      .getAllByTestId('ModelPicker.option')
      .find((o) => o.dataset.value === '__custom__')!
    fireEvent.click(custom)
    expect(onSelectModel).toHaveBeenCalledWith('__custom__')
    // …and the menu closes, like any other row.
    expect(screen.queryByTestId('ModelPicker.option')).toBeNull()
  })
})

describe('ModelPicker — Escape', () => {
  // A menu is a layer only while it is open (use-escape-layer). Before this the
  // picker ignored Escape entirely, so inside a settings sheet the press closed
  // the SHEET with the menu still on screen.
  it('closes an open FIELD menu and stops the key there', () => {
    const behind = vi.fn()
    document.addEventListener('keydown', behind)
    try {
      render(
        <ModelPicker
          variant="field"
          models={[claudeModel]}
          selectedModel={claudeModel}
          onSelectModel={vi.fn()}
        />
      )
      openDropdown()
      expect(__escapeLayerCount()).toBe(1)

      fireEvent.keyDown(document, { key: 'Escape' })
      expect(screen.queryByTestId('ModelPicker.option')).toBeNull()
      expect(screen.getByTestId('ModelPicker.trigger').getAttribute('aria-expanded')).toBe('false')
      // The layer stopped the event, so nothing behind the menu (a sheet, the
      // SettingsDialog's own bubble-phase listener) sees the press.
      expect(behind).not.toHaveBeenCalled()
      expect(__escapeLayerCount()).toBe(0)
    } finally {
      document.removeEventListener('keydown', behind)
    }
  })

  it('closes an open COMPACT menu too — a menu is a menu', () => {
    render(
      <ModelPicker models={[claudeModel]} selectedModel={claudeModel} onSelectModel={vi.fn()} />
    )
    openDropdown()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByTestId('ModelPicker.option')).toBeNull()
  })

  it('registers nothing while closed, and lets the key through', () => {
    // The composer binds Escape to "interrupt the run" and a settings page
    // holds a dozen pickers: a closed one must be completely invisible.
    const behind = vi.fn()
    document.addEventListener('keydown', behind)
    try {
      render(
        <ModelPicker models={[claudeModel]} selectedModel={claudeModel} onSelectModel={vi.fn()} />
      )
      expect(__escapeLayerCount()).toBe(0)
      fireEvent.keyDown(document, { key: 'Escape' })
      expect(behind).toHaveBeenCalledTimes(1)
    } finally {
      document.removeEventListener('keydown', behind)
    }
  })
})
