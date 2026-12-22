/**
 * A real XTermInstance in real Chromium, for the terminal's browser specs: a stub
 * host, a choice of renderer, and a terminal with something to scroll.
 */
import { afterEach, beforeEach, expect, vi } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import { page } from 'vitest/browser'
import { Terminal } from '@xterm/xterm'
import { DEFAULT_SETTINGS, useSessionStore } from '../../../stores/session-store'
import { ZoomFrame, settle } from '@test/helpers/mobile-layout'
import { XTermInstance } from '../XTermInstance'

/** The mounted instance's xterm. */
export let term: Terminal
/** Everything the terminal sent to its pty since the test began. */
export const written: string[] = []

export type Renderer = 'dom' | 'webgl'
let renderer: Renderer

const realApi = window.api
const getParameter = WebGL2RenderingContext.prototype.getParameter

/** Call once per spec file: a host, a window and the DOM renderer for every test. */
export function setupTerminalSpec(): void {
  beforeEach(async () => {
    await page.viewport(1000, 700)
    written.length = 0
    const unsubscribe = (): void => {}
    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        onTerminalData: () => unsubscribe,
        onTerminalResized: () => unsubscribe,
        attachTerminal: async () => ({ ok: true, cols: 80, rows: 24 }),
        detachTerminal: async () => {},
        resizeTerminal: () => {},
        writeTerminal: (_id: string, data: string) => written.push(data)
      }
    })
    const open = Terminal.prototype.open
    vi.spyOn(Terminal.prototype, 'open').mockImplementation(function (this: Terminal, parent) {
      // eslint-disable-next-line @typescript-eslint/no-this-alias
      term = this
      open.call(this, parent)
    })
    drawWith('dom')
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    Object.defineProperty(window, 'api', { value: realApi, configurable: true, writable: true })
  })
}

/**
 * Choose the renderer, whatever the machine has. Headless Chromium draws WebGL in
 * software, which the app refuses by name, so the name is what this answers.
 */
export function drawWith(next: Renderer): void {
  renderer = next
  vi.spyOn(WebGL2RenderingContext.prototype, 'getParameter').mockImplementation(function (
    this: WebGL2RenderingContext,
    name: number
  ) {
    const { UNMASKED_RENDERER_WEBGL } = this.getExtension('WEBGL_debug_renderer_info')!
    if (name !== UNMASKED_RENDERER_WEBGL) return getParameter.call(this, name)
    return renderer === 'webgl' ? 'A GPU' : 'ANGLE (Google, Vulkan (SwiftShader Device))'
  })
}

/** The attach is asynchronous (it waits for the font), and slow in software. */
export async function untilDrawnBy(expected: Renderer): Promise<void> {
  const host = term.element!.closest<HTMLElement>('[data-testid="XTermInstance"]')!
  await vi.waitFor(() => expect(host.dataset.renderer ?? 'dom').toBe(expected), { timeout: 5000 })
  await settle()
}

export function webglCanvases(): HTMLCanvasElement[] {
  return [...term.element!.querySelectorAll('canvas')].filter((c) => c.getContext('webgl2'))
}

export function setScale(scale: number): void {
  useSessionStore.setState({ settings: { ...DEFAULT_SETTINGS, uiFontScale: scale } })
}

export function App({
  scale,
  active = true
}: {
  scale: number
  active?: boolean
}): React.JSX.Element {
  return (
    <ZoomFrame scale={scale}>
      <div style={{ height: 500 / scale, display: active ? 'block' : 'none' }}>
        <XTermInstance terminalId="t1" isActive={active} />
      </div>
    </ZoomFrame>
  )
}

/** Mount at `scale` over 300 numbered lines, scrolled back to line 100. */
export async function mount(scale: number): Promise<ReturnType<typeof render>> {
  setScale(scale)
  const view = render(<App scale={scale} />)
  await settle()
  await untilDrawnBy(renderer)
  const lines = Array.from({ length: 300 }, (_, i) => `line${i} ${'abcdefghij'.repeat(5)}`)
  await new Promise<void>((done) => term.write(lines.join('\r\n'), done))
  term.scrollToLine(100)
  await settle()
  return view
}
