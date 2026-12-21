/**
 * Looping animations pause while the window is in the background.
 *
 * Spinners, the sidebar's busy ripple and the "working" dots loop forever, and
 * each animated frame is one the OS compositor (macOS WindowServer) must draw,
 * whether or not anyone is looking at the window. Chromium already stops painting
 * a hidden or fully covered page; this also covers a window that is visible but
 * not focused (beside the editor, on a second display).
 *
 * The window counts as in front when its document is visible and has focus.
 * `document.hasFocus()` stays true while focus is inside a nested frame (a mockup
 * iframe, a plugin webview), so moving into one does not pause anything; the
 * `blur` and `visibilitychange` checks are deferred a task because focus has not
 * landed anywhere yet while those events run. Focus that returns straight into a
 * nested frame never fires the top window's `focus`, so a press anywhere in the
 * window re-checks too.
 *
 * Shared by the desktop renderer and the web client: a browser tab in the
 * background, or a browser window behind another app, is the same case. The
 * stylesheet does the pausing (`app.css`, `html[data-motion='paused']`).
 */

/** True when the window is in front: its document is visible and focused. */
export function isWindowInFront(doc: Document): boolean {
  return doc.visibilityState === 'visible' && doc.hasFocus()
}

/** Tracks the window's front/background state on `<html data-motion>`. Returns the uninstall. */
export function installBackgroundMotionPause(win: Window = window): () => void {
  const doc = win.document
  const update = (): void => {
    if (isWindowInFront(doc)) delete doc.documentElement.dataset.motion
    else doc.documentElement.dataset.motion = 'paused'
  }
  let pending: ReturnType<typeof setTimeout> | undefined
  const updateSoon = (): void => {
    clearTimeout(pending)
    pending = setTimeout(update, 0)
  }
  win.addEventListener('focus', update)
  win.addEventListener('blur', updateSoon)
  doc.addEventListener('visibilitychange', updateSoon)
  doc.addEventListener('pointerdown', update, true)
  update()
  return () => {
    clearTimeout(pending)
    win.removeEventListener('focus', update)
    win.removeEventListener('blur', updateSoon)
    doc.removeEventListener('visibilitychange', updateSoon)
    doc.removeEventListener('pointerdown', update, true)
    delete doc.documentElement.dataset.motion
  }
}
