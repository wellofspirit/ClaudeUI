/**
 * The Electron-free service graph — everything the app is, minus a host
 * (S3 stage 1b).
 *
 * ## What moved, and what did not
 *
 * This is `bootCore()`'s body. `src/main/boot-core.ts` used to construct the
 * whole graph AND wire `ipcMain`; it now wires only the host-shaped seams (the
 * desktop transport binder, the `HostAuth`/`HostMockup`/`HostPicker`/packaged
 * adapters, and the ten raw `remote:*` `ipcMain.handle` calls) and delegates
 * everything else here. `src/server/main.ts` wires its own adapters and calls
 * the same function. One service graph, two hosts.
 *
 * **The ORDER of this function is its contract.** The S3 kickoff proposed
 * splitting each registrar into a construction half and a registration half;
 * that is impossible here because the two are interleaved — `registerSessionIpc`
 * builds the manager, registers ~100 channels, then starts the git-watch
 * fan-out, the projects/config watchers, the canonical seed and the usage
 * poller, then registers nine more. Nothing below may be reordered, and the
 * whole point of moving the registrars WHOLE (rather than splitting them) is
 * that nothing had to be.
 *
 * ## The one hook, and why it exists
 *
 * `afterSessionGraph` fires at exactly one point: after the session manager and
 * the cross-engine wiring exist, and before `credentialSync.start()`. The
 * desktop uses it for the three steps that are genuinely its own —
 * `setLiveSessionCanceller`, `accountManager.init(null)` and
 * `claudeAuthProvider.init(null)` — and the ordering comment those carried is
 * why this is a hook rather than three more options: the canceller MUST be
 * registered before the two `init`s, since either can reach `persistAndApply` on
 * its first load. A caller that gets to choose the order would be a caller that
 * can get it wrong.
 */

import { registerSessionIpc } from '../ipc/session.ipc'
import { registerTerminalIpc } from '../ipc/terminal.ipc'
import { registerAutomationIpc } from '../ipc/automation.ipc'
import { registerWebauthnIpc } from '../ipc/webauthn.ipc'
import { registerAuthcfgIpc } from '../ipc/authcfg.ipc'
import { registerRemoteViewIpc } from '../ipc/remote-view-commands'
import { registerAppRelaunchIpc } from '../ipc/app-relaunch-commands'
import { registerIdeIpc } from '../ipc/ide-commands'
import { registerRemoteHandlers } from '../ipc/remote-handlers'
import { RemoteServer } from '../services/remote-server'
import { RemoteDispatcher } from '../services/remote-dispatcher'
import { TailscaleManager } from '../services/tailscale-manager'
import { terminalService } from '../services/terminal-service'
import { vscodeWebService, type VscodeWebService } from '../services/vscode-web-service'
import { hostConnection } from '../ipc/command-registry'
import { opencodeServerManager } from '../opencode/OpencodeServerManager'
import { agyAuxHost } from '../antigravity/agy-aux'
import { agySignIn } from '../antigravity/agy-sign-in'
import { sweepStaleAgyCleanHomes } from '../antigravity/agy-conversations-cli'
import { agyHarnessChanged, startAgyAccountEvents } from '../antigravity/agy-events'
import { onOpencodeConfigWritten } from '../opencode/opencode-config'
import { scheduleOpencodeConfigReload } from '../opencode/opencode-config-reload'
import { crossEngineDispatcher } from '../services/cross-engine-dispatcher'
import { credentialSync } from '../auth/vault/CredentialSync'
import { fedTokenHistory } from '../auth/vault/fed-token-history'
import { opencodeCredentialStore } from '../opencode/opencode-credentials'
import { fileSlotMemory } from '../opencode/credential-store'
import { setOpencodeAuthHooks } from '../opencode/opencode-auth-hooks'
import { OPENCODE_CHATGPT_VENDOR_ID } from '../auth/vault/CredentialSync'
import { usageHubClient } from '../services/usage-hub/client'
import { CHATGPT_PROVIDER_ID } from '../auth/auth-providers'
import { addHostObserver, emitEvent, syncCore } from '../services/sync-host'
import { makeDispatchParentLookup } from '../services/dispatch-parent-lookup'
import { deliverDispatchResult, watchDispatchResultFlush } from '../services/dispatch-result-flush'
import { sharedProviderService } from '../shared-providers'
import { claimedOpencodeIds } from '../shared-providers/opencode-claims'
import { logger } from '../services/logger'
import { loadPersistedPrices, refreshPricesIfStale } from '../services/opencode-pricing'
import { usageFetcher } from '../services/usage-fetcher'
import { claudeHostTokenKeeper } from '../services/claude-host-token'
import { migrateClaudeSandboxToSettingsFile } from '../services/claude-sandbox-settings'
import { startDetectionScheduler } from '../harness/detect/scheduler'
import { collectHarnessGarbage } from '../harness/install/gc'
import { startHarnessUpdater } from '../harness/install/updater'
import { startClaudeBootInstall } from '../harness/install/claude-boot-install'
import { evaluateUpgradePrompt, startHarnessEvents } from '../ipc/harness-commands'
import { startVoicePackEvents } from '../ipc/voice-pack-commands'
import { startAppUpdateEvents } from '../ipc/app-update-commands'
import { appUpdater } from '../services/app-update'
import { sweepVoicePackStore } from '../voice/pack-installer'
import { harnessWritable } from '../harness/resolve'
import { watchHarnessArrivals } from '../harness/arrivals'
import { startCatalogInvalidation } from '../harness/catalog-invalidation'
import { invalidatePiModelCache, onPiCatalogRecovered } from '../pi/model-discovery'
import { invalidateOpencodeModelCache } from '../opencode/model-discovery'
import { createHostAnchor, type HostAnchor } from './host-anchor'
import { createCoreStop, type CoreStop } from './core-stop'
import { mediaJobs } from '../services/media-jobs'
import { resolveAdditionalDirectories } from '../services/additional-directories'
import { appSetting } from '../services/app-settings'
import { mergedClaudeRulesFor } from '../pi/permission-engine'
import { resolveMediaGeneration } from '../../shared/media-generation'
import { serviceSession } from '../services/service-session'
import { localVoiceServer } from '../voice/local-voice-server'
import type { CommandConnection } from '../ipc/command-registry'
import type { HostNotifier } from '../host'
import type { AuthCommandDeps } from '../ipc/auth-commands'
import type { AutomationManager } from '../services/automation-manager'
import type { SessionManager } from '../services/session-manager'

