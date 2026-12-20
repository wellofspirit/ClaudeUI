# Harness sources, installs and engine customization

Governs: `src/core/harness/`, `src/shared/harness-manifests/`, `src/shared/harness-types.ts`, `src/core/ipc/harness-commands.ts`, `src/core/shared-providers/`, `src/core/auth/vault/`, `src/renderer/src/components/SettingsDialog/`, `src/renderer/src/components/Sidebar/`, `scripts/ensure-harness.mjs`, `scripts/ensure-claude.mjs`, `scripts/verify-claude-install.mjs`, `src/core/services/dictate-voice-client.ts`, `electron-builder.yml`

How ClaudeUI finds, downloads, verifies, updates and selects the programs it drives (a **harness**: Claude Code,
opencode, pi, Antigravity), what ships in the installer, how a harness that is not installed is treated everywhere
else, and the policy for customizing engines. Claude Code's install-time patch is ADR-127 (below); what a patched
binary lights up is ADR-079 (claude-engine.md). The release artifact matrix is ADR-061 (development-workflow.md). opencode 2.x specifics (its
credential rows, manifest coordinates) are ADR-097 (opencode.md), and the judge transport is ADR-081
(auto-mode-judge.md). The step-by-step bump procedure is the `bump-harness` skill (`.claude/skills/bump-harness/`).

## Harnesses run from a managed copy or the system install; ClaudeUI downloads and updates its copies (ADR-082)

No harness ships in the installer (Claude Code since ADR-127, 2026-12-12; before it, the patched `bun-claude` was
bundled). Claude Code, opencode, pi and Antigravity are downloaded by ClaudeUI into a managed store, `~/.claude/ui/harnesses`, shared by the desktop app and
`claudeui-server` and by every ClaudeUI build on the machine. Each harness can instead run from a **System**
install ClaudeUI detects. One resolver (`src/core/harness/resolve.ts`) decides the executable for every harness.
The Codex engine that once shared this design is gone (2026-10-29).

### §1 Names

A harness is the program ClaudeUI runs. Settings rail group "Engines" is **Harnesses**; its first page is
**Installed** (the per-harness pages follow, "Claude" is "Claude Code"). UI copy says "harness"; "cross-engine
dispatch", the usage dashboard's engine grouping and internal ids keep "engine".

### §2 Two sources per harness

- **Every harness**: ClaudeUI (a managed download: Latest, Tested or one exact version) or System. (Claude Code
  offered Bundled or System until ADR-127, 2026-12-12.)
- **System** is the newest compatible install detection finds, shown read-only (version, path). ClaudeUI never
  modifies, updates or deletes a system install. **Latest** follows upstream's newest release and is labelled
  untested; **Tested** follows the version this release pins and moves when ClaudeUI updates. Switching to System
  keeps the last ClaudeUI choice, greyed, so switching back restores it. A System segment is disabled when nothing
  usable was found, with the reason (not found, too old, incompatible).
- **Selection** lives in `~/.claude/ui/harnesses.json` as `selections.<harness>: { source, version }`, written
  only by the main process, never in `engines/<harness>.json` (that file is replaced whole by renderer saves, so
  an unrelated save could revert a choice). Unknown keys survive a save. A new or respawned session reads it at
  spawn; a running session keeps its binary. Default is managed Tested; a saved `bundled` reads as that default.
- **Resolution order**: on a supported host, the per-harness environment override (`CLAUDEUI_CLAUDE_CLI`,
  `CLAUDEUI_OPENCODE_CLI`, `CLAUDEUI_PI_CLI`, `CLAUDEUI_ANTIGRAVITY_CLI`; no UI; must name a file or it is ignored
  with one warning), then the selection. A selection that cannot be honoured resolves to nothing with
  the reason ("<Label> <version> is not installed", "No version of <Label> is installed", or the System reason):
  there is no fallback to a vendored copy and an unusable System choice does not fall back to ClaudeUI's copy.
  The one exception is Claude Code's Tested-pin bridge (ADR-127 §4).
  The answer is cached per harness and recomputed on an install, a selection change or a finished detection, so
  status checks do no disk work. `harnessAvailable`, `engine:is-installed` and dispatch availability read it.
- **A System selection never probes.** It reads the detection cache (`~/.claude/ui/harness-detection.json`) and
  uses a record only while the file that runs (and a disk node for pi) still has the size and mtime detection saw,
  and the cached launch equals the one detection would have built from those files
  (`src/core/harness/system-source.ts`). A stale, missing or mismatched record falls back with the reason and asks
  for a background re-detection. This catches a stale or hand-edited cache; it does not defend against someone who
  can write `~/.claude`.
- **System pi runs under Node.** npm, the pi.dev installer and Homebrew install pi as a Node script
  (`dist/bundle/cli.js`). ClaudeUI spawns `<node> <cli.js>` itself, never the `.cmd` or `sh` shim, so node is the
  pi process and signals and tree kills reach it. Node is the install's own (when 22.19+), else the first suitable
  `node` on PATH, else Electron itself with `ELECTRON_RUN_AS_NODE=1` (`claudeui-server` has no Electron, so it
  needs a system node). The resolver's answer carries a launch (`command`, leading `args`, `env`) and every spawn
  site composes its argv from it. A launch's PATH entries are prepended to the spawn site's own PATH at start, never
  captured at detection.
