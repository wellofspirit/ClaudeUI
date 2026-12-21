/**
 * The opaque-window switch (macOS "Reduce transparency").
 *
 * The macOS window is normally `transparent` with `vibrancy`, and the desktop page
 * paints nothing behind itself so the frosted glass shows through. A transparent
 * window is not opaque to WindowServer: every frame the renderer produces is
 * blended with whatever lies behind the window. With "Reduce transparency" on,
 * macOS draws the vibrancy as a flat colour anyway, so that per-frame blending
 * buys nothing. Then the window is created opaque and the page paints its own
 * theme background instead.
 *
 * Decided once, at window creation: `transparent` cannot change on a live window,
 * so toggling the system setting applies at the next launch.
 *
 * Two processes need the answer, as with `verifier-hooks.ts`: MAIN decides from
 * `nativeTheme.prefersReducedTransparency` and forwards the switch to the preload
 * via `additionalArguments`; the PRELOAD marks `<html data-window="opaque">` so
 * the stylesheet paints the background (`app.css`, "Platform backgrounds").
 */

/** CLI switch main forwards to the preload when the window is opaque. */
export const OPAQUE_WINDOW_SWITCH = '--claudeui-opaque-window'

/**
 * Initial background of an opaque window, shown only until the page paints its
 * own (the window stays hidden until `ready-to-show`). The dark theme's
 * `--color-bg-primary`.
 */
export const OPAQUE_WINDOW_BACKGROUND = '#0d1117'

/** True when the macOS window should be created opaque. */
export function shouldUseOpaqueWindow(
  platform: string,
  prefersReducedTransparency: boolean
): boolean {
  return platform === 'darwin' && prefersReducedTransparency
}

/** True when this (preload) process was launched for an opaque window. */
export function opaqueWindowRequested(argv: readonly string[] = process.argv): boolean {
  return argv.includes(OPAQUE_WINDOW_SWITCH)
}
