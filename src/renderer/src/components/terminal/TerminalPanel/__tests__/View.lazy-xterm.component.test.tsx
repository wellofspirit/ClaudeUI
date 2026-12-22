/**
 * Layer 2: Component test for TerminalPanelView's lazy XTermInstance boundary.
 *
 * SessionView keeps the terminal panel container mounted at all times
 * (display:none preserves scrollback), so xterm.js can only stay out of the
 * eager App chunk if the code split sits at XTermInstance — it mounts once per
 * tab, and the tab count starts at zero.
 *
 * The `xtermLoaded` probe *is* the mock factory: vitest runs it on the first
 * import of '@xterm/xterm', so flipping a flag there records when xterm enters
 * the module graph. A static import in View.tsx would flip it during this
 * file's own import phase, failing the first assertion.
 *
 * The lazy boundary is module state twice over: `React.lazy` caches its resolved
 * chunk, and the mock factory runs once per module registry. So every test builds
 * a fresh registry (`vi.resetModules()`) and imports the View, React, Testing
 * Library and the harness from it together — otherwise whichever test ran first
 * would have already pulled xterm in for the rest.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type * as RTL from '@testing-library/react'
import type { TestApp } from '@test/helpers/boot-test-app'
import type { TerminalTab } from '../../../../../../shared/types'
import type { TerminalPanelViewProps } from '../View'

// vi.hoisted so the probe exists before the hoisted vi.mock factory closes over it
const { xtermLoaded } = vi.hoisted(() => ({ xtermLoaded: { current: false } }))

// Mock shapes mirror XTermInstance.component.test.ts — the wiring itself is
// covered there; here they only need to survive mount/unmount.
class MockTerm {
  cols = 80
  rows = 24
  options: Record<string, unknown> = {}
  write = vi.fn()
  focus = vi.fn()
  dispose = vi.fn()
  loadAddon = vi.fn()
  attachCustomKeyEventHandler = vi.fn()
  open = vi.fn()

  onData(): { dispose: () => void } {
    return { dispose: () => {} }
  }
}

class MockResizeObserver {
  observe(): void {}
  disconnect(): void {}
}

// Not a hoisted `vi.mock`: a mock factory's result is cached across
// `vi.resetModules()`, so the probe would only ever fire for the first test.
// `vi.doMock` in beforeEach re-registers the factory for each fresh registry.
const mockXterm = (): void => {
  vi.doMock('@xterm/xterm', () => {
    xtermLoaded.current = true
    return {
      Terminal: class {
        constructor() {
          return new MockTerm() as any
        }
      } as any
    }
  })
}

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit = vi.fn()
  } as any
}))

vi.mock('@xterm/xterm/css/xterm.css', () => ({}))

const TAB: TerminalTab = { id: 'term-1', title: 'Terminal', cwd: '/d/repo' }

/**
 * The lazy chunk resolves through a fresh module registry, so its first import transforms
 * XTermInstance and its imports on demand. Under a full parallel suite that alone passed
 * `waitFor`'s 1 s default; what is asserted is that it mounts, not how fast.
 */
const LAZY_CHUNK_WAIT = { timeout: 10_000 }

function viewProps(tabs: TerminalTab[], activeId: string | null): TerminalPanelViewProps {
  return {
    style: {},
    visibleTabs: tabs,
    allTabs: tabs,
    activeId,
    onSelectTab: () => {},
    onCloseTab: () => {},
    onNewTab: () => {},
    onClosePanel: () => {},
    nextSlot: tabs.length,
    nextSlotRunning: false
  }
}

describe('TerminalPanelView — lazy XTermInstance', () => {
  let app: TestApp
  let rtl: typeof RTL
  let TerminalPanelView: typeof import('../View').TerminalPanelView

  beforeEach(async () => {
    vi.resetModules()
    xtermLoaded.current = false
    mockXterm()
    // One registry for everything the test renders with (see the header).
    rtl = await import('@testing-library/react')
    const { bootTestApp } = await import('@test/helpers/boot-test-app')
    ;({ TerminalPanelView } = await import('../View'))
    app = await bootTestApp()
    ;(global as any).ResizeObserver = MockResizeObserver
    // requestAnimationFrame fires synchronously in jsdom
    ;(global as any).requestAnimationFrame = (cb: FrameRequestCallback) => {
      cb(0)
      return 0
    }
    app.bridge.ipcMain.handle('terminal:write', async () => {})
    app.bridge.ipcMain.handle('terminal:resize', async () => {})
  })

  afterEach(() => {
    rtl.cleanup()
    app.teardown()
  })

  it('renders the empty state with zero tabs without pulling xterm into the graph', async () => {
    // A static import in View.tsx would already have run the mock factory.
    expect(xtermLoaded.current).toBe(false)

    rtl.render(<TerminalPanelView {...viewProps([], null)} />)

    expect(rtl.screen.getByTestId('TerminalPanel')).toBeInTheDocument()
    expect(rtl.screen.getByText(/to open a terminal/)).toBeInTheDocument()

    // Give any in-flight dynamic import a turn to land; nothing should request it.
    await rtl.act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(xtermLoaded.current).toBe(false)
    expect(rtl.screen.queryByTestId('XTermInstance')).toBeNull()
  })

  it('suspends then mounts the terminal once the first tab exists', async () => {
    expect(xtermLoaded.current).toBe(false)

    rtl.render(<TerminalPanelView {...viewProps([TAB], TAB.id)} />)

    // First paint is the Suspense fallback: the chunk is still in flight.
    expect(rtl.screen.getByText('Loading terminal…')).toBeInTheDocument()
    expect(rtl.screen.queryByTestId('XTermInstance')).toBeNull()

    await rtl.waitFor(
      () => expect(rtl.screen.getByTestId('XTermInstance')).toBeInTheDocument(),
      LAZY_CHUNK_WAIT
    )

    expect(xtermLoaded.current).toBe(true)
    expect(rtl.screen.queryByText('Loading terminal…')).toBeNull()
  })

  it('has NO pan wrapper — the desktop still fits both axes (ADR-060)', async () => {
    // The mirrored-grid regime is the phone's alone. A pan container here would
    // mean the desktop had stopped fitting its width to the panel, which is the
    // behavior every other surface's shell is sized from.
    rtl.render(<TerminalPanelView {...viewProps([TAB], TAB.id)} />)
    await rtl.waitFor(
      () => expect(rtl.screen.getByTestId('XTermInstance')).toBeInTheDocument(),
      LAZY_CHUNK_WAIT
    )
    expect(rtl.screen.queryByTestId('XTermInstance.panWrapper')).toBeNull()
  })
})
