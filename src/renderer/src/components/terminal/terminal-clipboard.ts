/**
 * Ctrl+C and Ctrl+V as clipboard keys, on Windows and Linux.
 *
 * xterm encodes both as control bytes (`^C`, `^V`) and cancels the browser's own
 * action, so on a platform where they are THE clipboard keys, pasting typed a
 * `^V` and copying a selection interrupted the running command. macOS has Cmd+C
 * and Cmd+V, which xterm leaves alone, so there Ctrl keeps its terminal meaning.
 *
 *  - Ctrl+V: xterm ignores the key, the browser pastes, and xterm's own `paste`
 *    listener takes it from there. No clipboard permission is involved (the async
 *    clipboard API does not exist on a plain-http remote client), and the text
 *    still goes through `onData`, so bracketed paste and the ADR-054 read-only
 *    gate apply unchanged.
 *  - Ctrl+C with a selection: copy it and CLEAR it, without interrupting. The
 *    clear is what makes a second press the interrupt.
 *  - Ctrl+C without a selection: `^C`, untouched.
 */

/** What this needs of an xterm `Terminal`. */
export interface ClipboardTerminal {
  hasSelection(): boolean
  clearSelection(): void
  attachCustomKeyEventHandler(handler: (event: KeyboardEvent) => boolean): void
}

/**
 * Whether the keyboard in front of the user is an Apple one. It asks the browser
 * and not `window.api.platform`, which is `'web'` on a remote client.
 */
function isAppleClient(): boolean {
  return /^(Mac|iP)/.test(navigator.platform)
}

// `keyCode`, like xterm and Chromium's own shortcut table: it follows the layout
// (Dvorak) and still names the letter where `key` does not (Cyrillic).
const KEY_C = 67
const KEY_V = 86

/** Ctrl+<key> and nothing else. Ctrl+Alt is AltGr on Windows. */
function isPlainCtrl(e: KeyboardEvent, keyCode: number): boolean {
  return e.keyCode === keyCode && e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey
}

/** Install the bindings. xterm holds one custom key handler, and this is it. */
export function attachClipboardKeys(term: ClipboardTerminal): void {
  if (isAppleClient()) return

  /** The Ctrl+C being held down copied, so its auto-repeat must not interrupt. */
  let heldCopy = false

  // Returning false makes xterm ignore the event; the browser's default stands.
  term.attachCustomKeyEventHandler((e) => {
    if (isPlainCtrl(e, KEY_V)) return false
    if (e.type !== 'keydown' || !isPlainCtrl(e, KEY_C)) return true

    if (e.repeat && heldCopy) {
      e.preventDefault()
      return false
    }
    heldCopy = term.hasSelection()
    if (!heldCopy) return true

    e.preventDefault()
    // Synchronous, and fires the `copy` event xterm answers with its selection.
    // On a refusal the selection stays, so the highlight says nothing was copied.
    if (document.execCommand('copy')) term.clearSelection()
    return false
  })
}
