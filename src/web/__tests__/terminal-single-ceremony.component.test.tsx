/**
 * Layer 2: one act costs one ceremony.
 *
 * Two surfaces can ask for the same proof: the terminal panel's inline prompt and
 * the generic gate's modal. Each is covered on its own elsewhere; what only shows
 * with both mounted is that they ask TWICE. So this suite wires the real gate, the
 * real overlay, the real panel and the real toggle over a host that behaves like
 * `step-up-tier.ts`: acts are refused until a proof lands, and one proof arms them all.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { bootTestApp, type TestApp } from '@test/helpers/boot-test-app'
import { selectVisibleTerminalTabs, useSessionStore } from '@renderer/stores/session-store'
import { TerminalPanel } from '@renderer/components/terminal/TerminalPanel'
import { toggleTerminalPanel } from '@renderer/components/terminal/toggle-terminal'
import type { ClaudeAPI, TerminalAvailability } from '../../shared/types'
import type { RemoteConnection } from '../connection'
import { StepUpOverlay } from '../components/StepUpOverlay'
import { createStepUpGate, type StepUpGate } from '../step-up-gate'

interface SurfaceProps {
  onNewTab: () => Promise<void>
  readOnly?: boolean
}
let view: SurfaceProps | null = null
vi.mock('@renderer/components/terminal/TerminalPanel/View', () => ({
  TerminalPanelView: (props: SurfaceProps) => {
    view = props
    return <div data-testid="TerminalPanelView" />
  }
}))

const ROUTE = 'route-single-ceremony'
const CWD = '/d/repo'

describe('terminal step-up: one ceremony per act', () => {
  let app: TestApp
  let gate: StepUpGate
  /** The host's view of this connection. */
  let host: { granted: boolean; armedEver: boolean; allowed?: boolean }
  let ceremonies: ReturnType<typeof vi.fn>
  let spawn: ReturnType<typeof vi.fn<(cwd: string, index?: number) => Promise<string>>>

  beforeEach(async () => {
    view = null
    host = { granted: false, armedEver: false }
    app = await bootTestApp()
    gate = createStepUpGate()
    ceremonies = vi.fn(async () => {
      host = { granted: true, armedEver: true }
      return { ok: true }
    })
    spawn = vi.fn(async () => {
      if (!host.granted) throw new Error('needs-step-up')
      return 'term-1'
    })
    const api = window.api as unknown as Record<string, unknown>
    api.platform = 'web' as ClaudeAPI['platform']
    api.terminalAvailability = async (): Promise<TerminalAvailability> => ({
      allowed: host.allowed ?? true,
      granted: host.granted,
      needsStepUp: !host.granted,
      readsAllowed: host.armedEver,
      stepUp: null,
      passkey: true
    })
    api.terminalStepUpPasskey = ceremonies
    api.terminalPool = async () => []
    api.onTerminalDetached = () => () => {}
    api.createTerminal = (cwd: string, index?: number) =>
      gate.intercept('terminal:create', () => spawn(cwd, index))

    useSessionStore.getState().createNewSession(ROUTE, CWD)
    useSessionStore.setState({
      activeSessionId: ROUTE,
      terminalGroups: {},
      terminalPanelOpen: false
    })
  })

  afterEach(() => {
    cleanup()
    app.teardown()
    useSessionStore.setState({
      activeSessionId: null,
      sessions: {},
      terminalGroups: {},
      terminalPanelOpen: false
    })
  })

  /** `wide` is SessionView's desktop-width model: the panel stays mounted while closed. */
  function Client({ wide = false }: { wide?: boolean }): React.JSX.Element {
    const open = useSessionStore((s) => s.terminalPanelOpen)
    const connection = { passkeyAvailable: () => true } as unknown as RemoteConnection
    return (
      <>
        {wide ? (
          <div style={{ display: open ? 'contents' : 'none' }}>
            <TerminalPanel />
          </div>
        ) : (
          open && <TerminalPanel />
        )}
        <StepUpOverlay gate={gate} connection={connection} />
      </>
    )
  }

  const settle = (): Promise<void> =>
    act(async () => void (await new Promise((r) => setTimeout(r))))
  const tabIds = (): string[] =>
    selectVisibleTerminalTabs(useSessionStore.getState()).map((t) => t.id)

  it.each([
    ['phone', false],
    ['desktop-width', true]
  ])('%s: a locked terminal asks once, in the panel, then opens', async (_name, wide) => {
    render(<Client wide={wide} />)
    await settle()
    act(() => toggleTerminalPanel())
    await settle()

    expect(screen.getByTestId('TerminalStepUpPrompt')).toBeTruthy()
    expect(screen.queryByTestId('StepUpOverlay')).toBeNull()

    fireEvent.click(screen.getByTestId('TerminalStepUpPrompt.passkey'))
    await waitFor(() => expect(tabIds()).toEqual(['term-1']))

    expect(ceremonies).toHaveBeenCalledTimes(1)
    expect(spawn).toHaveBeenCalledExactlyOnceWith(CWD, 0)
    expect(screen.getByTestId('TerminalPanelView')).toBeTruthy()
    expect(screen.queryByTestId('TerminalStepUpPrompt')).toBeNull()
    expect(screen.queryByTestId('StepUpOverlay')).toBeNull()
  })

  it('opening a read-only terminal asks once, in the modal, and leaves it typeable', async () => {
    host = { granted: false, armedEver: true }
    render(<Client />)
    act(() => toggleTerminalPanel())
    await settle()

    // No wall to answer here, so the refused create is what asks.
    expect(screen.queryByTestId('TerminalStepUpPrompt')).toBeNull()
    fireEvent.click(screen.getByTestId('StepUpPrompt.passkey'))
    await waitFor(() => expect(tabIds()).toEqual(['term-1']))

    // Still read-only would hold the first keystroke back and ask again.
    await waitFor(() => expect(view!.readOnly).toBe(false))
    expect(ceremonies).toHaveBeenCalledTimes(1)
  })

  it('"+" on a read-only terminal leaves it typeable after the one ceremony', async () => {
    host = { granted: false, armedEver: true }
    useSessionStore.setState({ terminalPanelOpen: true })
    render(<Client />)
    await waitFor(() => expect(view?.readOnly).toBe(true))

    act(() => void view!.onNewTab())
    await settle()
    fireEvent.click(screen.getByTestId('StepUpPrompt.passkey'))

    await waitFor(() => expect(tabIds()).toEqual(['term-1']))
    await waitFor(() => expect(view!.readOnly).toBe(false))
    expect(ceremonies).toHaveBeenCalledTimes(1)
  })

  it("another surface's ceremony takes the panel's wall down too", async () => {
    useSessionStore.setState({ terminalPanelOpen: true })
    render(<Client />)
    await waitFor(() => expect(screen.getByTestId('TerminalStepUpPrompt')).toBeTruthy())

    act(() => void gate.request('git:commit'))
    fireEvent.click(await screen.findByTestId('StepUpPrompt.passkey'))

    await waitFor(() => expect(screen.getByTestId('TerminalPanelView')).toBeTruthy())
    expect(ceremonies).toHaveBeenCalledTimes(1)
  })

  it('dismissing the modal opens nothing and leaves the panel usable', async () => {
    host = { granted: false, armedEver: true }
    render(<Client />)
    act(() => toggleTerminalPanel())
    await settle()
    fireEvent.click(screen.getByTestId('StepUpPrompt.cancel'))
    await settle()

    expect(tabIds()).toEqual([])
    expect(ceremonies).not.toHaveBeenCalled()
    expect(screen.queryByTestId('StepUpOverlay')).toBeNull()
    expect(screen.getByTestId('TerminalPanelView')).toBeTruthy()
  })

  // The always-mounted panel took its answer long before the click.
  it.each([
    ['the socket came back unarmed', { granted: true, armedEver: true }],
    ['the owner has since allowed it', { granted: false, armedEver: false, allowed: false }]
  ])('a hidden panel re-asks when opened: %s', async (_name, before) => {
    host = before
    render(<Client wide />)
    await settle()
    host = { granted: false, armedEver: false }

    act(() => toggleTerminalPanel())
    await settle()
    expect(screen.queryByTestId('StepUpOverlay')).toBeNull()
    fireEvent.click(screen.getByTestId('TerminalStepUpPrompt.passkey'))

    await waitFor(() => expect(tabIds()).toEqual(['term-1']))
    expect(ceremonies).toHaveBeenCalledTimes(1)
  })

  it("the panel's own ceremony settles a modal that opened meanwhile", async () => {
    useSessionStore.setState({ terminalPanelOpen: true })
    render(<Client />)
    await waitFor(() => expect(screen.getByTestId('TerminalStepUpPrompt')).toBeTruthy())
    let verdict: boolean | undefined
    act(() => void gate.request('git:commit').then((v) => (verdict = v)))
    expect(screen.getByTestId('StepUpOverlay')).toBeTruthy()

    fireEvent.click(screen.getByTestId('TerminalStepUpPrompt.passkey'))

    await waitFor(() => expect(screen.queryByTestId('StepUpOverlay')).toBeNull())
    expect(verdict).toBe(true)
    expect(ceremonies).toHaveBeenCalledTimes(1)
  })

  it('open, close, open again in one breath still opens one tab', async () => {
    host = { granted: true, armedEver: true }
    render(<Client wide />)
    act(() => {
      toggleTerminalPanel()
      toggleTerminalPanel()
      toggleTerminalPanel()
    })
    await settle()
    expect(tabIds()).toEqual(['term-1'])
  })
})
