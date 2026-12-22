/**
 * Draws a terminal on the GPU, through xterm's WebGL renderer.
 *
 * xterm's default renderer rebuilds DOM rows, which costs the main thread style and
 * layout on every frame of a full-screen app (`btop`, a busy TUI) and grows with the
 * grid. The WebGL one uploads cells instead. It is an enhancement only: without a
 * usable GPU, or when the browser takes the context away, the terminal is simply
 * back on the DOM renderer.
 *
 * A browser allows a page about 16 live WebGL contexts and every tab stays mounted
 * (ADR-002), so the caller attaches the tab on screen and detaches it when it is
 * hidden.
 */
import type { Terminal } from '@xterm/xterm'
import { WebglAddon } from '@xterm/addon-webgl'

/** The software rasterizers behind Chromium and Firefox (Linux Mesa, Windows WARP). */
const SOFTWARE_RENDERER = /swiftshader|llvmpipe|softpipe|basic render/i

/**
 * Whether WebGL2 runs on a real GPU. Without one (a VM, a remote desktop, a
 * blocklisted driver) a browser may draw it in software, which is slower than the DOM
 * renderer. Asked by name: Chromium grants SwiftShader contexts even under
 * `failIfMajorPerformanceCaveat`.
 */
function hasGpu(): boolean {
  const gl = document.createElement('canvas').getContext('webgl2')
  if (!gl) return false
  const unmasked = gl.getExtension('WEBGL_debug_renderer_info')?.UNMASKED_RENDERER_WEBGL
  const name = String(gl.getParameter(unmasked ?? gl.RENDERER))
  gl.getExtension('WEBGL_lose_context')?.loseContext()
  return !SOFTWARE_RENDERER.test(name)
}

/**
 * The `letterSpacing` that ROUNDS a cell's width to whole device pixels. The WebGL
 * renderer floors it, which squeezes the text: at 110% on a 1x display a 7.92px
 * cell became 7px, and with this it is 8px.
 */
export function roundingLetterSpacing(charWidth: number, dpr: number): 0 | 1 {
  return (charWidth * dpr) % 1 >= 0.5 ? 1 : 0
}

/** The advance width xterm measures for its cells, in CSS px. */
function charWidthOf(term: Terminal): number {
  const ctx = document.createElement('canvas').getContext('2d')
  if (!ctx) return 0
  ctx.font = `${term.options.fontSize}px ${term.options.fontFamily}`
  return ctx.measureText('W').width
}

/** Give back what the addon's own dispose leaves to the garbage collector. */
function releaseContexts(canvases: HTMLCanvasElement[]): void {
  // `getContext` returns the context a canvas has, and null for the 2d layers.
  for (const canvas of canvases)
    canvas.getContext('webgl2')?.getExtension('WEBGL_lose_context')?.loseContext()
}

export interface WebglHandle {
  /** The font size changed: round the new cells. The caller refits. */
  fontChanged(): void
  detach(): void
}

/**
 * Attach the WebGL renderer to an opened, visible terminal.
 *
 * `onCellsChanged` runs whenever the renderer, and with it the cell size, changed
 * outside the caller's control: attached, lost to the DOM renderer, or moved to a
 * display with another pixel ratio. The caller fits the grid again there.
 */
export function attachWebgl(
  term: Terminal,
  onCellsChanged: (renderer: 'webgl' | 'dom') => void
): WebglHandle {
  let addon: WebglAddon | null = null
  let canvases: HTMLCanvasElement[] = []
  let detached = false
  let resolution: MediaQueryList | null = null

  const roundCells = (): void => {
    if (!addon) return
    term.options.letterSpacing = roundingLetterSpacing(charWidthOf(term), window.devicePixelRatio)
  }

  /** `matchMedia` has no "ratio changed" query, only "is it still this one". */
  const watchResolution = (): void => {
    resolution = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`)
    resolution.addEventListener('change', onResolution, { once: true })
  }
  const onResolution = (): void => {
    watchResolution()
    // A frame later: xterm takes the new ratio from a query of its own.
    requestAnimationFrame(() => {
      if (!addon) return
      roundCells()
      onCellsChanged('webgl')
    })
  }

  /** Back to the DOM renderer, which xterm restores when the addon goes. */
  const drop = (): void => {
    resolution?.removeEventListener('change', onResolution)
    if (!addon) return
    addon.dispose()
    addon = null
    term.options.letterSpacing = 0
    releaseContexts(canvases)
  }

  const attach = (): void => {
    if (detached) return
    // xterm measured the cells when it opened, maybe in the fallback font, and only an
    // option that CHANGES makes it measure again.
    const family = term.options.fontFamily
    term.options.fontFamily = 'monospace'
    term.options.fontFamily = family

    const next = new WebglAddon()
    let failed = false
    try {
      term.loadAddon(next)
    } catch {
      failed = true // the DOM renderer never left
    }
    // Held here: an unmount takes them out of the document before `drop` runs.
    canvases = [...(term.element?.querySelectorAll('canvas') ?? [])]
    if (failed) {
      next.dispose()
      releaseContexts(canvases)
      for (const canvas of canvases) canvas.remove()
      return
    }
    addon = next
    next.onContextLoss(() => {
      drop()
      onCellsChanged('dom')
    })
    roundCells()
    watchResolution()
    onCellsChanged('webgl')
  }

  // The glyphs are rasterised once and cached, so both faces of the web font have to be
  // there first: the DOM renderer repaints when one arrives, this one would keep the
  // fallback's.
  if (hasGpu()) {
    const face = `${term.options.fontSize}px ${term.options.fontFamily}`
    void Promise.all([document.fonts.load(face), document.fonts.load(`bold ${face}`)]).then(
      attach,
      attach
    )
  }

  return {
    fontChanged: roundCells,
    detach: () => {
      detached = true
      drop()
    }
  }
}