/**
 * How the boot's remote-server start attempt ended: `listening` (bound),
 * `failed` (the start rejected: a port in use, a bind refused), or `not-started`
 * (remote access disabled, no autostart, or autostart not configured).
 */
export type RemoteStartOutcome = 'listening' | 'failed' | 'not-started'

/** What core hands back so a host layer can attach to it. */
export interface CoreServices {
  sessionManager: SessionManager
  remoteServer: RemoteServer
  remoteDispatcher: RemoteDispatcher
  tailscaleManager: TailscaleManager
  automationManager: AutomationManager
  /**
   * The remote-IDE service (ADR-064). Handed back so a host layer can reach it
   * for teardown or diagnostics; its lifetime is otherwise the remote server's —
   * `RemoteServer.stop()` calls `stop()` on it, which is the app-shutdown path
   * on both hosts.
   */
  vscodeWebService: VscodeWebService
  /** Remote-server administration (start/stop/config/password/tailscale). */
  hostAnchor: HostAnchor
  /**
   * Settles when the boot's remote start attempt has (never rejects). A
   * relaunched host's health record waits for it, so a restart driven from a
   * phone comes back reachable (design review ruling 4).
   */
  remoteStartSettled: Promise<RemoteStartOutcome>
  /** Drop the dispatcher's rekey subscription. Idempotent; `stop` already calls it. */
  releaseDispatchParents: () => void
  /** The host-neutral shutdown: `prepareStop` while services live, then the sync `stop`. */
  prepareStop: CoreStop['prepareStop']
  stop: CoreStop['stop']
}