- **`ELECTRON_RUN_AS_NODE` never leaks to pi's children.** The launch also sets `CLAUDEUI_PI_ELECTRON_NODE=1`; the
  bridge extension deletes `ELECTRON_RUN_AS_NODE` when pi loads it, before any tool can run. Host-run children
  (`pi-child-runner.ts`) also load the bridge, so they clean it the same way; the marker stays for nested pi spawns.
- `getCliVersion()` reports the version detection read for a System Claude Code and `version.json` otherwise; it
  never spawns `--version` itself (hot paths).

### §3 Detection classifies, it does not just list

Resolver and detection together (§2-3) mean spawns never wait on a probe. Detection searches PATH, the npm global
prefix and each harness's own install directories (Antigravity's native installers: `~/.local/bin/agy` and, on Windows,
`%LOCALAPPDATA%\agy\bin\agy.exe`; on macOS and Linux also the login shell's PATH, read once). A
Windows npm `.cmd` shim resolves to the real executable (for pi, its `cli.js`). Each candidate runs `--version` in an
isolated environment and gets one label:

- **tested**: equals the pin. **untested**: at or above the floor, below the ceiling, not the pin (older than the
  pin counts); selectable. **too old**: below the floor; listed, not selectable. **incompatible**: at or above the
  ceiling, or not a version; listed, not selectable. A pre-release of the ceiling counts as the ceiling, a
  pre-release of the floor is too old (`src/core/harness/version-gate.ts`).
- Detection runs only in the background (`detect/scheduler.ts`): once for every harness a few seconds after boot,
  and again when the resolver finds a cache missing or stale. One run at a time, requests merged. A run writes the
  cache and invalidates the resolver. `CLAUDEUI_DISABLE_HARNESS_DETECTION=1` turns background detection off.
- **The ceiling is exclusive and is the next major**, so a new major is never "untested but selectable" (opencode
  2.x and 1.x configurations are incompatible). Today: Claude Code 3.0.0, opencode 3.0.0, pi 2.0.0, Antigravity 2.0.0.
  pi has shipped breaking changes in minors, so its ceiling is a judgement call; the untested label is what warns.
- **Every floor equals its tested version** unless a lower one is measured and worth keeping: a bump moves the
  floor with the pin. The floor exists so a release relies on what its pin does without a second code path, and
  ClaudeUI's own copy is always the pin.
- **The store is shared by every build, so "Latest" is the newest installed version THIS build can run**
  (floor ≤ v < ceiling), and retention never removes a version at or past the ceiling (it belongs to a newer
  ClaudeUI). Taking the newest installed outright once let a 1.x build launch an installed opencode 2.x, whose
  binary migrated the user's shared opencode database.

### §4 Downloads

`src/core/harness/install/`. Every install is verified before first use; a mismatch deletes the file and stops, with
no override.

- **Sources are official only**: opencode from `registry.npmjs.org` (`@opencode/cli-<os>-<arch>@<version>`
  metadata names the tarball, which must itself be on `https://registry.npmjs.org/`; only
  `package/bin/opencode[.exe]` is kept); pi and Antigravity from GitHub release assets, whose redirects may go only to
  `release-assets.githubusercontent.com`. Antigravity's asset comes from `google-antigravity/antigravity-cli`,
  tag `<version>` (no `v`): `agy_cli_<mac|linux|windows>_<arm64|x64>`, a `.tar.gz` on macOS and Linux (glibc) and a
  `.zip` on Windows, whose executable is `antigravity.exe` (`antigravity` elsewhere), kept flat. Both version lists and **untested** Antigravity asset digests come from `api.github.com`. HTTPS only,
  redirects followed by hand and checked hop by hop, any other host fails the install. Requests use the proxy-aware
  `fetch` of the judge (`services/net-fetch.ts`).
- **Verification**: a tested version is checked against SHA-256 digests reviewed into this repo (the manifest,
  §5); `install.json`'s `verified` is `reviewed` only when every digest matched (opencode: tarball `integrity` and
  `binarySha256`; pi: `archiveSha256` and its `SHA256SUMS` entry; Antigravity: the archive SHA-256 must match
  the reviewed `archiveSha256`, with no API request). For an untested version
  the publisher hash (npm `integrity`, pi `SHA256SUMS`, Antigravity's API asset digest) checks for corruption, not a
  compromised release. For Antigravity on macOS the signature check below also applies; on Windows an untested
  version is verified by that digest alone (no Authenticode check). An untested install is
  recorded `publisher` and labelled untested. A version outside [floor, ceiling) is refused before any download.
  After verification the staged executable's isolated `--version` must print the version being installed.
- **Antigravity on macOS**: a version other than the tested pin must also carry a valid Developer ID signature from
  Google's team `EQHXZ8M8AV` (`codesign --verify --strict` against Apple's Developer ID requirement for that team,
  `src/core/harness/install/macos-codesign.ts`), checked on the staged executable before its `--version` runs; a
  refusal fails the install like a digest mismatch. GitHub's release digest proves integrity, not the publisher.
