# Source layout & the service catalog

Part of [architecture/](README.md).

## Source layout

Since the S2/S3 headless arc the tree has three top-level roles: **`src/core`** is the
window-independent service graph (no Electron, lint-enforced), and **`src/main`** and
**`src/server`** are the two HOSTS that wire adapters into it and hand it control
(ADR-058; topology in [sync-core.md](sync-core.md) §Topology).

```
src/
  shared/              — engine-neutral types (types.ts, a barrel over
                         types/<domain>.ts; types/api/<domain>.ts holds the interfaces
                         ClaudeAPI is composed of, not re-exported), capability model
                         (model-capabilities.ts), tool-kind taxonomy (tool-kinds.ts),
                         ClaudeUI's hosted tools (hosted-tools.ts), pi's tool kinds
                         (pi-tool-kinds.ts, read by the permission ladder),
                         pricing, project-key, engine-meta, permission-modes,
                         remote protocol, E2E crypto, audio/ (PCM16 helpers),
                         api-invoke-table.ts (every pass-through ClaudeAPI member,
                         declared once; the preload, the web adapter and the test
                         helper build from it), app-settings.ts (the app-settings
                         schema: keys, types, defaults; the renderer and core both
                         read it)
  core/                — the Electron-free service graph. Both hosts boot THIS.
    host.ts            — the host-adapter seams (see §Host seams below)
    boot/              — core-services.ts (the ordered service graph — its order IS
                         its contract) + host-anchor.ts (the ten `remote:*` bodies,
                         callable, never registered on any transport)
    sdk/               — in-house cli.js harness: query(), tool(), createSdkMcpServer()
                         (module map: docs/protocol-cc/01-transport.md §1.13)
    providers/         — engine seam: ISession, BaseSession, EngineRegistry,
                         SpawnPrepRegistry, session-queue, register-engines
    opencode/          — opencode 2.x backend (ADR-097): OpencodeServerManager,
                         OpencodeClient + protocol-v2/ (generated), OpencodeSession,
                         event-mapper / history / reconnect, permission-v2,
                         child-rulesets, session-support, credential-store,
                         model-discovery, config writers, hosted-tools MCP host
    pi/                — pi backend: PiRpcClient (stdio JSONL), PiSession, event-mapper /
                         history (live and stored blocks, both through pi-blocks),
                         model-discovery, PiBridgeHost (loopback approval + hosted-tool
                         host), pi-bridge-source (the -e extension), permission-engine,
                         pi-locate, pi-protocol (ADR-035)
    automode/          — engine-neutral auto-mode judge: classifier.ts, rules/,
                         ground-truth.ts (redirect facts), redirect-measure.ts
                         (fs measurement), action-meta.ts (per-action meta),
                         retry-match.ts (retry fact), denial-tracker.ts,
                         judge-cooldown.ts (429 rests), judge-accounts.ts
                         (fallback-account snapshot), judge-capture.ts
                         (opt-in prompt+reply JSONL), judge-setup.ts (the per-owner
                         judge setup PiSession, OpencodeSession and the dispatch-target
                         judge each hold one of) (ADR-023/050/106/107)
    auth/              — EngineAuthProvider + opencode/pi implementations; vault/
                         (AuthVault, CredentialSync, chatgpt-oauth — ADR-036/037)
    shared-providers/  — canonical provider/model routing + native projections (ADR-037)
    ipc/               — the registrars (session/terminal/automation/webauthn/authcfg)
                         + command-registry, remote-handlers, the shared command
                         factories (`*-commands.ts`: a channel both transports serve
                         is declared once there and spread by both registrars; the
                         terminal, authcfg and webauthn families still register once
                         per transport, over shared functions) and
                         desktop-transport-binding.ts (the pluggable ipcMain seam)
    sync/              — SyncCore itself: sync-core.ts (canonical state + funnel),
                         event-ring.ts
    shared/sync/       — the wire types both sides fold: channels.ts (the closed
                         channel set), reducer.ts, state.ts, stream.ts, sync-client.ts,
                         sync-decision.ts, client-registry.ts, events.ts
    voice/             — on-device speech-to-text for every engine (ADR-101; Claude Code's
                         fallback when its binary cannot dictate, ADR-127):
                         worker/ (the voice worker: protocol server, LocalAgreement preview,
                         segmented final pass, sherpa loader), local-voice-server.ts (the
                         host's one worker), pack-store.ts + pack-installer.ts (the speech
                         pack in ~/.claude/ui/voice)
    services/          — the service modules (a partial catalog below; the prefix map is in
                         `src/core/services/CLAUDE.md`)
  main/                — HOST 1: the Electron desktop
    index.ts           — app lifecycle, BrowserWindow setup, SQLite driver install
    boot-core.ts       — the desktop composition root: transport binder, host
                         adapters, the ten `remote:*` ipcMain registrations
    ipc/               — desktop-transport.ts (the ipcMain half of the binder),
                         voice-feed.ts (the desktop window's `voice:audio` feed)
    voice-worker.ts    — the on-device voice worker's desktop entry (a second electron-vite
                         main input, run as Electron-as-Node; ADR-101) + voice-worker-launcher.ts
    auth/              — ClaudeAuthProvider + EngineAuthRegistry (they stay here:
                         Claude sign-in opens the host browser) + register-auth-
                         providers.ts, side-effect-imported by boot-core.ts to
                         populate the registry
    services/          — the desktop-only RUNTIME remainder: account-manager,
                         auth-manager, plugin-manager, log-viewer, mockup-protocol,
                         sync-port, session-invalidation, claude-login-backend,
                         quit-worktree-removal
    quit-coordinator.ts
  server/              — HOST 2: `claudeui-server`, the headless entrypoint
    main.ts            — driver selection, headless host adapters, boot, shutdown
    cli.ts             — argument surface (bootstrap + host anchor only)
    first-boot.ts      — the console enrollment chain (security.md §Headless
                         bootstrap chain)
    voice-worker-launcher.ts — `claudeui-server voice-worker`: the server relaunching itself
                         as the on-device voice worker (ADR-101)
    monitor.ts         — the parent `serve` runs: starts the worker, restarts it on
                         exit 75, updates and rolls back (remote.md §claudeui-server)
    worker-host.ts     — the worker's relaunch and update seams, eligibility, health
    server-layout.ts   — the root layout and the monitor protocol (`current`, `pending`)
    server-records.ts  — health records and restart results in ~/.claude/ui/relaunch
    server-versions.ts — staging into versions/, the deletion gate, the sweep
  preload/             — context bridges: window.api (ClaudeAPI, built from
                         shared/api-invoke-table.ts), plugin, log viewer
  renderer/src/
    stores/            — Zustand stores (session-store.ts + replica.ts, the reducer
                         projection; sealed-fields.ts names the sealed set)
    sync/              — desktop-transport.ts: client #1 over a MessagePort
    hooks/             — IPC event listeners (useClaudeEvents), git watcher, menus
    components/        — chat/ (incl. tool-registry/), git/, plan/, automation/,
                         terminal/, usage/, auth/, SettingsDialog/, Sidebar/,
                         shared/, plugin/
    lib/diff/          — custom diff viewer (parse-patch, unified/split tables)
    lib/voice/         — microphone capture for desktop AND web: BrowserVoiceCapture,
                         the AudioWorklet (a `?url` asset), voice-controller.ts,
                         voice-notice.ts (the mic's notice pill), mic-devices.ts +
                         mic-preference.ts (which microphone; per client, localStorage),
                         preview-preference.ts (live preview; per client), voice-pack-store.ts +
                         voice-pack-notice.ts (the speech pack's status and the pill's Download)
  renderer/log-viewer/ — standalone log viewer window
  web/                 — remote-access web client (WebSocket + E2E encryption)
  test/                — shared test infra: TestIpcBridge, electron/sdk/sqlite/pty
                         stubs, factories, helpers, setup (installs the SQLite driver)
  e2e/flows/           — layer-3 E2E tests
  integration/         — layer-4 integration tests (real engine binaries, gated)
vendor/                — engine source checkouts (not checked in); every engine binary,
                         Claude Code included, lives in ~/.claude/ui/harnesses
                         (ADR-082, ADR-127)
scripts/               — build-time helpers (ensure-claude/opencode/pi/antigravity over the
                         harness installer, verify-claude-install.mjs for CI,
                         build-server.mjs for the two server artifacts,
                         verify-bun-sqlite.ts for driver conformance,
                         app-shot.mjs for real-app verification)
```