export interface CoreServicesOptions {
  /**
   * Remote-access kill switch for SECONDARY instances (the Playwright verifier,
   * evals). The listener owns machine-global state — a pinned TCP port and the
   * host's `tailscale serve` config — so a harness instance must never
   * reconcile, autostart or force-reserve.
   */
  remoteAccessDisabled: boolean
  /**
   * The desktop-auth capabilities the `auth:*` / `account:*` / `vendor-auth:*`
   * family needs. Injected because that subsystem stays in `src/main` (it opens
   * the OAuth browser), so the Electron-free registrars must never import it.
   */
  authDeps: AuthCommandDeps
  /** Native OS notifications for automation runs. Omitted headless. */
  notifier?: HostNotifier
  /**
   * Run the serve-record reconciliation + configured autostart (ADR-042).
   *
   * The desktop passes `true`: autostart is a user setting and the reconcile
   * must happen on every launch to clear a leaked `tailscale serve` entry.
   * `claudeui-server` passes `false` and starts the listener itself, from its
   * CLI arguments — a server whose entire purpose is to listen must not have
   * that decision made for it by a persisted checkbox.
   */
  autostart: boolean
  /**
   * WHICH host surface this process is, for the host anchor's audit rows.
   *
   * Both values carry `method: 'host'` — the anchor is the host's own surface in
   * either deployment — so this selects the row's LABEL. The desktop takes the
   * default (`desktop-renderer`); `claudeui-server` passes
   * `hostConnection('server-console')`, because a headless box has no renderer and
   * a row naming one would misattribute.
   */
  hostActor?: CommandConnection
  /** See the module header — fires between the session graph and credential sync. */
  afterSessionGraph?: (manager: SessionManager) => void
}

/**
 * Construct the window-independent service graph and register every command.
 * Call ONCE per process.
 */