- **Limits**: 400 MB per install, 30 s for a response and 30 s without data; streamed to disk and hashed as it
  arrives. One dependency-free reader unpacks tar.gz and zip (`archive.ts`); an absolute path, drive letter, `..`
  segment, symlink, hardlink or duplicate entry anywhere fails the archive.
- **Layout and atomicity**: built in `<store>/.staging/<harness>-<version>-<random>/`, `install.json` (harness,
  version, platform, arch, time, `verified`) written last, then renamed to `<store>/<harness>/<version>/`. A
  directory without a valid `install.json` is not an install; an invalid one is renamed into `.trash/` first. A
  version directory is never overwritten (a running `opencode serve` holds its binary; Windows returns EPERM). Any
  failure removes the staging directories; `.staging` and `.trash` entries untouched for an hour are removed.
- **Concurrency**: one install per harness and version at a time (requests share it), at most two at once;
  progress per phase at most four times a second (`harness:install-progress`).
- **Retention**: a version directory is removed when it is not the tested version, not the version the selection
  names (for Latest the newest installed; this holds while the source is System), not the version the resolver
  runs now, not at or past the ceiling (§3), and its `last-used` (touched once per resolution; else `installedAt`)
  is over seven days old. Removal renames into `.trash/` first; a failed rename is retried next run. It runs in the
  background after the boot detection, never on a spawn. Known gap: on Windows a rename of a running executable's
  directory succeeds, so a successful rename does not prove a version unused (open follow-up).
- **Upstream versions** (`upstream.ts`): stable releases in [floor, ceiling), newest first (pi: only releases with
  this host's asset and `SHA256SUMS`); cached an hour, failures five minutes.

### §5 The release manifest

Each release carries `src/shared/harness-manifests/<harness>.json`: tested version, floor, ceiling, download
coordinates per platform and the reviewed digests. It is the source of truth for what "Tested" means; the
`ensure-*` scripts and CI read it. Floors equal tested versions (§3), except Claude Code's (ADR-127 §4). Claude's
manifest pins each platform's binary by SHA-256 and size; `claudeCliVersion` in `package.json` is gone (both edited
2026-12-12 for ADR-127).

### §6 Updates

- Global setting **Install updates: Automatically | Ask me**, default Ask me: `updates: 'auto' | 'ask'` at the top
  level of `harnesses.json` (missing or unrecognised reads `ask`), written only through `harness:set-update-mode`.
- **What counts as an update** (`computeUpdates`): a managed selection whose ClaudeUI choice is Latest or Tested,
  when the version it names is newer than the newest one in the store and the store holds one. An exact version, a
  System selection (even with a kept ClaudeUI version) and Claude Code never count; an empty store is not an
  update (a first install is not). Bundled Claude Code moves only with ClaudeUI releases; System installs update
  themselves.
- **Managed Antigravity** runs with `AGY_CLI_DISABLE_AUTO_UPDATE=true` at every spawn (`withLaunch`), so only the
  installer updates that copy. A System install keeps its own update policy.
- **Checks** run after the boot detection and every six hours; Latest asks upstream, Tested needs no network.
  `harness:check-updates` accepts an answer at most a minute old; a failed answer keeps the last good one. The
  update set is recomputed from memory on every `harness:state` read, with no network in the snapshot.
