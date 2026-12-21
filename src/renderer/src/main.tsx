import './assets/app.css'

import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { ErrorBoundary } from './components/ErrorBoundary'
import { hydrateConfigFromDisk } from './stores/session-store'
import { startReplica, hydrateReplica } from './stores/replica'
import { finishHydrate } from './lib/session-history-load'
import { startDesktopSync } from './sync/desktop-transport'
import { installVerifierHooks } from './utils/verifier-hooks'
import { restoreAfterRelaunch } from './lib/restore-state'
import { startProjectionAudit } from './utils/projection-audit'
import { installBackgroundMotionPause } from './lib/background-motion'

// Global error handlers — forward uncaught renderer errors to the main process log file
window.onerror = (message, source, lineno, colno, error): void => {
  const detail = error?.stack ?? `${message} at ${source}:${lineno}:${colno}`
  window.api.logError('window', detail)
}

window.onunhandledrejection = (event: PromiseRejectionEvent): void => {
  const reason = event.reason
  const detail = reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)
  window.api.logError('unhandledRejection', detail)
}

// SyncCore phase 4c: become client #1, with the shared reducer owning every
// replicated slice of the store.
//
// The replica's tap is installed BEFORE the transport, so no event can arrive
// unfolded; the transport is started before hydration so the port hand-off is in
// flight while the disk reads happen, and so the `message` listener exists well
// before main posts the port.
//
// Ordering against `hydrateConfigFromDisk`: both write app-level config through the
// replica, and both read the SAME source — canonical's copy was seeded from these
// very files at boot (`services/sync-seed.ts`) — so whichever lands second writes
// equal values. `hydrateReplica`'s catalog fallbacks are what keep a snapshot with
// no sessions (a cold desktop boot) from blanking what hydration filled in.
startReplica()
// The render-loss detector (F4). It observes the fold through the replica's
// post-apply seam and warns — once, at turn end, only when something is actually
// wrong — so an intermittent lost reply reports itself instead of needing to be
// caught live. Started next to the replica for the same reason the tap is: an
// audit that only starts with React would miss the first turn, which is exactly
// where the loss was seen.
startProjectionAudit()
let markFirstSync: () => void = () => {}
const firstSync = new Promise<void>((resolve) => (markFirstSync = resolve))
startDesktopSync((snapshot, isResync) => {
  // A snapshot does not always carry a transcript (ADR-087 §2); read what it left
  // out from disk now rather than waiting for a click that will never come.
  finishHydrate(hydrateReplica(snapshot, isResync))
  if (!isResync) markFirstSync()
})

// Real-app harness hooks — a no-op unless this launch opted in (see
// `src/shared/verifier-hooks.ts`). Installed after `startReplica()` so the handle
// can never hand out a canonical state whose fold has not been wired, and before
// render so a `page.evaluate` racing the first paint still finds it.
installVerifierHooks()

// Looping animations hold still while the window is in the background.
installBackgroundMotionPause()

// Hydrate persisted config from ~/.claude/ui/config.json, then render
const configHydrated = hydrateConfigFromDisk()
// After a relaunch: reopen the session this window had open and put its unsent
// drafts back (the record main kept beside the relaunch job; one-shot), once
// the first snapshot has landed and the config is read.
void Promise.all([firstSync, configHydrated.catch(() => {})]).then(() => restoreAfterRelaunch())
configHydrated.finally(() => {
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <ErrorBoundary>
        <App />
      </ErrorBoundary>
    </StrictMode>
  )
})