export function startCoreServices(options: CoreServicesOptions): CoreServices {
  const { remoteAccessDisabled, authDeps, notifier, autostart, hostActor, afterSessionGraph } =
    options

  // Prices BEFORE sessions: `equivalentCostUsd` must resolve non-built-in
  // models from the first recalc, on every host. No network here: this reads
  // the persisted ~/.claude/ui/opencode-prices.json if present. The daily top-up
  // from models.dev (ADR-071 §5) runs in the background, never throws, and
  // leaves the loaded prices in place if the fetch fails. This used to live in
  // the desktop's main only, so the headless server priced nothing it had not
  // built in (metering S2d).
  loadPersistedPrices()
  void refreshPricesIfStale()

  // The multi-account token keeper, BEFORE anything can spawn cli.js. With
  // multi-account on, a spawn reads the active account's token through it and
  // refuses when it is not published (sdk/host-token.ts); it follows the active
  // dir itself (`onSecurestorageEnvChange`), so it is idle in single-account
  // mode. It reads no identity and subscribes before the boot-time apply, which
  // is what arms it for the first account.
  claudeHostTokenKeeper.start()

  // The Claude sandbox moves into Claude Code's settings file BEFORE the session graph (whose
  // seed reads it) and before anything can spawn (a spawn reads it). Synchronous, never throws.
  migrateClaudeSandboxToSettingsFile()

  // Sessions, config, git, usage, the canonical seeds and the file watchers.
  // Takes no window since 4d — see registerSessionIpc's doc comment.
  const sessionManager = registerSessionIpc(authDeps)

  // Cross-engine dispatch (ADR-033 M2, opencode → Claude): thread the
  // caller-session lookup + dispatch function into OpencodeServerManager
  // from HERE rather than importing sessionManager/crossEngineDispatcher
  // inside opencode-hosted-tools.ts or OpencodeServerManager.ts directly —
  // either import would form a require-cycle (see the cycle note on
  // CallerSessionLookup in opencode-hosted-tools.ts). This module sits above
  // both cycles, so it's the one safe place to close the loop.
  opencodeServerManager.setCallerSessionLookup((sessionId) => {
    const session = sessionManager.get(sessionId)
    if (!session || session.engineId !== 'opencode') return undefined
    return {
      cwd: session.cwd,
      // A getter: the session moves after this handle is built.
      get workingDirectory() {
        return session.workingDirectory ?? session.cwd
      },
      // Both read the LIVE session on every call (ADR-088): a target follows
      // the caller's mode switches and the judge reads its current transcript.
      getAutonomyMode: () => session.getAutonomyMode?.() ?? 'default',
      getMessages: () => session.getMessages(),
      getQueuedUserTurns: () => session.queuedUserTurns?.() ?? [],
      ...(session.blockedCalls ? { blockedCalls: session.blockedCalls } : {}),
      emit: (channel, data) => session.emit(channel, data),
      addDispatchedCost: (engineId, modelId, costUsd) =>
        session.addDispatchedCost(engineId, modelId, costUsd),
      // The worktree tools (worktree parity D7) act on the live opencode session itself.
      ...(session.enterWorktree ? { enterWorktree: (input) => session.enterWorktree!(input) } : {}),
      ...(session.exitWorktree ? { exitWorktree: () => session.exitWorktree!() } : {})
    }
  })
  opencodeServerManager.setDispatchAgent((req, ctx) => crossEngineDispatcher.dispatch(req, ctx))
  opencodeServerManager.setHandBack((sessionId, report, callId) =>
    crossEngineDispatcher.handBackFromOpencode(sessionId, report, callId)
  )
  // A dispatch target's own opencode session may message its dispatcher (ADR-105 §4).
  opencodeServerManager.setXAgentCaller((sessionId) =>
    crossEngineDispatcher.xAgentCallerFromOpencode(sessionId)
  )
  // The hosted media tools (generate_image / generate_video) start jobs on the job service.
  opencodeServerManager.setMediaStart((args) => mediaJobs.start(args))
  // A dispatch run outlives the call that launched it, so it reaches its dispatching
  // session through the manager and canonical state at each read, never through the
  // launching call's closures; its parent id follows re-keys.
  // A held X-Agent result is flushed when its parent's engine is up and idle again
  // (dispatch-result-flush.ts); a hold arms that edge for the parent.
  const dispatchFlush = watchDispatchResultFlush(sessionManager, addHostObserver)
  const releaseDispatchRekeys = crossEngineDispatcher.configureParents(
    makeDispatchParentLookup({
      getSession: (id) => sessionManager.get(id),
      emitEvent,
      canonical: (id) => {
        const held = syncCore.getCanonicalState().sessions[id]
        return held
          ? { messages: held.messages, cwd: held.cwd, engineId: held.status.engineId }
          : undefined
      },
      // An X-Agent's end goes into its parent's inbox like any non-user item, with its own
      // origin (wakes the parent, outside ADR-104's budget, its own cap).
      deliverResult: (parentId, item) =>
        deliverDispatchResult(sessionManager, dispatchFlush, parentId, item)
    }),
    (observer) => syncCore.onRekey(observer),
    // Its parent's disconnect (re-raise the cards it cleared) and deletion (end it).
    (observer) => addHostObserver(observer)
  )
  // ClaudeUI-hosted image/video jobs outlive the call that started them: they reach their session through
  // the manager and canonical state at each use (durable id, followed through re-keys), and end only when
  // the session is removed (Disconnect, close, delete), never when its object is replaced.
  mediaJobs.configure({
    emit: emitEvent,
    deliver: (sessionId, item) =>
      deliverDispatchResult(sessionManager, dispatchFlush, sessionId, item),
    session: (sessionId) => sessionManager.get(sessionId),
    pathContext: (sessionId, cwd) => ({
      cwd,
      worktree: syncCore.getCanonicalState().worktreeInfoMap[sessionId] ?? null,
      additionalDirectories: resolveAdditionalDirectories(
        mergedClaudeRulesFor(cwd).additionalDirectories,
        cwd
      )
    }),
    settings: () => resolveMediaGeneration(appSetting('mediaGeneration'))
  })
  const releaseMediaRekeys = syncCore.onRekey((oldId, newId) => mediaJobs.rekey(oldId, newId))
  const releaseMediaRemovals = addHostObserver((channel, args) => {
    if (channel === 'session:removed' && typeof args[0] === 'string') {
      mediaJobs.onSessionRemoved(args[0])
    }
  })
  const stopMediaJobs = {
    stop: (): void => {
      releaseMediaRekeys()
      releaseMediaRemovals()
      mediaJobs.shutdown()
    }
  }
  const releaseDispatchParents = (): void => {
    releaseDispatchRekeys()
    dispatchFlush.stop()
  }
  // ClaudeUI's opencode config writes (settings, raw editor, providers, tools,
  // agent files) reload the running servers' locations (ADR-097 S8).
  onOpencodeConfigWritten((reason) => void scheduleOpencodeConfigReload(reason))

  // The host's own post-session wiring — see the module header for why this is
  // one ordered hook rather than several options.
  afterSessionGraph?.(sessionManager)

  // THE USAGE POLL STARTS HERE, AND NOT ONE LINE EARLIER.
  //
  // It used to run inside `registerSessionIpc`, which is ~25 lines above — and
  // the hook that just returned is where the desktop runs `accountManager
  // .init()`, hence `applyActive()`, hence `setSecurestorageEnv({ dir })`. So
  // the poll was starting BEFORE the app knew which credential directory was
  // active, and two things followed (S2e round 2):
  //
  //  - the first `trackActiveAccount()` saw no dir, took the single-account
  //    path, and settled the one-shot identity repair as done before it ran;
  //  - the account-switch listener `startPolling` subscribes was already
  //    attached when the boot-time apply fired, so every launch spent a second
  //    pointless `fetch()` on a "switch" that was just the app starting.
  //
  // The contract, for anything added here later: nothing may resolve an account
  // IDENTITY, or subscribe to the switch that changes it, before this line.
  // `applySettings` sets the interval (from `registerSessionIpc`) — it only
  // configures the timer; the poll starts here. A host that wires no hook (the
  // headless `claudeui-server`) reaches this line just the same.
  usageFetcher.startPolling()

  credentialSync.configure({
    // A stored ChatGPT credential -> the ONE resolution signal (ADR-070 §2),
    // replicated so a sign-in taken here clears the owed sign-in on every other
    // client too. Wired here because `CredentialSync` must not import
    // `sync-host` (its unit tests mock almost nothing and would pull in the
    // whole service graph), and both hosts need it.
    //
    // The account id rides along so the fan-out is narrowed to the credential
    // that was actually stored: it is the vault key, so adding account B leaves
    // the sessions broken on account A owing their sign-in.
    onCredentialStored: (accountId) =>
      emitEvent('provider:auth-resolved', [
        { providerId: CHATGPT_PROVIDER_ID, ...(accountId ? { accountId } : {}) }
      ]),
    // ChatGPT signed in or out: opencode's media tools are offered on a usable source, so its live
    // sessions re-apply their ruleset (Claude and pi read the offer at their next spawn).
    onSignInChanged: () => sessionManager.notifyMediaSettingsChanged(),
    // Nothing is fed into a harness that does not run, and a removal from one
    // is a direct file edit (ADR-082 §8, S7d); the arrival wiring below catches
    // it up. Here, not in the desktop registrar, so the headless server
    // honours it too.
    harnessRuns: harnessWritable,
    // Which ChatGPT tokens ClaudeUI put into each engine, so a disconnect takes
    // out a stale copy of its own too (ADR-082 §8, S7e). The file, here, for
    // both hosts; the class defaults to memory so its tests touch no home.
    fedTokens: fedTokenHistory()
  })

  // An API key stored in or removed from the vault -> a payload-free nudge, so
  // the Usage Analytics tab learns whether it has an OpenRouter tab (the service
  // stays free of the sync layer, like the CredentialSync hooks above).
  sharedProviderService.configure({
    onApiKeyChanged: () => {
      emitEvent('provider:credentials-changed', [])
      // An OpenAI or OpenRouter key came or went: the media offer follows it (see `onSignInChanged`).
      sessionManager.notifyMediaSettingsChanged()
    }
  })

  // opencode 2.x credentials (ADR-097 §5). ClaudeUI's record of the slots it
  // holds in opencode's credential table — the file, here, for both hosts (the
  // store defaults to memory so its tests touch no home). Then the session's
  // two meeting points with the vault: the pre-turn gate and the recovery
  // after a `provider.auth` turn, for opencode's ChatGPT integration only.
  opencodeCredentialStore.configure({
    memory: fileSlotMemory(),
    // Copy recognition lives in the store, so no vend or removal bypasses it.
    isClaudeuiToken: (refresh) => credentialSync.isClaudeuiRefreshToken(refresh),
    // An explicit Remove of an integration (every row, the user's included) is
    // refused while an enabled shared route delivers it — asked inside the
    // store's lease, so a route enabled mid-removal is still caught.
    claimedBySharedRoute: (integrationID) => claimedOpencodeIds().has(integrationID)
  })
  setOpencodeAuthHooks({
    beforeTurn: async (providerID) =>
      providerID === OPENCODE_CHATGPT_VENDOR_ID ? credentialSync.opencodeTurnGate() : null,
    authFailed: (providerID) => {
      if (providerID === OPENCODE_CHATGPT_VENDOR_ID) void credentialSync.opencodeAuthFailed()
    }
  })

  // THE USAGE HUB (ADR-072 §7), after the credential wiring and not before it.
  //
  // Its first pass pushes limit READINGS, and a reading is filed under the
  // account key `credentialSync` resolves — so starting it above this line would
  // let the first push go out under whatever identity the vault had not yet
  // reconciled. It is also the last of the three background loops to start, for
  // the same reason `usageFetcher.startPolling()` is where it is: nothing here
  // may resolve an account identity before that line.
  //
  // `start()` is a no-op when no hub is configured, which is every machine until
  // someone pastes a URL and a token into Settings. It reads the `enabled` flag
  // out of the database itself rather than taking it as an option, so the one
  // answer serves both hosts and a `usage-hub:configure` can re-arm it in place.
  usageHubClient.start()

  // A harness install, uninstall, selection change or update replaces the
  // binary pi's, opencode's and Antigravity's model discovery asked, so their catalogs go
  // with it (`harness/catalog-invalidation.ts`). Before the events below, so main has
  // already dropped them when the renderer is nudged to read models again.
  startCatalogInvalidation({
    pi: invalidatePiModelCache,
    opencode: invalidateOpencodeModelCache,
    antigravity: agyHarnessChanged
  })

  // Antigravity's history reader (S6.0): one auxiliary `agy acp`, spawned on demand for the
  // session list, cold loads and probes. Started here, beside the other harness-change
  // subscribers, so an install or update of agy ends its process at once; stopped by core stop.
  agyAuxHost.start()
  // A delete's private HOME links to the whole agy store; one a crash left behind goes now
  // (ADR-025, Antigravity). Fire and forget: it never throws and touches nothing else.
  void sweepStaleAgyCleanHomes()

  // The Installed page and every engine-installed gate follow harnesses live:
  // each resolver invalidation goes out as `harness:changed { id }`, and each
  // install's progress as `harness:install-progress`, to the desktop renderer
  // and every remote client alike. Before the scheduler, so its first run's
  // invalidations are not missed.
  startHarnessEvents(emitEvent)

  // The speech pack's install progress and state (ADR-101 §6), to the desktop
  // renderer and every remote client alike: a phone shows the download the
  // desktop started. App-lifetime, like the harness events above.
  startVoicePackEvents(emitEvent)

  // ClaudeUI's own updates (auto-update design §3): the view's changes go out as
  // the payload-free `app-update:changed`, then the updater starts. After the
  // canonical seed (`registerSessionIpc`), so it reads the saved channel and
  // mode; it does nothing on a host that wired no `AppUpdateHost` seam, and its
  // first check waits 30 s, off boot's critical path.
  startAppUpdateEvents(emitEvent)
  appUpdater.start()

  // pi's model catalog came back after some client was answered a degraded
  // empty one (a failed probe at boot, its backoff, invalidations overtaking
  // it): no client asks again on its own, so the composer would keep showing a
  // raw model value. Tell every client, desktop and remote, to reload models.
  // Here, beside the harness events, so model-discovery stays transport-free
  // and both hosts get it. App-lifetime, like the subscriptions above.
  onPiCatalogRecovered(() => {
    try {
      emitEvent('engine:models-changed', [{ engineId: 'pi' }])
    } catch {
      // No subscriber can take it (shutdown): the next models read is the truth.
    }
  })

  // Antigravity's catalog filled or changed (every client reloads its models), and agy signed in
  // again after it said signed out (`provider:auth-resolved`, ADR-070 §2; the catalog is asked
  // again). `antigravity/agy-events.ts`; app-lifetime, like the pi subscription above.
  startAgyAccountEvents(emitEvent)

  // Claude Code is not bundled (ADR-127): when the copy its selection asks for
  // is missing (a fresh profile, or an app update moved the Tested pin), fetch
  // it now, in the background, without waiting for detection. Once per boot;
  // off under `CLAUDEUI_DISABLE_HARNESS_DETECTION`, like the updater below.
  void startClaudeBootInstall()

  // System harness detection (ADR-082 §3), in the background: one run for
  // every harness a few seconds after boot, on an unref'd timer, and from then
  // on whenever the resolver finds a System selection's cache missing or stale.
  // It spawns `--version` probes, so it never runs on boot's critical path or
  // on a spawn; the resolver only ever reads its cache. Both hosts need it: the
  // server resolves harnesses the same way. Test runs switch it off
  // (`CLAUDEUI_DISABLE_HARNESS_DETECTION`, set in the vitest setup files).
  // After that first run, the managed store's retention (ADR-082 §4): versions
  // no session used for seven days are removed, off every spawn path. Then the
  // harness updater (§6): one check against upstream now and every six hours,
  // installing what it finds only when Install updates is Automatically.
  // First of all, the one-time upgrade sheet (§8) is evaluated: after the boot
  // detection, so a usable System install it found is not offered; with
  // detection off, at once against the cache as it stands.
  startDetectionScheduler({
    afterBoot: async () => {
      evaluateUpgradePrompt()
      await collectHarnessGarbage()
      // The speech pack's store (ADR-101): an install a quit interrupted left its
      // staging directory (up to ~650 MB) behind; once it is an hour old it goes.
      // Never throws, so it cannot hold up the updater.
      await sweepVoicePackStore()
      startHarnessUpdater()
    },
    whenDisabled: () => {
      evaluateUpgradePrompt()
      void sweepVoicePackStore()
    }
  })

  // A harness that ARRIVES — pi or opencode goes from not running to running:
  // an install, a selection change, a finished detection — gets what ClaudeUI
  // held back while it could not run (ADR-082 §8, S7d): every shared provider's
  // current route, then the ChatGPT credential.
  // Only that harness is written. Before the boot sync below, so a detection
  // that finishes during it is not missed; the two share the service's queue.
  watchHarnessArrivals(['pi', 'opencode'], (id) => {
    void (async () => {
      try {
        await sharedProviderService.harnessArrived(id)
      } catch (err) {
        logger.warn(
          'main',
          `delivering shared providers to ${id} failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`
        )
      }
      await credentialSync.harnessArrived(id)
    })()
  })

  // Reconcile central credentials first, then materialize all shared-provider
  // routes. Both are best-effort and must never block app startup.
  void (async () => {
    try {
      await credentialSync.start()
    } catch (err) {
      logger.warn(
        'main',
        `credentialSync.start() failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`
      )
    }
    try {
      await sharedProviderService.syncAll()
    } catch (err) {
      logger.warn(
        'main',
        `sharedProviderService.syncAll() failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`
      )
    }
    // After the sync, so a vendor an existing definition already delivers to is
    // claimed and never re-adopted (ADR-074 §6). It logs per vendor and does not
    // throw; the catch is for the boot contract, not for an expected failure.
    try {
      await sharedProviderService.adoptNativeKeys()
    } catch (err) {
      logger.warn(
        'main',
        `sharedProviderService.adoptNativeKeys() failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`
      )
    }
  })()

  registerTerminalIpc()

  const automationManager = registerAutomationIpc(notifier)

  // ── Remote access server ───────────────────────────────────────────
  const remoteDispatcher = new RemoteDispatcher()
  // ONE TailscaleManager shared between the server and the detect IPC, so the
  // binary/version cache is coherent (and Settings' pre-flight probe sees exactly
  // what a TLS-mode start will see).
  const tailscaleManager = new TailscaleManager()
  const remoteServer = new RemoteServer(remoteDispatcher, undefined, tailscaleManager)
  // Multi-attach delivery path (SyncCore phase 2): the pty manager hands frames
  // for attached remote connections to THIS server's sink.
  terminalService.setRemoteSink(remoteServer.terminalSink())
  // The remote IDE (ADR-064). Two directions, and both are needed: the server
  // needs the service to proxy `/vscode` and to end its sessions on a policy or
  // auth-surface change, and the service needs the host ACTOR so its own rows
  // (reaper, unexpected child death, shutdown) are attributed to the surface this
  // process actually is — `server-console` on a headless box, which has no
  // renderer for the default label to name.
  remoteServer.setIdeService(vscodeWebService)
  vscodeWebService.setHostActor(hostActor ?? hostConnection())
  // The 4th arg wires the vendor-OAuth / account / native-OAuth family (S4,
  // ADR-057) onto the remote transport — the desktop-auth subsystem stays in
  // `src/main`, so its registry + account manager are injected here rather than
  // imported by the (Electron-free) core registrar.
  registerRemoteHandlers(remoteDispatcher, sessionManager, remoteServer, authDeps)
  // Passkey management on the desktop transport (ADR-052). Separate call because
  // the ceremony verbs are remote-only — see webauthn.ipc.ts.
  registerWebauthnIpc(remoteServer)
  // Remote-access settings on the desktop transport (ADR-054 decision 6). The
  // `off` master switch is NOT among them — it stays on the host anchor, which
  // has no remote registration at all.
  registerAuthcfgIpc(remoteServer)
  // The redacted status read on the desktop transport (owner ruling,
  // 2026-08-28). Registered here rather than inside `registerSessionIpc`
  // because the server it reads does not exist until this point; the remote
  // half is spread from the same declaration in `registerRemoteHandlers`.
  registerRemoteViewIpc(remoteServer)
  // Relaunch (`app:relaunch*`) on the desktop transport: registered here for the
  // same reason, its restart-impact read counts the server's connected clients.
  registerAppRelaunchIpc(remoteServer)
  // The remote-IDE channels on the desktop transport (ADR-064). Registered here
  // for the same reason the status view is — the server that classifies a
  // connection's origin does not exist until this point — and from the SAME
  // declarations `registerRemoteHandlers` spreads, so the capability/kind pair is
  // one reviewed fact rather than two.
  registerIdeIpc(remoteServer)

  const hostAnchor = createHostAnchor({
    remoteServer,
    tailscaleManager,
    remoteAccessDisabled,
    actor: hostActor
  })

  // Autostart: fire-and-forget so a listen failure (e.g. EADDRINUSE from a
  // stale previous instance) never blocks or crashes app startup. The error
  // reaches the UI through RemoteStatus.lastError (set by RemoteServer.start's
  // catch block), not through this try/catch — this one is just a backstop
  // logger so an unexpected throw (not a listen failure) doesn't go silent.
  //
  // A remote-disabled instance skips the WHOLE block, reconciliation included:
  // reconcileServeRecord() cannot tell "leaked record from a previous run" from
  // "record owned by the live primary instance", so running it here would tear
  // down the primary app's serve entry.
  let remoteStartSettled: Promise<RemoteStartOutcome> = Promise.resolve('not-started')
  if (remoteAccessDisabled) {
    logger.info(
      'main',
      'Remote access disabled for this instance (CLAUDEUI_DISABLE_REMOTE) — skipping serve reconciliation and autostart'
    )
  } else if (autostart) {
    remoteStartSettled = (async (): Promise<RemoteStartOutcome> => {
      try {
        await hostAnchor.reconcileAndAutostart()
        // Not configured to autostart: reconciliation ran and nothing listens.
        return remoteServer.isListening() ? 'listening' : 'not-started'
      } catch (err) {
        logger.error(
          'main',
          `Remote server autostart failed: ${err instanceof Error ? err.message : String(err)}`
        )
        return 'failed'
      }
    })()
  }

  const coreStop = createCoreStop({
    credentialSync,
    automationManager,
    hostAnchor,
    usageHubClient,
    appUpdater,
    releaseDispatchParents,
    mediaJobs: stopMediaJobs,
    serviceSession,
    opencodeServerManager,
    agyAux: agyAuxHost,
    agySignIn,
    localVoiceServer,
    onPrepareError: (err) =>
      logger.warn('main', `prepareQuit failed: ${err instanceof Error ? err.message : String(err)}`)
  })

  return {
    sessionManager,
    remoteServer,
    remoteDispatcher,
    tailscaleManager,
    automationManager,
    vscodeWebService,
    hostAnchor,
    remoteStartSettled,
    releaseDispatchParents,
    ...coreStop
  }
}