- **Runs** are one at a time, one install after another; Update all during a run joins it. Automatically starts a
  run when a check finds updates and when the setting is switched to it; Ask me installs nothing until the user
  updates that harness from the Updates panel. **Skip <version>** (`harness:skip-update`, `admin`) persists
  `skippedUpdates.<harness>` in `harnesses.json`; `computeUpdates` drops that target, Automatically included, until a
  newer version appears (changed 2026-11-25: per-harness Update and Skip replace the button's one-click Update all).
  Selections never change (Latest and Tested already point at the new version); the old version stays until
  retention removes it.
- **UI contract**: the sidebar-footer Updates button (left of Remote Access; ADR-119) serves ClaudeUI and the
  harnesses. It shows a count badge of items awaiting a decision, a spinner while anything installs, a check that
  fades after five seconds, and amber after an undismissed failure. A click only opens the panel, which lists each
  harness with `from → to`, progress, failures and its own Update, Later (this client, until the next check) and
  Skip <version>; there is no Update all. Automatically never shows the count (changed 2026-11-25: the button no
  longer installs on click). Latest with Automatically is allowed, with the row note "Installs untested releases automatically".
  A connection without `admin` sees the same state without the actions, and a read-only line.

### §7 Remote devices

Installing a binary from a phone is close to remote code execution. Every write (`harness:set-selection`,
`install`, `install-cancel`, `detect`, `set-update-mode`, `update-all`, `check-updates`, `answer-upgrade-prompt`)
declares the `admin` capability and is pinned in `PINNED_CAPABILITIES`, so no later edit can relabel one `config`
(`src/core/ipc/harness-commands.ts`). A base remote connection never holds `admin`; a passkey or break-glass one
does, and at the strong tier a write also needs the mutation window. The reads (`harness:state`,
`harness:versions`) are `config`, free on every tier: every device sees the page read-only. The desktop renderer
holds every capability. Results are discriminated by `status` or `kind`, never an `ok` key (preload/web `unwrap`
would treat it as its own envelope). See remote-access.md for the capability model.

### §8 Unbundling

The installer, release zips and server archives carry no harness (Claude Code since ADR-127, 2026-12-12; until then
`electron-builder.yml` shipped `vendor/claude-cli`), and `src/core/harness/__tests__/packaging.test.ts` fails if a
package or workflow carries one. Voice
needs no loose native addon (voice-capture is in the renderer, ADR-098).

- **Dev and CI use the same path.** `scripts/ensure-{claude,opencode,pi,antigravity}.mjs` wrap
  `scripts/ensure-harness.mjs`, which calls `installHarness(id, <tested>)` under bun into the managed store
  (`CLAUDEUI_HARNESS_STORE` moves it); a valid install is kept. `update-*` (`--force`) moves the installed tested
  version into `.trash/` and installs again,
  failing, changing nothing, only when the move is refused; close sessions first (a running pi loads assets relative
  to its executable). `ensure-*` skips a harness `harnessInstallable` says no to (no release for this platform).
  `postinstall` runs the same four-member group as `bun run ensure`: the tested Claude Code, opencode, pi and
  Antigravity (added 2026-12-05; on Windows since 2026-12-07; Claude Code through the installer since ADR-127). No
  packaging target runs them. The opencode and
  pi integration suites use the real store; Antigravity's uses `CLAUDEUI_ANTIGRAVITY_CLI` or `~/.local/bin/agy`.
  Each skips when its executable is missing. pi's version-exact docs are read from `vendor/pi-src/`.
- **`claudeui-server` gets no special path**: a fresh server has no managed opencode, pi or Antigravity until an
  admin installs them from Settings › Harnesses › Installed in its web UI; it installs Claude Code itself at boot
  (ADR-127 §4).
- **Installable** (`harnessInstallable`): opencode and pi when the manifest has a release for the host's platform
  key; Antigravity on macOS, Linux or Windows, x64 or arm64, when the manifest has that asset; Claude Code when
  `claude.json` lists the host's key (ADR-127; never before it).
- **Upgrade from a bundled release**: on the first launch without bundled engines one sheet lists the harnesses
  this profile has used, with one Install for their Tested versions. "Used" means a `session_meta` row for that
  engine (past sessions only; a sign-in or config file does not count). A harness is offered only when nothing
  runs for it, its selection is ClaudeUI's copy, no usable System install exists and it is installable here;
  evaluation waits for the boot detection. Nothing downloads without the click; the answer is
  `upgradePrompt: "answered"` in `harnesses.json` (`harness:answer-upgrade-prompt`, `admin`, audited). The sheet
  shows on the desktop and on a web connection holding `admin`; "Not now" answers without installing; a harness the
  sheet skipped is offered again when a session on it is opened (composer banner). Rows start unchecked.
- **Readiness** (`harnessReadiness`, `harness-view.ts`): `ready`, `missing` (ClaudeUI's copy selected, installable
  here), `system-unusable`, `unavailable-here` (not installable, or an unusable environment override) or `unknown`
  (no snapshot yet; callers behave as before). One reading serves every rule below, for Claude Code too since
  ADR-127.
- **A harness that does not run** (missing, system-unusable, unavailable-here):
  - The harness picker lists it with a "Not installed" chip and it can be picked; unavailable-here is disabled
    ("Not available on this computer"). A new session keeps a remembered non-running harness with no model seeded;
    the opencode-to-Claude fallback applies only to an opencode that runs (or is `unknown`) and has no usable model;
    unavailable-here falls back to Claude Code unless Claude Code is unavailable here as well (ADR-127). When it
    starts to run, the composer reloads models.
  - The composer banner offers Install, shows progress, failure with Retry, the resolver's reason with "Use
    ClaudeUI's copy" for an unusable System choice, or "Ask an admin to install it" without `admin`. Send, Enter and
    voice are off meanwhile.
  - Its Settings page cannot be opened (rail item greyed; deep links, remembered pages and `open-settings` land on
    Harnesses › Installed); search returns none of its rows; on shared pages its parts are hidden by one rule in the
    page model (`settings-pages.tsx`: a `byEngine` group drops its segment, a group naming `harnesses` is hidden
    while none runs). The dispatch target is the exception: greyed, not hidden. The API providers group is hidden
    while neither opencode nor pi runs. Providers stay listed and saved routes are untouched, so installing brings
    the parts back as they were.
- **No key is written into a harness that does not run** (`harnessWritable(id)`, injected as `harnessRuns` into
  `SharedProviderService` and `CredentialSync` at the boot seam, so the headless server honours it). While pi or
  opencode cannot run, every WRITE into its own files (shared API keys, provider blocks, the default model in
  opencode's own config, the ChatGPT feed) is skipped with one info line and is not a route error. ClaudeUI's own
  records (vault, definitions, curation in `engines/*.json`) are saved as before. CredentialSync does not arm its
  watcher for such a harness; a legacy-vault recovery still reads it.
- **Removals are not writes and happen at once**, running or not, deleting only ClaudeUI's own entry and never
  creating a file: pi's `auth.json` key and `models.json` block, opencode's config-file block and default model are
  file edits (`PiAuthProvider.removeVendorAuth` returns before writing when the vendor has no entry). opencode's
  keys and ChatGPT rows are ClaudeUI's own `cred_claudeui_*` credential rows (ADR-097 §5, opencode.md); while
  opencode is not installed there is no file to edit, so that removal waits in ClaudeUI's record until it is.
- **A catalog route's key is removed only while the slot holds ClaudeUI's key** (the vault key, or the key matching
  the slot's delivered fingerprint: `holdsOurKey`, one check in `removeRouteCredential`, for switch-off, route off,
  remove provider, disconnect and reclaim, pi and opencode alike). Any other credential there (the user's own key, a
  sign-in) stays and only the fingerprint is forgotten. A custom definition's native id is ClaudeUI's own, so its
  entry always goes. Removing a provider also clears its model list from `engines/<engine>.json` allowlists, except
  for a catalog vendor an engine still holds a credential for.
- **Arrival** (`harness/arrivals.ts`): only a not-running to running transition counts (an install, a selection
  change, or boot detection finding a System install). `SharedProviderService.harnessArrived(route)` syncs every
  definition to that route alone, then `CredentialSync.harnessArrived(engine)` feeds the active ChatGPT credential
  once and arms its watcher. The other harness is not rewritten, so pi arriving does not recycle a running opencode.
- **Delivered-key fingerprints** (`~/.claude/ui/delivered-key-fingerprints.json`, 0600): per harness slot, the
  SHA-256 of each delivered key, never the key; a removal forgets it. A harness "holds its own key" when it holds a
  credential for the vendor that is neither the vault key nor the fingerprinted one, so a key replaced while the
  harness was away is ClaudeUI's. A slot with no fingerprint has only the vault key as ClaudeUI's.
- **An automatic delivery never replaces a harness's own key** (boot sync, Retry, arrival; `keepsOwnKey`): the route
  is skipped and reports "has its own key ... it was kept" with `ownKeyKept`; the list shows "Own key kept in
  <route>" (warning tone; a failed delivery stays "Not delivered", danger tone). The sheet offers **Use the stored
  key** (`shared-provider:use-stored-key`, `config`, both transports) after the same confirm as switching on. Other
  explicit actions (switching on, adopting, turning a route on) replace after their own confirm. Switching a
  provider on ignores a harness that does not run.
- **A provider created in ClaudeUI is usable in opencode and pi even where the harness holds its own key** (ADR-074
  §12, providers-and-models.md). The Add sheet offers every unmanaged catalog provider with each running harness as
  a target; creating with one that holds an own key asks once: **Overwrite and manage from ClaudeUI**
  (`shared-provider:set-key` with `replaceOwn: [<harnesses asked about>]`) or **Keep <harness>'s own key** (that
  route is created off). Closing cancels with nothing written.
  - Every own-key question asks the host who holds an own key NOW (`shared-provider:own-key-holders`, `config`
    query, both transports; `SharedProviderService.ownKeyHolders`), because the registry's native rows come from a
    catalog cached until ClaudeUI itself writes. A failed read falls back to the screen, and the service still
    refuses an own key the question did not name.
  - **`replaceOwn` is per harness**: `setApiKey` decides which enabled catalog routes hold an own key BEFORE the
    vault takes the new key, keeps every one `replaceOwn` does not name (`ownKeyKept`), and still stores the key and
    delivers every other route. `setDisabled(id, false, replaceOwn)` throws while a harness it does not name holds
    an own key. IPC handlers accept only a list of harness ids (`confirmedHarnesses`; `true` or anything else is
    refused, never read as "all").
  - Native rows name whose credential they are (`ownedBy`; "OpenRouter · pi's own key"); a native row whose vendor
    has a ClaudeUI catalog provider that is off for that harness offers **Use ClaudeUI's <provider> here instead**.
- **A ChatGPT disconnect takes out only what ClaudeUI put in** and ClaudeUI does not sign itself back in from what
  stays. `CredentialSync.disconnectChatgpt` and the last-account removal remove an engine's ChatGPT entry (pi
  `openai-codex`, opencode `openai`) only when its refresh token is one of the vault's ChatGPT accounts (active or
  not) or is in that engine's fed-token history; any other entry is a sign-in made in the harness itself and stays,
  with one info line (never token material). The same helper (`removeManagedCopy`) serves the start-time clean-up of
  a disabled route's copy and an arrival.
  - **A stale copy of ClaudeUI's is still ClaudeUI's**: the fed-token history
    (`auth/vault/fed-token-history.ts`, `~/.claude/ui/chatgpt-fed-token-fingerprints.json`, 0600) keeps the SHA-256
    of the last 32 refresh tokens ClaudeUI fed or adopted as a rotation, per engine, never a token. It decides
    removals only (feeding and adoption never read it), is best-effort (a failure logs, never fails a feed or
    removal) and is forgotten once ClaudeUI's copy is out of the engine. A disconnect first flushes pending watcher
    reconciles (`flushPendingWatches`) so a just-made rotation is recognised, not kept as a direct sign-in.
  - **The disconnect marker**: both paths first record `disconnected: ["chatgpt"]` in the vault file
    (`~/.claude/ui/auth-vault.json`, `AuthVault.setDisconnected` / `isDisconnected`; never token material, written
    before the accounts go). While the vault holds no ChatGPT account and the marker is set, `reconcileOnStart`
    does not bootstrap from an engine's entry, and the legacy-vault recovery is blocked too. A sign-in through
    ClaudeUI (`applyCompletedLogin`: desktop loopback, remote paste-back, device code) clears it.
  - **A harness's ChatGPT switch decides whose sign-in its slot holds.** Switched ON the slot is ClaudeUI's
    (fed, a newer sign-in found there is a rotation, a disconnect removes it); switched OFF it is the harness's own
    and ClaudeUI never writes, adopts or removes a sign-in there. So a sign-in made directly in pi survives a
    disconnect where that harness's ChatGPT is off, and the disconnect copy says so (`chatgptDisconnectText`).
    Telling accounts apart with the switch on was rejected: the harness would run on a different account than
    ClaudeUI shows. opencode 2.x vends access-only rows it owns by id and keeps no fed-token history of its own
    (ADR-097 §5).