## Host seams

`src/core/host.ts` holds every host-shaped concern as a neutral, absence-tolerant seam.
The seams below are the ones that need a headless story; the full set is whatever `src/core/host.ts` exports:

| Seam                | Desktop implementation                                                                                                                                   | Headless                                                                                                                 |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `HostWindowHandle`  | the real `BrowserWindow` (read at USE time via `services/host-window.ts`)                                                                                | `null` — a real mode                                                                                                     |
| `HostPaths`         | `app.getAppPath()`                                                                                                                                       | the directory containing `out/renderer` (`resolveAppPath`)                                                               |
| `hostIsPackaged`    | `app.isPackaged`                                                                                                                                         | `true` — a deployed server is not a dev build                                                                            |
| `HostPicker`        | `dialog.showOpenDialog`                                                                                                                                  | unset; `pickHostDirectory()` resolves `null` (the channel is `host`-capability, so no remote client can reach it anyway) |
| `HostNotifier`      | Electron `Notification`, passed to `startCoreServices({ notifier })` and handed to `AutomationManager` — a bare type, NOT a `setHostX` module-level seam | omitted — no desktop to notify                                                                                           |
| `HostAuth`          | account/Claude-auth **reads only**                                                                                                                       | unset — a fabricated account state would be worse than none                                                              |
| `HostMockup`        | `mockup-protocol`'s pure `routeHttpMockup` + `serveMockup`                                                                                               | unset                                                                                                                    |
| `hostAccountsDir`   | `AccountManager`'s per-account credential root (`~/.claude/ui/accounts`) unless redirected; a test points it at a fixture tree                           | the same default                                                                                                         |
| `hostAppVersion`    | `src/main/index.ts` publishes the display version derived from `app.getVersion()`                                                                        | `src/server/main.ts` publishes the server's resolved version                                                             |
| `hostOAuthLoopback` | `true` (set in `src/main/boot-core.ts`): the browser it opens can reach this process's loopback                                                          | `null`, read as `false`: the redirect lands on the remote browser, so the code arrives by paste-back or device code      |

