import { useSessionStore, normalizeCwd, selectAllTerminalTabs } from '../../stores/session-store'
import { sessionWorkdir } from '../../lib/session-workdir'
import { isNeedsStepUpError } from '../../../../shared/remote-protocol'
import { nextFreeSlot } from './pool-slot'
import { isTerminalWalled } from './terminal-availability'

/**
 * Does this keydown mean "toggle the terminal panel"?
 *
 * Two bindings, both live on every platform:
 *
 *  - Ctrl/Cmd+` — the original. Unreachable in a browser (macOS owns Cmd+`,
 *    Edge swallows Ctrl+`), which is why the TopBar button exists at all.
 *  - Alt+` — the escape hatch for exactly those hosts.
 *
 * The alt arm matches on `e.code`, NOT `e.key`: in most macOS layouts Option+`
 * is a DEAD KEY (it starts a grave-accent composition), so the keydown arrives
 * with `e.key === 'Dead'` while `e.code` still names the physical key. Matching
 * on `key` would make the new binding a no-op on precisely the platform whose
 * Cmd+` was stolen in the first place.
 */
export function isTerminalToggleShortcut(e: KeyboardEvent): boolean {
  const ctrlOrCmdBackquote = e.key === '`' && (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey
  const altBackquote = e.code === 'Backquote' && e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey
  return ctrlOrCmdBackquote || altBackquote
}

/**
 * Flip the bottom terminal panel open/closed, auto-creating the first tab for
 * the active session's workdir (its worktree, else its cwd) when opening into an empty group.
 *
 * Single source of truth for the affordance: SessionView's keydown handler (via
 * {@link isTerminalToggleShortcut}) and the TopBar button both call this, so the
 * two can never drift. The keybinding alone was unreachable on web (macOS eats
 * Cmd+`, Edge swallows Ctrl+`), which is why the button exists at all.
 *
 * The panel renders the remote gate / step-up prompt (TerminalPanel); see
 * {@link openFirstTerminal} for what that means for the first tab.
 */
export function toggleTerminalPanel(): void {
  const state = useSessionStore.getState()
  const willOpen = !state.terminalPanelOpen
  state.setTerminalPanelOpen(willOpen)
  if (willOpen) void openFirstTerminal()
}

/**
 * Open the active workdir's first terminal, if the panel is open and has none.
 *
 * On the web this asks the host first, and does nothing while the panel is showing
 * its own gate: a `terminal:create` sent then is refused, and the refusal opens the
 * generic step-up modal over the panel's inline prompt — two prompts for one proof.
 * The panel calls this again once its prompt is granted.
 */
export async function openFirstTerminal(): Promise<void> {
  const isWeb = window.api?.platform === 'web'
  if (isWeb) {
    try {
      if (isTerminalWalled(await window.api.terminalAvailability())) return
    } catch {
      return // The panel reads the same failure as "no terminal here".
    }
  }

  // Read AFTER the await: the panel may have closed, or the session changed.
  const state = useSessionStore.getState()
  if (!state.terminalPanelOpen) return
  // Only when there IS an active cwd. Without one (the welcome screen), the old
  // '.' fallback spawned a real PTY into group '.' that no view ever shows
  // (selectVisibleTerminalTabs bails on an empty cwd), i.e. an invisible orphan
  // shell. Opening the panel alone is right there: it renders its own
  // "Press + to open a terminal" empty state.
  const active = state.activeSessionId ? state.sessions[state.activeSessionId] : undefined
  const cwd = active ? sessionWorkdir(active) : undefined
  if (!cwd) return
  const tabs = state.terminalGroups[normalizeCwd(cwd)]?.tabs ?? []
  if (tabs.length > 0) return
  // Slot 0 of this cwd's pool: if another surface already has a shell open
  // here, this ATTACHES to it (history replays) instead of spawning a second.
  const index = nextFreeSlot(tabs)
  try {
    const terminalId = await window.api.createTerminal(cwd, index)
    // An open that raced this one resolved to the same pty: its tab is already here.
    if (selectAllTerminalTabs(useSessionStore.getState()).some((t) => t.id === terminalId)) return
    state.addTerminalTab({ id: terminalId, title: 'Terminal', cwd, poolIndex: index })
  } catch (err) {
    // The operator dismissed the modal: they know, and "+" is still there.
    if (isWeb && isNeedsStepUpError(err)) return
    throw err
  }
}