Consequences:

- opencode and pi (about 275 MB) are not in the installer; a first run needs one download per extra harness,
  offered by the welcome picker and the Installed page.
- `engine:is-installed` and `crossEngineDispatchAvailable()` are event-driven (`harness:changed { id }`, a replicated
  sync event), because a harness can appear or disappear while the app runs.
- A System opencode or pi can be newer than anything ClaudeUI tested; the untested label is the honest answer.

Rejected: one expanded row per harness listing every candidate (too heavy for a page of four quiet lines); a switch
instead of a segmented control ("System off" does not say what runs instead); a split button holding both sources
(a control that exists nowhere else in Settings); bundling everything (every user downloads engines they may not use, plus a second
copy of tools many already have).

## Claude Code runs Anthropic's binary from the managed store; ClaudeUI's only patch opens its `dictate` gate at install time (ADR-127)

Since 2.1.339 Anthropic compiles Claude Code ahead of time (Bun's AOT compiler: a `BUNAOT01` image of native code;
no JavaScript is left in the binary). The extract → patch cli.js → rebundle pipeline (ADR-006) cannot run on it,
and the three JavaScript patches (ADR-079) went with it. Decided 2026-12-12 by the owner: ClaudeUI stops bundling
Claude Code, installs Anthropic's official binary like every other harness, and keeps one binary patch, the one
that opens cli.js's own cloud dictation.