`HostAuth` is DATA/STATUS-ONLY by hard constraint: no sign-in, no `shell.openExternal`,
no code submission. Vendor OAuth from a browserless host is ADR-057's paste-back flow,
not a seam method.

## Service catalog

A partial catalog of `src/core/services/`; `src/core/services/CLAUDE.md` holds the prefix map.

| Service                                                                                                         | Purpose                                                                                                                                                                                              |
| --------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `claude-session.ts`                                                                                             | Core cli.js wrapper — spawns `sdkQuery()`, handles streaming, approvals, tool results                                                                                                                |
| `session-manager.ts`                                                                                            | Maps routingId → ISession, lifecycle, rekey, timeouts                                                                                                                                                |
| `session-history.ts`                                                                                            | Parses JSONL transcripts, loads history, computes token metrics                                                                                                                                      |
| `session-watcher.ts`                                                                                            | Watches session JSONL files for live updates                                                                                                                                                         |
| `service-session.ts`                                                                                            | Lightweight CLI subprocess for background usage polling + OAuth hosting (ADR-014)                                                                                                                    |
| `session-delete.ts`                                                                                             | Engine-neutral session/project delete dispatcher (ADR-025)                                                                                                                                           |
| `subagent-watcher.ts`                                                                                           | Watches subagent task files, parses messages                                                                                                                                                         |
| `assistant-message.ts`                                                                                          | Shared assistant-message transform (used by ClaudeSession + the dispatcher)                                                                                                                          |
| `claude-transcript.ts`                                                                                          | The one decoder of Claude content blocks, tool results and usage fields: live frames, the item stream, transcript replay and the subagent tail all build through it                                  |
| `cross-engine-dispatcher.ts`                                                                                    | Cross-engine dispatch core (ADR-033/105): runs, the ledger, X-Agent messaging, hand-back review, approval forwarding, the public API                                                                 |
| `dispatch-{opencode,claude,pi}-targets.ts`                                                                      | One class per engine's dispatch targets: create/resume, drive the turn, its permission ladder and asks. They never call each other                                                                   |
| `dispatch-target-{host,types,shared}.ts`                                                                        | `DispatchTargetHost` (the one seam from those classes to the core, late-bound), the target entry types, functions several of them use                                                                |
| `collab-tool.ts`                                                                                                | Hosted `dispatch_agent` MCP tool registration (ADR-033)                                                                                                                                              |
| `automation-manager.ts`                                                                                         | Cron/interval scheduling, run history, cli.js execution                                                                                                                                              |
| `git-service.ts`                                                                                                | Wraps simple-git: status, branches, stage/unstage, commit, push/pull, diff                                                                                                                           |
| `git-watch-registry.ts`                                                                                         | One `startPolling` callback per cwd, shared by every watcher (desktop + remote)                                                                                                                      |
| `worktree.ts` / `worktree-detect.ts`                                                                            | Git worktree create/remove/list; `EnterWorktree` detection observed at the funnel (4c)                                                                                                               |
| `pty-manager.ts` / `terminal-service.ts`                                                                        | Shell PTYs (pwsh/cmd on Windows, bash/zsh on Unix); the per-cwd indexed pool shared by both transports                                                                                               |
| `remote-server.ts`                                                                                              | HTTP + WebSocket listener, admission + E2E encryption, tunnel/TLS front ends (see [remote.md](remote.md))                                                                                            |
| `remote-dispatcher.ts`                                                                                          | Routes WebSocket `invoke` frames to the same handlers as IPC; what is reachable is decided by CAPABILITY GRANTS in the command registry                                                              |
| `remote-auth.ts` / `auth-policy.ts` / `step-up-tier.ts` / `webauthn-service.ts`                                 | Password provisioning+verification, policy-mode resolution, the post-login freshness table, passkey ceremonies (ADR-052/054/056; see [security.md](security.md))                                     |
| `remote-config-view.ts`                                                                                         | The one sanitized view of the remote config (never leaks credential material)                                                                                                                        |
| `tunnel-manager.ts` / `tailscale-manager.ts` / `socks-bridge.ts`                                                | cloudflared quick tunnel; `tailscale serve` on a pinned HTTPS port (ADR-042); HTTP CONNECT bridge for SOCKS5 proxies                                                                                 |
| `usage-fetcher.ts`                                                                                              | Polls `/api/oauth/usage`, merges rate-limit headers, disk cache                                                                                                                                      |
| `block-usage.ts`                                                                                                | JSONL → `usage_event` ingestion, 5h billing windows, per-model/per-engine breakdown                                                                                                                  |
| `usage-recorder.ts` / `usage-reconciler.ts` / `usage-aggregation.ts` / `usage-provider.ts` / `usage-windows.ts` | DB-backed metering: live recording, backfill reconcile, SQL aggregation, window identity (ADR-011/020)                                                                                               |
| `opencode-pricing.ts`                                                                                           | Pricing from the models.dev catalog opencode reads (ADR-071 §5), persisted supplemental table                                                                                                        |
| `opencode-session-list.ts` / `pi-session-list.ts`                                                               | Sidebar lists for opencode / pi sessions: opencode's from its API (cached, refreshed in the background, ADR-097 §6), pi's from its own store                                                         |
| `context-window.ts`                                                                                             | Mirror of cli.js's model context-window resolution (`docs/protocol-cc/13-context-window.md`)                                                                                                         |
| `db.ts`                                                                                                         | Operational SQLite DB — migrations + typed repos, on the driver seam (below)                                                                                                                         |
| `sqlite-driver.ts` + `sqlite/`                                                                                  | The storage seam: one API, three engines (`better-sqlite3-driver`, `bun-sqlite-driver`, `node-sqlite-driver`); the ENTRYPOINT installs one (ADR-058)                                                 |
| `ui-config.ts`                                                                                                  | Plain-text config: settings.json, engines/vendors JSON, sessions, slash commands                                                                                                                     |
| `app-settings.ts` / `app-settings-apply.ts`                                                                     | `appSetting(key)`: core's one typed reader of app settings (canonical state, shared defaults); `applySettings()`: every core side effect of a settings change, at boot and on each change            |
| `claude-settings.ts` / `claude-mcp.ts`                                                                          | Claude's own settings.json edited in place (plane ②, ADR-009); MCP: `claude-mcp*.ts` / `claude-plugin-mcp.ts`, see [mcp-catalog.md](mcp-catalog.md)                                                  |
| `frontmatter.ts` / `claude-skill-info.ts`                                                                       | Line-scanner frontmatter reader (agent types); catalog entry → `SkillInfo` / slash-menu mapping shared by every engine session                                                                       |
| `sync-host.ts`                                                                                                  | SyncCore's host adapter: the process-wide core, the subscriber registry (every client is one sink), the stream registry, and `emitEvent` — the ONE place a domain event leaves the process (ADR-051) |
| `host-window.ts`                                                                                                | The desktop window handle, or `null` — read at use time, never captured (phase 4d)                                                                                                                   |
| `sync-seed.ts`                                                                                                  | Seeds canonical state's file/query-sourced fields at boot (settings, session registry, sidebar directories) so a `sync-full` is complete before any client connects (phase 4b)                       |
| `logger.ts`                                                                                                     | File + ring-buffer logging (the debug WINDOW is `src/main/services/log-viewer.ts`)                                                                                                                   |
| `mermaid-tool.ts` / `mockup-tool.ts`                                                                            | Hosted MCP tools for diagram + UI-mockup rendering (ADR-007)                                                                                                                                         |
| `voice-stream-client.ts`                                                                                        | The voice TCP protocol the on-device worker speaks (ADR-101); `VoiceTransport`, the contract every voice client keeps                                                                                |
| `dictate-voice-client.ts`                                                                                       | Claude Code's cloud dictation through `dictate` control requests (ADR-127); the relay moves a capture to the on-device worker when the binary or the session cannot dictate                          |
| `voice-relay.ts`                                                                                                | Voice relay per capture owner: renderer-pushed PCM (desktop `voice:audio` IPC, web `voice-audio` frame) in, transcripts back to that owner; socket or `dictate` per the session's endpoint           |