### §1 A managed harness like the others

- Claude Code installs into the managed store (`~/.claude/ui/harnesses/claude/<version>/`), with Latest / Tested /
  exact or System (ADR-082 §2); no package, release zip or server archive carries it. The installer refuses nothing
  for it any more; `harnessInstallable` follows `claude.json#platforms` (macOS, glibc Linux and Windows, arm64 or
  x64: Anthropic's own six keys; musl is not used).
- Versions come from npm (`@anthropic-ai/claude-code`: `dist-tags.latest` is the newest offered, a version only on
  `next` is not); binaries come from `downloads.claude.ai/claude-code-releases/<version>/`.
- The selection's default is managed Tested; a saved `bundled` reads as that default. Its updater and update modes
  are ADR-082 §6's. The one-time upgrade sheet (ADR-082 §8) never offers Claude Code: §4 installs it.
- A managed launch sets `DISABLE_AUTOUPDATER=1`, so cli.js never replaces the verified copy behind ClaudeUI's back.
  A System install is the user's: never modified, never patched, and its voice is on-device.

### §2 The trust chain

1. The release's `manifest.json` (untrusted JSON): its `version` must be the one requested, and it must list the
   host's key with a 64-hex `checksum` and a positive `size`.
2. For the Tested version, both must equal the reviewed `claude.json#platforms[key]` (`binarySha256`, `size`),
   before anything downloads.
3. The download is bounded by the manifest's `size` (at most 1 GiB), over HTTPS to `downloads.claude.ai` only, with
   no redirect; the byte count must equal `size` and the SHA-256 the checksum.
4. On macOS the official binary must carry Anthropic's signature (Team ID `Q6L2SF6YDW`), for every version, tested
   or not, before it ever runs.
5. Then §3. `verified` in `install.json` (`reviewed` / `publisher`) describes the official bytes; the patch is the
   only change ClaudeUI makes to them.

The manifest's detached OpenPGP signature is not checked yet, nor Authenticode on Windows (backlog).

### §3 One instruction, or nothing

- **The gate.** cli.js rejects the `dictate` control request at ClaudeUI's entrypoint. The patch turns the
  check's opening call into an unconditional branch past the check: arm64 `bl` → `b` (4 bytes), x64 `call
rel32` → `jmp rel32` (5 bytes). Nothing else in the binary changes.
- **The matcher** (`src/core/harness/install/claude-dictate-gate.ts`) uses byte and bit patterns only, no
  disassembler: the architecture from the executable header (cross-checked with the platform key), the image found
  by its `BUNAOT01` header (format 5 or 6, bounds-checked), the inline `x === "dictate"` compare in the code region,
  and a case body that opens with a call. **Exactly one** anchor across both shapes, or no patch:
  - For an immediate boolean test, both comparisons must branch on mismatch to the same next case. Only a
    zero result may branch to rejection, well past the call but before that next case, within the code region.
    The handler starts immediately after the test. A malformed test never falls back to the inlined scan.
  - The legacy inlined gate requires at least two forward branches to one reject block.

  The file is read in windows, never whole, yielding between them. Changed 2026-12-20: matcher revision 2
  (`GATE_MATCHER_REVISION`) recognizes the immediate test in 2.1.353; treating a later shared slow path as
  rejection can crash the handler.

- **The differential quick test** (`claude-quick-test.ts`): the binary in a throwaway home with an allowlisted
  environment and an unreachable API, `initialize`, then `dictate start` and `cancel`. Outcomes: cannot-run,
  unsupported (Anthropic's answer, `error_code: unsupported_request`), works (`start` answers `ok` or `unavailable`,
  `cancel` answers `ok`), broken. It runs on the official binary first, then on the patched clone.
- **The procedure** (`claude-patch.ts`), in the install's private staging area: official test → cannot-run fails the
  install ("cannot run on this computer"), works records `dictate` with no patch, otherwise match → clone (never a
  file that has run: macOS caches signatures per vnode) → check the original bytes → write → ad-hoc re-sign (macOS)
  → test the clone. Works keeps the clone; anything else restores the official binary.
- **Skip and tell.** No pattern, or a clone that fails its test, skips the patch: the install succeeds with the
  official binary, `version.json` records `patches: []` and `patchSkipped` (user-readable), the `done` progress
  carries it as a notice, and the Installed row offers **Reinstall** (a fresh download and attempt; a copy in use
  fails it with "close the sessions running it") only when a second try could change the outcome: `version.json`'s
  `patchRetryable` (the clone could not be written or signed, or a test got no answer in time or could not start),
  or a skip an older matcher decided (`patchRevision` below the current revision). An answer, or an exit of its own,
  repeats for the same bytes, and a row the Tested-pin bridge runs offers Install instead (changed 2026-12-13:
  Reinstall was offered after every skip, re-downloading the whole binary to the same state). `version.json` records
  the patch itself (`{revision, arch, fileOffset, original, replacement}`) so it can be re-checked.
- Tests use synthetic, hand-assembled fixtures only: no bytes of Anthropic's binary are committed. CI checks the
  real bytes on every runner (`scripts/verify-claude-install.mjs`: installed, patched, a fresh quick test answers,
  and the patched bytes are exactly the one gate the matcher finds with the original laid back in memory).

### §4 Always something to run

- **Boot install.** At core boot (desktop and `claudeui-server`), without waiting for detection, a managed selection
  whose version is not installed starts its install once, in the background (`claude-boot-install.ts`). This
  overrides the update mode's "Ask me" for that one version: without it nothing runs Claude. A failure is the
  install's `failed` progress and the row's Retry.
- **The Tested-pin bridge.** While the Tested version is missing (an app update moved the pin and §4's install is
  downloading it), the resolver runs the newest installed version within [floor, ceiling), with the reason
  "Running Claude Code <x>: <tested> is not installed". An exact choice never bridges; with nothing in range installed
  the answer is "not installed". The bridged version is the resolver's answer, so GC keeps it.
- **Floor 2.1.334**, the last JavaScript build: an escape hatch for hosts where the compiled builds do not start
  (CPUs without AVX2/BMI2, `vm.overcommit_memory=2`, a low `ulimit -d`, Rosetta). Its patch is always skipped.

### §5 Voice

A Claude session on a binary with the patch dictates through `dictate` control requests on its own cli.js
(`dictate-voice-client.ts`); without it, or when cli.js turns dictation down for good (`provider`,
`nonessential_traffic`, `not_available_here`, `not_signed_in` for a user on an API key rather than a Claude
login, or `unsupported_request`), the capture moves to the on-device worker
(ADR-101) with the audio it already has, transparently. `capabilities.voice` for Claude is the static flag AND (the
spawned binary has the patch OR the host has a speech runtime); the patch set is read once per spawn. Audio and
transcripts are never logged; the wire log keeps one count line per capture's audio requests.

Consequences:

- The installer no longer carries Claude Code; a first run downloads it (about 330 MB, and about 660 MB on disk
  while the patch's clone exists). Unused versions go after seven days (ADR-082 §4).
- Linux servers get Claude Code for the first time.
- Bash output and subagent text arrive as complete messages, not token by token (`--forward-subagent-text` stays).
- A bump re-runs the matcher against all six keys and probes dictation live (the `bump-harness` skill).
- An app built before this change cannot self-rebuild a tree after it (its rebuild pre-check wants the old pin);
  update it once through the release feed or a manual build.

Rejected: a per-version table of offsets keyed by the binary's hash (a release ClaudeUI has not seen would never get
voice); patching at build time and shipping the result (a bundled, re-signed 330 MB copy per platform, locked to the
app's version); keeping the JavaScript pipeline on 2.1.334 (frozen on an old Claude Code); a disassembler in the app
(a native dependency for one branch).

## Engine customization: extend pi through its bridge extension, never fork; no upstreaming (ADR-037)

This is the engine customization policy ADR-037; the other ADR-037, shared provider routing, is in
providers-and-models.md.

- **pi: extend, don't patch.** New capabilities ride pi's extension API (the `-e` bridge extension, ClaudeUI-owned,
  loaded per spawn; `src/core/pi/pi-bridge-source.ts`). The escalation ladder is extension hooks, then spawn flags
  or ephemeral processes, then an upstream feature request, then a fork as a last resort; nothing has needed to go
  past the second rung. ClaudeUI's own extensions must never load into the security judge: the auto-mode judge pi
  spawn keeps `--no-tools --no-extensions --no-skills --no-context-files` (`PiSession.ts`).
- **opencode: no fork.** ClaudeUI does not patch or fork opencode and does not upstream patches (upstream is
  commercializing its own desktop product, and ClaudeUI's needs need not align with it). opencode is the upstream
  npm release, digest-checked by the installer (ADR-082 §4); its judge transport is ADR-081, so nothing depends on
  engine internals.
- Claude Code is the exception that is patched: one instruction of Anthropic's binary, at install time, to open
  its own `dictate` request (ADR-127; until 2026-12-12, minified cli.js patches, ADR-006).

## Antigravity runs as the unmodified `agy acp`; ClaudeUI never touches its credentials (ADR-124)

Antigravity CLI (`agy`, Google, closed source, a signed Go binary) is driven only as the unmodified binary through
its Agent Client Protocol server, `agy acp` (ACP v1, JSON-RPC over stdio). This is the boundary the Antigravity
Additional Terms §6 draw, as read on 2026-12-02 (the page carries no date; a dated copy is kept with the arc that
builds the engine): running the unmodified harness through its supported interfaces is permitted (a third-party UI
over ACP, calling it as a tool or subagent from another harness, headless mode, its own customization mechanisms);
(a) using entitlements or credentials directly outside the Antigravity runtime, (b) modifying or bypassing the
runtime or using the harness as a raw model proxy, and (c) sharing, pooling or reselling an entitlement are
prohibited, at the price of the user's Antigravity access.

- **Transport.** `agy acp` only. Not `agy -p` (headless mode has no host approval: a call needing approval is
  soft-denied, so ClaudeUI's permission ladder could not run), not the desktop app's private language-server gRPC,
  and never a patched binary. ClaudeUI's patch for Claude Code (ADR-127) does not extend to `agy`.
- **Extension.** Only through mechanisms `agy` itself offers: MCP servers passed in `session/new`, the system-prompt
  append it advertises (`_meta.antigravity.systemPrompt.append`), and its own skills, rules, agents, hooks and
  plugins. ClaudeUI never replaces `agy`'s system prompt or identity.
- **Credentials.** ClaudeUI never reads, copies, stores, refreshes or uses `agy`'s Google sign-in (it lives in the
  OS keyring), and never calls a Google endpoint with it. Sign-in runs only through `agy`'s own flows (`agy acp
--login`, ACP `authenticate`); ClaudeUI learns the state from `agy`'s answers. A Gemini API key or Cloud
  project the user keeps in ClaudeUI's vault is the user's own API credential and is handed to `agy` the documented
  way (environment).
- **Sign-in from ClaudeUI (S7, owner ruling 2026-12-04).** ClaudeUI runs `agy`'s own `agy acp --login` in the
  background (`src/core/antigravity/agy-sign-in.ts`) and relays the one-time code the user types, once, to its
  stdin; it never stores or logs that code and never reads `agy`'s credential store. Success is `agy` exiting 0. In
  Settings the sign-in is a Subscriptions block feeding Antigravity only, never a provider-registry entry or a route.
- **Usage** is what `agy` reports over ACP (the prompt response's `usage`, `usage_update`) or prints through its
  own `agy usage`; there is no quota reader built on its token.
- **No proxying, no pooling.** `agy` is never the inference backend of another ClaudeUI component (the auto-mode
  judge, a shared provider, another engine). It may be a dispatch target. One user's `agy` sign-in serves only that
  user's sessions; remote access serves the host's owner (ADR-082 §7 unchanged).

Consequences: a feature `agy` lacks is built host-side or not offered. A change to the Terms is re-read before an
`agy` bump is adopted, and this section is revisited if §6 moves.