What deliberately stayed in `src/main/services/` — the RUNTIME modules that are Electron
or are the desktop's own.

| Service                                  | Why it stays                                                                                                                                   |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `auth-manager.ts` / `account-manager.ts` | Native Anthropic OAuth opens the host browser (ADR-014); multi-account file credentials (ADR-015). `HostAuth` exposes only their READS to core |
| `plugin-manager.ts`                      | Plugins from `~/.claude/ui/plugins/`, lifecycle, isolated IPC (ADR-004/005) — `BrowserWindow`-hosted                                           |
| `log-viewer.ts`                          | Drives a `BrowserWindow`; ruled desktop-forever (S1b) and pinned at `admin` as the belt                                                        |
| `mockup-protocol.ts`                     | The Electron `protocol.register*` half; its pure routing/serving half is injected into core as `HostMockup`                                    |
| `sync-port.ts`                           | The renderer's `MessagePortMain` transport — client #1 (phase 4c)                                                                              |
| `session-invalidation.ts`                | "The credential these engine processes hold is stale", main-side                                                                               |
| `claude-login-backend.ts`                | The `ClaudeLoginBackend` the in-app Claude sign-in picks per flow (see [persistence.md](persistence.md))                                       |
| `quit-worktree-removal.ts`               | The desktop's quit-time worktree removal                                                                                                       |
