# opencode 2.x wire protocol

How ClaudeUI talks to opencode 2.x ([ADR-097](../adr/opencode.md)): the pin, the
server lifecycle, the routes and events it uses, permissions, credentials, the inbox, the
`claudeui-xeng` plugin, the config it injects, and the contract suite that gates every pin bump.
Facts are for the pinned version and cite `vendor/opencode-src/...` at that tag. The
as-built decisions per slice are ADR-097's "As built" sections.

opencode 1.x is not supported: its adapter was deleted at slice S10a (ADR-097 "As built (S10a)").
What ClaudeUI still reads of 1.x is DATA 2.x migrated or still accepts: 1.x-shaped config files
(`src/shared/opencode-config-v1.ts`), 1.x tool names in a migrated session's history
(`content.ts`, the renderer's tool map) and the copy of ClaudeUI's 1.x ChatGPT sign-in 2.x
imported from `auth.json` (`credential-store.ts`).

## Pin

- opencode **2.6.5**, tag `v2.6.5`, commit `224ee6e2b793f63aec5e52a31f3a96ae7349a738` (verified
  against upstream's tag). The wire types come from the spec the 2.6.5 binary
  SERVES, not from upstream's committed `packages/protocol/openapi.json` (see Generated types;
  at 2.6.5, the served spec differs from the committed one in 16 added, 2 removed and 53 changed
  components, plus 102 changed operations: informational —
  upstream's committed spec names the encoded `Event.Version` literals by a hash of their shape,
  the served one by Effect's encounter order, `Event.VersionEncoded_<n>`, so every durable event
  that references one differs). The served spec is 647 schemas / 217 operations (2.5.1: 626 / 212; 2.4.3: 575 / 195; 2.4.1: 542 / 178;
  2.3.2: 532 / 173; 2.3.0: 515 / 170; 2.2.6: 511 / 170; 2.2.5: 363 / 169). At 2.2.6 it began naming every event
  payload as its own schema (`V2Event` and the `session_*` family; the events ClaudeUI consumes
  are still the hand-curated `events.ts`), added `Job` (`experimental.job.list`) and
  `Provider.CacheWarming`, and dropped `Event.SeqEncoded` / `PersistentPty.ReadLinesEncoded`
  (unused by ClaudeUI). Its `SessionLogItemEncoded` is the first schema to use `contentSchema`,
  which the generator now treats as an annotation like `contentMediaType`.
  **2.1.0 changed public contracts on purpose** (upstream's "Breaking changes"): provider replay
  data is `native` everywhere (`state`, `providerState`, `resultState`, `providerContext` are
  gone; tool parts carry one `native` that the result shallow-merges into), `Credential.Key.configuration` is removed in favour of `metadata`, summary compactions reference their first
  retained message as `metadata.keepID` instead of `recent`, compaction windows moved to
  `native.messages`, and the transitional `session.compacted` event is gone. The served spec also
  gained the `Voice` and `PersistentPty` groups, session archiving events
  (`session.archived`/`session.unarchived`), provider `encoding`/`compatibility` settings and
  `retryAfterMs` on `Session.StructuredError`. 2.1.2 was fixes only.
  **2.2.x is additive on the wire** (reviewed file by file at 2.2.5): `event.subscribe` takes an
  optional `types` filter (ClaudeUI sends none — every event, as before); the `Artifact` events
  join the feed (uncurated: unknown types are ignored, never an error); `schedule`/`artifact`/
  `usageLimits`/`persistentPty`/`voice` groups and a `Model.Type` (`chat`/`decision`/`image`),
  provider `cache` settings and a `claude-agent` provider id arrive; the inbox gains opt-in
  `MediaUser`/`MediaInfo` payloads (only for clients that set `experimental-media-uri` — ClaudeUI
  does not) and an unused `Session.Event.Source` struct goes away. Two behaviour changes that
  reach ClaudeUI: `execute` hidden no longer hides the Code Mode tools (they become DIRECT
  tools — §Permissions) and `credential.create` boots the global-config location (§Credentials);
  `session.interrupt` now 404s an unknown session, which every caller already tolerates (they
  race it against a session that may be gone). The generated schema renames are internal
  (`Session.Message.Native_1..4` → `Native`, `Form.Fields_1..3` → `Form.Fields`).
  **2.2.6 is additive too** (event sources reviewed: only `packages/schema/src/provider.ts` changed,
  adding `Provider.CacheWarming` and `Cache.warming`; `provider.updated` stays `EmptyData`): config
  gains `warming`, provider-cache `warming`, MCP `pool`, `experimental.all_flags` / `part_rows` /
  `codemode_vm` and the `websearch.use` policy action. Behaviour changes that reach ClaudeUI: an
  unreachable host (ENOTFOUND, EAI_AGAIN, ENETUNREACH, EHOSTUNREACH, ENETDOWN; not ECONNREFUSED)
  is retried for up to 1 h (`packages/core/src/model-retry.ts`); `read` of a `skill://` path asks
  `skill` and then `read`; `opencode_session_move` asks `external_directory` for a destination
  outside the project (ClaudeUI still denies the family, §Permissions); the server reads
  `OPENCODE_FLAGS` (`packages/core/src/flag/resolve.ts`), which ClaudeUI replaces at spawn.
  **2.3.0 changes behaviour ClaudeUI relies on** (event sources reviewed:
  `event-manifest`, `session-event`, `credential`, `provider`, `model`):
  - **Every subagent runs in the background** (`packages/core/src/tool/plugin/subagent.ts`; the
    `background` input and the foreground path are gone): the call answers at once with
    `metadata {sessionID, status: 'running'}`, and the child reports EACH idle round to its parent
    as a synthetic `<subagent sessionID state description>` inbox item that wakes it
    (`session/execution/subagent-report.ts`, `session/subagent-completion.ts`); `state="running"`
    when the round ended with the child's own background work (a shell, a grandchild) still
    running, which wakes it again later. A parent's interrupt no longer reaches its children
    (§Turns). ClaudeUI's mapping: ADR-111 §3/§4.
  - Handlers no longer wait for plugins (`bcaf561d94`; `AGENTS.md` "Plugin Loading"): a cold
    location answers its catalogs empty or partial, and `integration.list` (or `skill.list`) is no
    barrier any more. ClaudeUI polls `plugin.list` instead and refreshes on the `*.updated` events
    (§Requests, Catalog).
  - `session.generate` records its usage (`session.usage.recorded {source:'generate'}`), so a
    `/btw` on the chat's own session reaches the session cumulative (§Event feed, Usage).
  - Events: `credential.updated` names `{integrationID, credentialID}`; new durable
    `session.step.first-token` and ephemeral `experimental.mcp.event` (opt-in
    `experimental.mcp_events`), both uncurated.
  - Shell: the structured result's exit is `exitCode`; a stopped call fails with its output so far
    and `metadata {interrupted, notice, shellID}` (`shell/result.ts` `interrupted`); a user's
    interrupt first asks running tools to stop, for up to 5 s (`runner/step.ts`
    `COOPERATIVE_STOP`; only `shell` cooperates, settling ~0.5 s after its stop).
  - Small: `agent.list` drops `ServiceUnavailableError` from its errors; `POST …/fork` writes a
    synthetic fork-notice row (`plugin/fork-notice.ts`; history skips it); config gains
    `experimental.shell_timeout_background`/`console_watches`/`mcp_events`, provider `tls` and model
    `freeform`, and `experimental.codemode_vm` is a leftover (ClaudeUI writes none of these).

  **2.3.2 changes behaviour ClaudeUI relies on** (event sources reviewed: only
  `packages/schema/src/model.ts` changed, `Model.Type` gains `video`; no event ClaudeUI maps
  carries one):
  - **Compaction summaries are written in the background by default** (`compaction.background`,
    default on; the `background_compaction` flag is gone; `core/src/session/compaction.ts`
    `precompute`, started as a turn's last step completes or before a step, `session/runner/llm.ts`).
    The summary request is billed when it finishes, usually after the turn: the idle
    `session.usage.updated` holds it, and the compaction that later swaps the summary in carries
    the same figures again on `compaction.ended` (§Event feed, Usage: counted once). A summary that
    is never used still costs its request.
  - **A foreground shell that reaches its timeout moves to the background**, always (the
    `shell_timeout_background` flag is gone; `tool/plugin/shell.ts`): the call answers with a notice
    and `shellID`, the command keeps running, and its end wakes the session like a background
    command's. A foreground `timeout: 0` now means the 120 s default. Accepted (owner, 2026-11-23):
    a session no longer sits stuck on a hung command. Consequences: §Turns, §Dispatch targets.
  - **Automations replace schedules** (`tool/plugin/automation.ts`, `core/src/automation.ts`): the
    tools are `opencode_automation_create|list|pause|resume|delete` and a `/automation` command,
    turned on by `experimental.automations`, the old `experimental.schedules` (now an alias,
    `schema/src/config/flag.ts` `aliases`) or `all_flags`. An automation prompts a session of the
    project or a new child, or runs a Code Mode action without a model, on a timer or an MCP event;
    any server process runs the due ones (`server/src/process.ts`). ClaudeUI denies the family
    (§Permissions).
  - **CLAUDE.md is read as instructions** where a directory has no `AGENTS.md`, and
    `~/.claude/CLAUDE.md` when the global `AGENTS.md` is missing (`config/plugin/instruction.ts`,
    `instruction-discovery.ts`; off only with `OPENCODE_DISABLE_CLAUDE_CODE[_PROMPT]`). ClaudeUI
    leaves it on: an opencode session reads the instructions a Claude session would (owner,
    2026-11-23).
  - **A process a successful command left running survives the server** (opencode-pty 0.6.0,
    `packages/process-daemon/SPEC.md` "A successful command may leave background processes running
    untracked"; only a non-zero exit kills the process group). So `npm run dev &` in a shell call
    outlives ClaudeUI's quit; a background shell call (`background: true`) still ends with the
    server (§Server lifecycle, End).
  - The ChatGPT and OpenAI plugins read the stored credential at load without resolving or
    refreshing it (`plugin/provider/credential-settings.ts` `storedCredential`; §Credentials).
  - A reject still settles the session's other pending asks, but only those of the same message
    (`core/src/permission.ts` `reply`); every ClaudeUI card is answered on its own anyway.
  - A request that fails with no response of its own is a 500 with a JSON
    `UnknownError {message, ref}` body instead of an empty one (`server/src/middleware/defect-response.ts`);
    `OpencodeApiError` shows the message and ClaudeUI branches on the status only.
  - Small: a child's `<subagent state="running">` now comes from a snapshot of its outstanding
    work (`recovery.outstanding`, `session/subagent-completion.ts`) instead of the body text; the
    report's text is unchanged (2.4.0 wraps it as `<background-result kind="subagent" sessionID="…"
state="…" description="…">`; `content.ts` `subagentReport` reads both). Config gains `experimental.automations`/`video_generate` (an HTTP
    API, no model tool)/`full_codemode` (opt-in only, never by `all_flags`; with it `shell`,
    `edit`, `write` and `patch` become Code Mode tools — direct again, since ClaudeUI hides
    `execute` — and `webfetch` is not registered at all) and `compaction.background`;
    `experimental.shell_timeout_background`/`background_compaction` are gone, and a leftover key is
    dropped silently (`config/normalize.ts` copies only known keys).
    **2.4.2 and 2.4.3 change behaviour ClaudeUI relies on** (event sources reviewed: `server.connected`
    data gains an optional `stream` id; the union gains `experimental.push.updated` and the
    space-subscribed `experimental.space.*`, both uncurated; `Model.Type`, `Agent.Info.instructions`
    and descriptions otherwise — `protocol-v2/events.ts`). Routes are additive (experimental push,
    space, flag, browser tunnel and skill file). Built-in agent rules are unchanged except a new
    baseline `skill *@sha256:* ask` in every agent (§Permissions, §Dispatch targets: it maps to no
    rule on a dispatch target). Each change below is handled where it lands:
  - **Moving a session moves its children** and wakes each finished one to deliver the move
    (§Worktree moves).
  - **Tool hiding follows `PermissionPolicy.isActionDenied`**, and saved "always" rows are a
    fallback layer (§Permissions).
  - **A web fetch's "always" saves the site only** (`[origin, origin/*]`, #66000; §Permissions).
  - **Flagged direct tools**: `cd` and `machine_{copy,move,forward,unforward}` (flag `machines`) join
    `machine_list` in the deny list (§Permissions); `generate_image`/`generate_video` become Code
    Mode tools but stay direct while ClaudeUI hides `execute`; the `codemode_agents`, `mcp_skills`,
    `compaction_jobs` and `browser_stream_tunnel` flags arrive (only `todo` stays opt-in-only).
  - **A markdown agent's string `name` is its id** (#67051); ClaudeUI keeps it on save and drops it
    on a rename (`opencode-agents.ts`).
  - Accepted as is: sending to an archived session unarchives it; automations keep running after a
    failed run (no auto-pause) and an automation's shell timeout fails the call; a paired phone
    gets push notifications; an unborn git repo gets its own project id; Esc-takes-back is a
    client feature (no server change).

- **One pin.** The version is the harness manifest's `tested`
  (`src/shared/harness-manifests/opencode.json`); `scripts/generate-opencode-protocol.mjs` reads it
  and keeps only the reviewed commit (`PIN_COMMIT`), which it proves the tag still names. A unit
  test pins `manifest.tested` = `provenance.json#version` = `events.reviewed.json#version`.
- Source checkout: `vendor/opencode-src` at the tag (gitignored, like every `vendor/*-src`).
  The generator reads the pinned commit with `git show`, so the checkout's HEAD does not matter.
  It takes the first checkout holding the pinned tag, in order: `$OPENCODE_SRC` (or
  `$OPENCODE_V2_SRC`), `vendor/opencode-src`, `vendor/opencode-v2-src` (the checkout's name before
  S10), then the same two of the main checkout when run from an agent worktree.
- Floor = tested, ceiling `3.0.0`.

## Acquisition (ADR-082 §4, ADR-097 §1)

- npm: `@opencode/cli` (bins `opencode` and `opencode2`, both `bin/opencode.exe`, a placeholder its
  postinstall replaces with a hard link to the platform build on every OS) and one package per host,
  `@opencode/cli-<os>-<arch>` (`darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`,
  `windows-x64`, `windows-arm64`, plus `-baseline` / `-musl` variants). Each platform tarball holds
  two files, `package/package.json` and `package/bin/opencode[.exe]`; the darwin and windows
  tarballs also list the `package/` and `package/bin/` directories (4 entries; the linux ones 2,
  at 2.3.2). The installer keeps only the binary.
- ClaudeUI's managed copy: the installer reads `@opencode%2fcli-<os>-<arch>/<version>` from
  `registry.npmjs.org`, checks the tarball against npm's `integrity` and, for the tested version,
  the reviewed `integrity` and `binarySha256` in the manifest, and keeps only the binary
  (`~/.claude/ui/harnesses/opencode/<version>/opencode[.exe]`). Windows on arm64 still runs the x64
  build. `bun run ensure-opencode` installs the tested version; `update-opencode` reinstalls it.
- Provenance (2.0.24): every package's `repository` is `anomalyco/opencode`, maintainer `thdxr`,
  published by GitHub Actions through npm trusted publishing (OIDC); the darwin binaries are signed
  `Developer ID Application: Anomaly Innovations, Inc. (5NZ4Q7NXJ4)`.
- `--version` prints `opencode v2.3.2` (1.x printed the bare version; a source build without a
  version prints `opencode vlocal`). Detection reads both; a 1.x install is labelled too old
  ("opencode 1.18.34 is from the 1.x line; ClaudeUI uses opencode 2.x (2.3.2 or newer)"), and
  `opencode2` is searched on PATH beside `opencode`. Homebrew's `opencode` formula is a 2.x source
  build with the version stamped in (`OPENCODE_VERSION`), found at `<prefix>/bin/opencode` as
  System and labelled by its version like any other.

## Server lifecycle (`opencode-server-spawn.ts`, `OpencodeServerManager.ts`)

| What          | 2.x                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Command       | `opencode serve --stdio --hostname 127.0.0.1 --port 0` (never `--service`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Listen line   | The FIRST stdout line is JSON `{"url":"http://127.0.0.1:<port>"}`; only a loopback `http:` URL with a port is accepted                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Auth          | HTTP Basic `opencode:<password>`; the password goes in `OPENCODE_PASSWORD` (the legacy `OPENCODE_SERVER_PASSWORD` is deleted from the child env). In `--stdio` mode the server deletes both from its own env, so its tools cannot read it                                                                                                                                                                                                                                                                                                                     |
| Env           | `OPENCODE_CONFIG_CONTENT` (the injection, §Config; it holds secrets — never logged), `OPENCODE_DISABLE_AUTOUPDATE=1`, `OPENCODE_DISABLE_SHARE=1`, `OPENCODE_DISABLE_CLAUDE_CODE_SKILLS=1` (the plugin serves the Claude skill catalog); `OPENCODE_FLAGS` is replaced (see Managed policy). `OPENCODE_DISABLE_CLAUDE_CODE_PROMPT` is NOT set: 2.3.2 reads CLAUDE.md as instructions, as a Claude session does (owner, 2026-11-23). No `HOME`/`XDG_*` override: the data dir is SHARED with the user's own opencode (owner decision, ADR-097 §6)                |
| End           | Close stdin (the `--stdio` lease, as pi, ADR-092); a tree kill (`taskkill /T` on Windows) only if the process outlives 5 s. If ClaudeUI dies the pipe closes and the server ends anyway. Its shell daemon and the commands it still tracks end with it; a process a SUCCESSFUL command left running detached (`npm run dev &`) does not (opencode-pty 0.6.0, 2.3.2; accepted, owner 2026-11-23)                                                                                                                                                               |
| Keying        | ONE server per distinct config injection (`configIdentity`, a digest of bridged MCP + plugin dir + agent permission overlay), not per cwd: the directory travels per request. In practice one long-lived server per app; a cwd with a project-scoped Claude MCP server gets its own. A config change starts a new server for new leases; the old one ends at its last release (drained)                                                                                                                                                                       |
| Leases        | `acquire(cwd)` (turn-running: waits for the hosted tools and requires the plugin guard), `acquire(cwd, {waitForHostedTools:false})` (reads), `lingerMs` (a read lease keeps the server idle 60 s after the last release), `acquireIfRunning` (a background read that must never spawn)                                                                                                                                                                                                                                                                        |
| Release       | `releaseIfCurrent(cwd, conn)` — exact: a server's URL + password is unique per spawn, so a stale lease never releases a replacement. There is no cwd-only release                                                                                                                                                                                                                                                                                                                                                                                             |
| Death         | An unexpected exit fans out to `subscribeExit` listeners (exact per lease)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| First contact | Before a server serves anything that can activate a location, the credential store's proven-copy cleanup runs on it (S7); until it succeeds the server serves credential-route leases only (fail closed, `OpencodeCredentialCleanupError`). On 2.2.5 `list`/`remove`/`activate`/relabel do not activate a location, but `credential.create` DOES (it boots the global-config Location), so a create is refused until the cleanup has succeeded — in the store's own process and on a lease the manager vouches for (`ServerConnection.cleaned`); §Credentials |
| Readiness     | Per (server, directory): `POST /api/rpc/claudeui-xeng/tools` lists the registered `claudeui_*` tools; `acquire` waits (10 s cap, logged, never throws) until `claudeui_dispatch_agent` is there. Fallback: `GET /api/mcp` connected + 400 ms                                                                                                                                                                                                                                                                                                                  |
| Guard         | Per (server, directory): `POST /api/rpc/claudeui-xeng/guard` must answer `{permissionHook:true, mcpDirect:true, modelGate:true}` (plus `allowlistLoaded`, reported and logged, never required) within 10 s, else a turn-running `acquire` throws `OpencodePermissionGuardError` (fail closed; only `active` is memoized)                                                                                                                                                                                                                                      |
| Config reload | After a ClaudeUI config write: per server `POST /api/location/reload`, then readiness again — but never on a server with a running execution (a reload cancels pending asks and forms; opencode's own config watcher applies the files there, ~0.5 s)                                                                                                                                                                                                                                                                                                         |

## Requests (`OpencodeClient.ts`)

Every request carries `authorization` and `x-opencode-directory: encodeURIComponent(<dir>)`. A
request without the directory header is answered for the SERVER's cwd, never the caller's project.
Typed per operationId from the generated table; a non-2xx is `OpencodeApiError` (the operation's
error union when tagged), our timeout `OpencodeTimeoutError` (60 s; `generate` 240 s, under undici's
300 s `headersTimeout`).

| Area        | Routes ClaudeUI uses                                                                                                                                                                                                                             | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sessions    | `POST /api/session`, `GET /api/session/{id}`, `GET /api/session`, `PATCH /api/session/{id}`, `DELETE /api/session/{id}`, `POST …/agent`, `POST …/model`, `POST …/fork`                                                                           | `session.create` IGNORES the directory header: the client always sends `location:{directory}` (a child, `parentID`, inherits its parent's). `GET /api/session` is GLOBAL (every directory in the DB); `directory` narrows it, `parentID=null` keeps roots. `PATCH {permissions}` REPLACES                                                                                                                                                                                                                                                                                               |
| Turns       | `POST …/prompt`, `POST …/command`, `POST …/interrupt`, `GET /api/session/active`, `POST …/generate`                                                                                                                                              | `prompt`/`command` enqueue into the inbox and answer at once; the turn is followed on the feed. `active`: absent = idle. `interrupt?resume=true` lets queued steers run after the stop. `generate` is one transient completion (nothing written)                                                                                                                                                                                                                                                                                                                                        |
| Inbox       | `GET …/inbox`, `DELETE …/inbox/{id}`, `PATCH …/inbox/{id} {delivery}`                                                                                                                                                                            | See §Inbox                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Asks        | `GET …/permission`, `POST …/permission/{id}/reply`, `GET …/form`, `POST …/form/{id}/reply`, `DELETE …/form/{id}?message=`                                                                                                                        | Replies go to the ASKING session (a child answers its own asks). See §Permissions                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| History     | `GET …/message` (cursor paged; the client reads oldest first)                                                                                                                                                                                    | Rows: `user`, `assistant` (per step), `tool` parts inside assistant content, `idle` (a turn's end and outcome), `compaction`, `synthetic`, `agent-switched`, …                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Shells      | `GET /api/shell/{id}`, `GET /api/shell/{id}/output?cursor=`, `POST /api/experimental/job/{id}/cancel`                                                                                                                                            | 2.x pushes no shell output; `tool.progress` carries the `shellID` and ClaudeUI pages the output (it re-reads the bytes of a character cut at a page end; since 2.3.2 the server ends a page before such a character itself) A background shell's output panel pages the same route at the shell's own location (shell routes are location-scoped), and its Stop cancels its job (job id = shell id).                                                                                                                                                                                    |
| Catalog     | `GET /api/plugin` (the activation barrier), `/api/integration`, `/api/agent`, `/api/command`, `/api/skill`, `/api/model`, `/api/model/default`, `/api/provider`, `/api/mcp`, `GET /api/location`, `GET /api/config`, `POST /api/location/reload` | No handler waits for a location's plugins (2.3.0, `AGENTS.md` "Plugin Loading"): a cold location answers its catalogs empty or partial until they load. The client polls `plugin.list` until it lists one (25 ms apart, 5 s cap, never failing; upstream's `waitForPlugins`) once per directory before the first catalog read, and a live session or dispatch target refreshes its cached agents and slash menu on `agent.updated` / `command.updated` / `skill.updated` / `plugin.updated` for its location. `/api/model` can stay empty right after boot (`modelListIsAuthoritative`) |
| Credentials | `GET/POST /api/credential`, `PATCH /api/credential/{id} {label}`, `DELETE /api/credential/{id}`, `POST /api/credential/{id}/activate`, the integration OAuth flow routes                                                                         | See §Credentials                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Plugin RPC  | `POST /api/rpc/{rpcID}/{method}` (`{input}` → `{output}`)                                                                                                                                                                                        | The spec's params omit `{method}`; the client builds the path                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Events      | `GET /api/event` (SSE)                                                                                                                                                                                                                           | See §Event feed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

`GET /api/skill` lists every REGISTERED skill, while the `skill` tool offers only what the agent's
rules let through (`packages/core/src/skill.ts` `available`). So the skill list ClaudeUI shows is
filtered by the agents' own rules: a skill EVERY agent denies is left out. That is the `Browser`
skill (id `browser`), which upstream's browser plugin registers and then denies on every agent
(`packages/plugin-browser/src/connection.ts` at v2.2.5: `{action:"skill", resource:"browser",
effect:"deny"}` appended to each agent; only an attached desktop browser adds an allow, and
ClaudeUI never attaches one) — `command-skill-discovery.ts`. An unknown agent list filters nothing.
The `goal` command (`/api/command`, 2.2.x) stays listed.

### Goal (`opencode-goal.ts`, ADR-123)

The native goal plugin (`vendor/opencode-src/packages/core/src/plugin/goal.ts`, `packages/schema/src/goal.ts`)
is registered unconditionally, so it runs under `opencode serve --stdio`. State: `{id, objective,
status: active|paused|complete, reason?, rounds, maxRounds, stalls?, boot, updatedAt}`; caps (50 rounds, 3
stalls, 30 min wait) are upstream's. ClaudeUI reads it, never writes it except through the `/goal` command.

- Read: `POST /api/rpc/opencode.goal/get` `{input:{sessionID}}` → `{output: State|null}` (location by
  `directory`). Done on every feed `connected` (first and reconnected): the changed event is ephemeral, nothing
  replays it.
- Push: `rpc.opencode.goal.changed`, `data:{sessionID, goal: State|null}` (null = cleared) on the same SSE feed.
  Only the own session's id is applied.
- Mapped to `GoalState`: `complete`→`met` (`endedAt = updatedAt`), `rounds`→`checks`, `maxRounds`→`maxChecks`,
  `setAt` = the first `updatedAt` seen for that goal id; actions active `[stop,pause]`, paused `[stop,resume]`.
- `POST /api/session/{id}/command` for `goal` answers 500 `CommandExecutionError{command,message}` for usage
  text and refusals ("No active goal to pause."): `OpencodeSession` shows the message as a note and posts nothing
  (any other failure still falls back to the typed text as a prompt). A `/goal` produces no user row (the kickoff
  is synthetic; pause/clear write none), so it never raises `pendingCommandEchoes`; `/goal pause|clear` and a
  refusal start no turn, so the session is settled idle.

## Event feed (`opencode-event-stream.ts`, `protocol-v2/events.ts`)

- One feed per SERVER: every directory and session. Consumers filter by `eventSessionID(event)`.
- No replay. The reconnecting reader yields `{kind:'connected', reconnected}`; `reconnected:true`
  (or the first `connected` of a resumed session) means **re-read state**:
  `reconcileAfterReconnect` reads `GET /api/session/active` FIRST (a turn's idle row is written
  inside its terminal publish, before the execution leaves the active set), then messages,
  permissions, forms and the inbox for every followed session, and the S4 mapper applies them
  idempotently (by message, call, request, inbox and idle-row id).
- Liveness: a 15 s server heartbeat keeps the reader's 45 s stall watchdog quiet; a run of 8
  failed connects gives up (callers that must not give up pass `maxConsecutiveFailures: Infinity`);
  a 4xx other than 408/429 is fatal (the server is not the one we spawned).
- Consumed events (curated in `events.ts`; anything else fails `isOpencodeEvent`):
  - durable: `session.created`, `session.agent.selected`, `session.model.selected`,
    `session.renamed`, `session.moved{location.directory,projectID,subpath}` (a `session_move`
    or the TUI moved the session; the mapper reports the own session's new directory and
    `OpencodeSession` records or forgets its worktree entry, `cwd` unchanged),
    `session.permissions`, `session.deleted`, `session.inbox.enqueued/
delivered/cancelled/delivery.changed`, `session.execution.started/succeeded/failed/
interrupted{reason}`, `session.step.started/streamed/ended/failed`, `session.text.started/
ended`, `session.reasoning.started/ended`, `session.tool.input.started/ended`,
    `session.tool.called/success/failed`, `session.retry.scheduled`,
    `session.compaction.started/ended/failed`;
  - ephemeral: `session.usage.updated`, `session.text.delta`, `session.reasoning.delta`,
    `session.tool.input.delta`, `session.tool.progress`, `session.compaction.delta`,
    `permission.asked/replied`, `form.created/replied/cancelled`, `credential.updated/switched`,
    `provider.updated`, `model.updated`, and the catalog events `agent.updated`,
    `command.updated`, `skill.updated`, `plugin.updated` (no session: scoped by the envelope's
    `location`; §Requests, Catalog).
  - `rpc.opencode.goal.changed{sessionID, goal: State|null}` — the only `rpc.*` event read (other
    `rpc.*` stay ignored). See §Goal.
  - `shell.exited{id, exit?, status}` (ephemeral, no session): every end of a shell service
    command (`core/src/shell.ts` `finish()`, and `forget()` of a running one), whoever caused it.
    `shell.created`/`deleted` and `experimental.job.updated` stay unread.
- Facts the S4 mapper (`event-mapper.ts`) is built on: one assistant message per STEP
  (`assistantMessageID`); `text`/`reasoning` ordinals count per kind within a step;
  `tool.called` (with the real input) comes BEFORE the tool runs and before its ask; a subagent
  call links its child by `tool.progress.metadata.sessionID` (child events before the link are
  held), answers at once (2.3.0), and the child's own end is the run's notification; the child's
  `<subagent state>` reports reach the parent as synthetic inbox items, never shown; a turn ends with `execution.succeeded` / `failed{error}` / `interrupted{reason}`, and
  `interrupted{user}` (formerly `shutdown`) after an armed messageless reject or form cancel is a decline;
  an interrupt drops pending asks WITHOUT `permission.replied` (the mapper retracts them).
- Usage: `step.ended` carries the step's cost and DISJOINT tokens (cache subtracted from input,
  reasoning beside output); `session.usage.updated` is the session cumulative (it also counts what
  no step carries: title generation and, since 2.3.0, every `POST …/generate` — ClaudeUI's `/btw`
  on the chat's own session; the mapper reports the difference once, at a quiet point). A `/btw`
  asked before the chat has an opencode session runs on a throwaway session, whose usage is not
  counted.
- A compaction's request is on `compaction.ended`/`failed` AND in the cumulative. Usually it is
  billed inside the execution, so the mapper counts it on the compaction. A BACKGROUND summary
  (2.3.2's default) is billed when it finishes, typically while the session is idle, so the mapper
  has already reported it as overhead when a compaction swaps it in: the compaction then counts
  only what the cumulative cannot explain (accounted + its usage − cumulative, never more than
  overhead no earlier compaction claimed; `event-mapper.ts` `uncounted`), and a resume's seed is
  treated the same way. Live therefore totals the session's cumulative, as the cold line does
  (its compaction rows plus the remainder) in engine cost and tokens; the summary's tokens may show
  under the session's model instead of the compaction's, so when compaction runs on another model the
  per-model split and the re-priced equivalent cost (`opencodeCostInputs`) can differ between live
  and cold (`history-parity.test.ts` `background-compaction`). After a reconnect the headline can
  read low by up to the summary until the next `session.usage.updated`, and a child's discarded
  background summary is counted neither live nor cold.
- `credential.updated` names the one credential that was added, relabelled or removed
  (`{integrationID, credentialID}`, 2.3.0; `{}` before).

## Turns, the inbox and the queue (ADR-097 §9)

- Every prompt ClaudeUI posts carries its own inbox id `msg_claudeui_<32 hex>` (2.x requires the
  `msg_` prefix). Re-posting an id the session already has returns the first admission unchanged
  (idempotent); an id owned by another session is a 409.
- `delivery: 'steer'` folds the prompt into the running turn at its next step boundary (and starts
  a turn on an idle session); `'queue'` holds it until the turn ends. ClaudeUI posts every prompt
  as `steer` (ADR-053 §1 timing) and keeps ADR-053's queue card; take-back is `DELETE …/inbox/{id}`
  after the item's own POST settled — opencode answers 204 even for a delivered item, so the stored
  row (`GET …/message/{id}`) decides who won. `PATCH …/inbox/{id}` switches steer ↔ queue.
- Stop is `POST …/interrupt?resume=true` (queued steers still run). Since 2.3.0 it first asks the
  running tools to stop (5 s cap; a stopped shell call fails with its output so far). A teardown
  interrupts the own session and every child whose run is live, cancels ClaudeUI's undelivered
  inbox items, and waits (5 s cap, `TEARDOWN_GRACE_MS`) until `GET /api/session/active` lists none
  of them (`session-support.ts` `stopOpencodeSessions`): a server shutdown keeps a running
  execution's claim, and opencode would resume it headless on its next start.
- A foreground shell that reaches its timeout (120 s unless the call asks for more) moves to the
  background since 2.3.2: the call settles with a notice and the `shellID`, the turn goes on (and
  usually ends), and the command's end later wakes the session with its result, a turn of its
  own. In a subagent child that background work makes the round end `state="running"` (ADR-111 §3).
- A backgrounded shell call (`background: true`, or moved at its timeout) settles with
  `metadata {status: "running", shellID, pid}`; ClaudeUI lists it as a `local_bash` roster task until
  `shell.exited` (ADR-073 §7). The `<background-result kind="shell">` notice the model gets is no
  end signal: a quiet cancel (the `cancel` tool), a `wait` that took the result, and teardown skip
  it. A non-quiet `job.cancel` queues it as `state="cancelled"` and wakes the session (probed 2.6.5).
- A CHILD session takes the same `interrupt` (ADR-111 §4, `stopTask`): its job is cancelled and its
  `<subagent state="cancelled">` report reaches the parent, which it wakes (or joins its running
  turn). Interrupting an IDLE child (one waiting on its own background work) is a no-op upstream;
  ClaudeUI settles its card itself. A parent interrupt reaches none of its children (2.3.0: every
  child is a background one): they run on and their reports wake the parent later.
- `POST …/background` moves EVERY foreground job the session is blocked on (subagents, shells,
  commands) to the background and posts a synthetic "User requested … moved to the background"
  note; there is no per-job route, so ClaudeUI does not call it (ADR-111 §4).

## Permissions (ADR-097 §3; `permission-v2.ts`, `permission-keys.ts`)

- Rules are `{action, resource, effect}`, last match wins, no match = `ask`. Actions: `shell`
  (Claude `Bash`), `subagent` (`Task`), `edit` (also write/patch/apply_patch/multiedit), `read`,
  `glob`, `grep`, `webfetch`, `websearch`, `skill`, `question`, `external_directory`, `execute`
  (Code Mode), `opencode_<namespace>_<tool>` (the opencode built-ins), `generate_image` / `generate_video`
  (2.4.0; `experimental_image_generate` before),
  MCP tools as `<server>_<tool>`. Dead 1.x keys are dropped (`list`, `todowrite`,
  `doom_loop`, `lsp`, `batch`, …).
- Tool hiding (2.4.3, `permission/policy.ts` `isActionDenied`) over the flat agent-then-session rules
  matching the tool's action: start from `{ask}`; a rule with a universal resource (`*`, `**`, `* *`:
  `isUniversalPattern`) resets the reachable effects to its own, any other rule adds its effect. The
  tool is HIDDEN from the model iff what is left is exactly `{deny}`: a narrow deny after a `*` deny
  keeps it hidden, a narrow allow or ask keeps it offered (2.4.2 and before: only when the LAST
  matching rule was a `*` deny). ClaudeUI's copies are `v2ToolHidden` and the Settings `whollyDisabled`
  (one implementation, `actionHiddenByRules`). The user's saved "always" rows are a `fallback` layer
  that only settles an `ask`; they never turn a hidden tool visible or override a deny.
- **Since 2.2.0 hiding `execute` does NOT hide the Code Mode tools** (`packages/core/src/tool.ts`
  `snapshot`: "Without Code Mode its tools would be unreachable, so expose them as direct tools
  instead"): they are offered as DIRECT tools, and most carry no permission check of their own
  (`packages/core/src/tool/plugin/opencode.ts` at v2.2.6: `session_rename`,
  `worktree_create`, `worktree_list`, `models`; `worktree_remove` asks `edit`; `session_move`
  asks `external_directory` for a destination outside the project). So in EVERY mode
  ClaudeUI wholly denies `opencode_session_*`, `opencode_worktree_*`, `opencode_artifact_*`,
  `opencode_automation_*` and `opencode_schedule_*`, plus the EXACT ids `automation_create|list|pause|resume|delete|update`, `wait`,
  `opencode_list_mcp_events` and the flagged tools (`experimental.machines`; 2.4.3 `tool/plugin/machine.ts`, `cd.ts`) `cd`
  (moves the session's cwd, which ClaudeUI's path rules resolve against; its id has no `_`, so auto
  mode's `*_*` ask misses it), `machine_list`, `machine_copy`, `machine_move`, `machine_forward` and
  `machine_unforward` (no permission check at all) (`permission-v2.ts` `DIRECT_TOOL_DENY_RULES`,
  next to the Code Mode deny and moved last by `wireOrder`, so no user allow re-opens them) — the
  model must not rename or move the session, create or remove worktrees, publish artifacts or set
  up automations on its own. `opencode_models`, `opencode_list_mcp_resources` and
  `opencode_read_mcp_resource` stay available (they read), and the artifact/automation families
  exist only when the user enables those features (2.3.2 renamed `schedule` to `automation`; the
  schedule rule stays for an older server). 2.4.0 moved the automation tools out of the `opencode`
  namespace (`automation_*`) and turned them ON by default (config `automations`, default true); the
  new ids are denied by exact id, never `automation_*` / `machine_*` globs, because an MCP tool is
  `<server>_<tool>` and a glob would hide every tool of a user MCP server named `automation` or
  `machine`. `opencode_watch_mcp_event` is gone; `opencode_list_mcp_events` (always registered, only
  useful for an automation's MCP-event trigger) is hidden with them. The `/automation` command stays in the slash menu, as
  `/schedule` did: it only prompts the model, which has no automation tool to call.
- `experimental_image_generate` (`tool/plugin/image-generate.ts`, on by default since 2.2.2) is a
  paid model call the model can start without the user asking for an image: it asks in default,
  acceptEdits and auto, like `webfetch`, and is wholly denied (hidden) in plan mode. 2.4.0 renamed
  it `generate_image` (also asks `webfetch` for URL inputs and `edit` for `path`) and added
  `generate_video` (registered only while a video model is available); the old name is mapped ONLY
  in config files (`v1/config/migrate.ts` `renamedTool`), never in session rules, so a session rule
  naming it is inert on 2.4.x. ClaudeUI sends the same rules for all three names. A Claude agent
  with a `tools:` list always gets `generate_image` / `generate_video` denied (`claude-agent-shim.ts`).
  Built-ins and MCP tools share one id space (`<server>_<tool>`), so a user MCP tool whose id equals
  a built-in (`generate_image` from a server named `generate`, `automation_list` from `automation`)
  is gated as that built-in; the hidden ids are exact, never globs, to keep the rest of such a server.
- The shell PERMISSION resources come from 2.2.x's portable scanner (`core/src/shell/scan.ts`,
  `parse.ts` `scan`), not tree-sitter (2.1.2). An ordinary heredoc, `$(…)` and a compound command
  ARE analysed: a heredoc is ONE resource, the whole command text (body included); `$(…)` yields
  the outer statement AND the substitution as separate resources (`echo $(date +%Y)` →
  `echo $(date +%Y)` and `date +%Y`); `{ …; }`, `( … )` and `if … fi` yield their inner
  statements. Up to 2.3.x a command the scanner calls opaque (`alias x=y`: `dynamic-execution`; an
  unterminated quote) FAILED the call before any ask with `{"type":"unknown","message":"Portable
shell scanner cannot analyze command: <reason>"}`. 2.4.0 (`shell/permissions.ts`) asks
  `external_directory *` plus `shell <full command>` instead (the user is asked twice, accepted);
  the call still fails with the same `unknown` error (`UnverifiableError`), no ask raised, when a
  `shell` deny is reachable after the last universal `shell` rule (2.4.3: a narrow deny the `*` rule
  superseded no longer counts; 2.4.0 to 2.4.2: any `shell` deny rule). Contract cases `(b2)`/`(b3)` in
  `ruleset.contract.integration.test.ts` use an unterminated quote, opaque to both the bash and the
  PowerShell scanner. A foreground subagent result is no longer wrapped at all: subagents always run
  in the background and only the `<background-result kind="subagent">` report carries the envelope.
- Per-session rules ride `POST /api/session {permissions}` and `PATCH` (which REPLACES). The
  session ruleset ClaudeUI sends only tightens: mode gates (asks) → the user's compiled rules (no
  allows under auto; no mutating allows in plan) → plan enforcement → `{execute,*,deny}` and the
  five `DIRECT_TOOL_DENY_RULES` families → the
  `claudeui_dispatch_agent` ask, whole-category denies moved last.
- `external_directory` (a tool target outside the session dir AND its git worktree; resource
  `<dir>/*`, slashed, absolute): **since 2.0.25 no agent asks** (the baseline is `{*: allow}`;
  `explore` ends with an explicit `{external_directory,*,allow}`; the old own-directory allows are
  gone, `GET /api/agent` returns none). ClaudeUI's mode gates carry `{external_directory,*,ask}` in
  every mode, followed by allows for opencode's own directories (`own-dirs.ts`: data
  `shell/*/*` and `tool-output/*`, config, tmp from `GET /api/info` `paths.tmp` plus its
  `realpath` — the server tells the model the canonical one — and the plan agent's `<home>/.opencode/plan`), then the user's
  `additionalDirectories` allows (a dispatch target's scope too, since the ADR-108 amendment of 2026-10-24). The session rules follow the agent's, so the ask outranks
  `explore`'s allow for it and its children. ADR-097 §3, 2026-10-10 amendment.
- An ask is `permission.asked` (`Permission.Request`: `id`, `sessionID`, `action`, `resources`,
  `metadata`, `source:{type:'tool', messageID, id}` = the call, `save` = the "always" patterns).
  The reply is `POST …/permission/{id}/reply {decision:'once'|'always'|'reject', message?}`.
  **A reject WITHOUT a message ends the whole turn** (the call fails `aborted`, then
  `interrupted{user}`); with a message the call fails
  `permission.rejected` and the model reads the message. So every ClaudeUI reject and form cancel
  carries a message, and `OpencodeClient` refuses a blank one before sending. ClaudeUI never sends
  `always`: opencode's saved table is shared with the user's own opencode.
  A `webfetch` ask saves `[origin, origin/*]` since 2.4.2 (#66000), so ClaudeUI's host-side "Allow for
  session" (`session-allows.ts`) covers that site only (not `a.example.evil.com`, `a.example@evil.com`,
  another port or scheme). Redirect hops of a fetch are checked for `deny` only, never asked (unchanged).
- A deny rule answers server-side: the call fails `permission.rejected` "Permission denied:
  <action>" (no rule dump). Path resources are relative to the session dir for any file in it or
  its git worktree (`../x` from a sub-dir), absolute otherwise; ClaudeUI compiles deny/ask path
  rules conservatively to every form (`permission-paths.ts`).
- Children: a subagent child copies its parent's WHOLE session ruleset, after its own agent's
  rules, at creation. ClaudeUI PATCHes `childSessionRuleset(parent, agent)` on
  `session.created{parentID}`, on the child's `session.agent.selected` and on every parent
  re-apply (`child-rulesets.ts`, shared by chats and dispatch targets); a PATCH that fails twice
  interrupts the child and refuses its asks (fail closed).
- `subagent` asks with `resources:[agent id]`, `save:[agent id]`, no `metadata`: the call's input
  (`agent`, `description`, `prompt`, `model`, `sessionID`; 2.3.0 dropped `background`) comes from its
  `tool.called`, which is published before the ask. The depth check (`experimental.subagent_depth`,
  default 2) runs before the ask. `general` can delegate; `explore` cannot. Intermediate
  agent restrictions must hold even before the child's permission PATCH lands (ADR-111 §6).
  `websearch` asks with `resources:[query]`, `metadata` = input;
  `skill` with `resources:[id, id@version]` and `save:[id@version]` (MCP skills are no longer opt-in: a versioned skill,
  e.g. from an MCP server, is approved per version; since 2.4.4 ClaudeUI restores the removed baseline
  `{skill, *@sha256:*, ask}` before user rules, without translating it to other engines, `caller-restriction.ts`),
  after the skill lookup. Auto mode asks for all three
  (ADR-111 §2).

### Managed policy in 2.6.5

`permission.asked.metadata.required` requires a fresh human decision even when a local
allow or the auto judge would approve. A local denial still wins. Missing `save` alone
means the decision cannot be saved; it does not imply `required`. The managed server
disables cross-project memory jobs, shell secret injection and experimental join/wait
with `OPENCODE_FLAGS=-home_memory,-env_secrets,-subagent_join,-codemode_wait`. Join
can hold back the running reports used to rearm child cards. Disabling wait guidance
also keeps the model from being instructed to use a hidden tool. The hosted `claudeui` MCP server uses `pool:false` to keep connections
local to their location. Deny `classify`, `cancel` and `request_secret` by exact ID.

**Native config trust changed.** The `identities` flag is gone. A provider or MCP server can
resolve a command identity defined in project config even during model discovery, before any
tool request. This runs with the server's authority, outside tool approvals (`identity.ts`).
`identity_status` controls reporting only. Shared sign-ins belong to the identity, not to
ClaudeUI's vendor slot: exclude `identity:` methods from vendor sign-in and leave their
credentials to opencode. For ordinary OAuth, display an attempt's `notice` before launching
the browser or polling the callback.

Resolve the provider at the session's location before a turn or a queued model switch.
Only a confirmed identity skips the personal freshness check; only a confirmed vendor
route can request personal credential recovery. `session.step.started` and stored
assistant rows identify the credential used by a step. Identity tokens and environment
keys omit `credentialID`. For live chat steps, cold reload and backfill, only a match
with the current vendor row establishes personal ownership, including for a child
whose provider differs from its parent's.

Native MCP tools assert `*` as the permission resource. A parameter-specific deny or ask
therefore restricts the entire tool here; a scoped allow grants nothing. The existing
`opencode_session_*` deny includes the new session create and prompt tools.

For `mcp__*` restrictions, expand known server names and also match `*_*` against the
one-character resource `?`. This blocks calls from servers missing during discovery
without denying ordinary `external_directory` paths. An undiscovered tool can still be
offered, but its call is checked. A flattened action name or one-character resource can
collide; ambiguity narrows access. The plugin preserves a primary agent's deny when
the fallback would ask. Because `opencode_models` has no native execution check, the
plugin enforces denies at `execute.before` even if an ask restores visibility.
An ambiguous wildcard server prefix in a native agent rule
restricts every MCP server on dispatch rather than guessing the first underscore.

## Forms

`form.created {form}` (the `question` tool): reply `POST …/form/{id}/reply {answer:{<field
key>: value}}` (a choice's OPTION VALUE, a list for a multiselect); dismiss
`DELETE …/form/{id}?message=…` — the message is mandatory for the same reason as a reject's.
Dispatch targets hide `question` (nobody can answer) and cancel any form that still arrives.

## The `claudeui-xeng` plugin (`resources/opencode/claudeui-xeng/`)

A DIRECTORY plugin (2.x ignores a plugin path that is a file, with only a warning), import-free,
default export `{id, setup(ctx)}`, listed in the injected `plugins` as `{package, options}` (the
options reach `ctx.options` in `setup`, which re-runs when opencode re-creates an idle-evicted
location, after an hour by default). Only the opencode ClaudeUI spawns loads it.

For OpenAI `gpt-6.3-astra` and `gpt-6.3-astra-fast`, the plugin supplies a default
`reasoningSummary: "auto"` on existing models only. Without it the default variant omits
`reasoning` entirely. Explicit effort and model settings still apply. Only readable summaries
produce thinking blocks; encrypted reasoning alone does not.

| Hook / RPC                    | Why                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `tool.hook('execute.before')` | Stamps `__xeng_caller_session` and `__xeng_call_id` into `claudeui_dispatch_agent`'s arguments (events keep the model's input). On `subagent`, gates the effective model (call `model` > a resumed same-agent child's model > the target agent's > a resumed child's own model when the new agent has none) against ClaudeUI's allowlist, read from the plugin entry's `options.modelAllowlist`; a thrown `Error` fails that call alone and the model reads its message (ADR-111 §5) |
| `permission.evaluate`         | Re-evaluates the CONFIGURED rules (agent, then session) read back by session id and keeps the STRICTER effect, so the user's saved "always" rows never answer ClaudeUI's gates; for a child it also holds the agent's own rules alone. Tighten-only; unreadable rules → `ask`; runs only when opencode's own deny check found no deny                                                                                                                                                |
| `mcp.transform`               | Sets `codemode:false` on every resolved MCP server in place, so the user's own servers are direct tools (Code Mode's `execute` stays hidden), without reading their headers or env                                                                                                                                                                                                                                                                                                   |
| `rpc claudeui-xeng.tools`     | Lists the registered `claudeui_*` tools (hosted-tools readiness)                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `rpc claudeui-xeng.guard`     | `{permissionHook, mcpDirect, modelGate, allowlistLoaded}` — every hook registered (the turn-running acquire requires the first three; `allowlistLoaded` = the plugin options parsed, only logged)                                                                                                                                                                                                                                                                                    |

## Hosted MCP and caller identity (ADR-097 §4; `mcp-http-host.ts`, `opencode-hosted-tools.ts`)

- ClaudeUI serves its hosted tools (`render_mermaid`, `create_mockup`, `show_mockup`,
  `dispatch_agent`, `list_models` — the allowlisted models a subagent may name, ADR-111 §5,
  `enter_worktree`/`exit_worktree` — §Worktree moves) as the `claudeui` MCP server per opencode server: Streamable HTTP on loopback,
  a static bearer, `oauth:false`, `codemode:false`; one MCP session per opencode location.
- opencode puts `_meta["ai.opencode/sessionID"]` on EVERY `tools/call`. It wins: the engine sets it
  outside anything the model or a plugin controls. The plugin's stamp is the fallback for a request
  without `_meta`; its call id (which keys live streaming to the tool card) is trusted only when the
  stamp's session agrees with `_meta`.
- A subagent CHILD calling `dispatch_agent` is named by `_meta` as the child; the hosted tool walks
  `parentID` (`GET /api/session/{id}`, up to 8 levels) to the ClaudeUI chat it descends from, and
  the dispatch belongs to that chat (its targets are disposed with it). No ClaudeUI ancestor → the
  call is refused.
- Mockups resolve their directory per call from the calling session (ClaudeUI's own, else the
  server's session record).

## Worktree moves

ClaudeUI's equivalent of Claude Code's EnterWorktree / ExitWorktree for opencode sessions.

**The route.**

- `POST /api/session/{id}/move {directory, delivery?: "steer"|"queue"}` answers 204 immediately.
  It does not wait for the move.
- The move is queued in the session inbox and applied at the next step boundary
  (`vendor/opencode-src/packages/core/src/session/move.ts`, `session/runner/llm.ts`). A session
  that is idle in a directory that no longer exists moves at once.
- Applying the move emits the durable `session.moved` `{sessionID, location:{directory},
projectID, subpath}`. One feed sees it, because `/api/event` is cross-location.
- A tool call already in flight finishes in the OLD directory. The next step re-drains in the
  new location's instance, and opencode tells the model "The working directory has been changed
  to …".
- The only checks on the target: it exists, it is a directory, and its instance starts. There is
  no permission check.

**After the move.**

- The location's project directory is the worktree root, so the main checkout is EXTERNAL:
  reading it raises an `external_directory` ask.
- Edit asks name worktree-relative paths, and AGENTS.md is reloaded for the new directory.
- Children created after the move inherit the new location. Existing children follow (2.4.2+,
  upstream #66215): after queuing the root's move, `session/move.ts` lists the children of the
  root's old directory (`store.list({directory, parentID})`), keeps those in the same
  `workspaceID`, and moves each one the same way, recursively. A child in another workspace is
  not moved, and a failed child move only logs a warning. A child resumed by `sessionID` after
  that is in the new directory.
- **A child's move.** Each child announces its own `session.moved` (its location is where it
  works now), and the order against the root's is not fixed (an idle child's comes first, a
  running child's at its next step boundary, after the root's). Since 2.4.5 an idle child
  emits only `session.moved`, with no execution wake or extra idle row.
  Upstream sends the parent no report for it (`subagent-report.ts`: a
  period with no assistant message reports nothing unless a Job promised a result). A RUNNING
  child gets no wake of its own: the move item is delivered at its step boundary inside its
  one execution, and the child ends and reports once, normally. Contract case:
  `worktree-move.contract.integration.test.ts`.
- The session's `permissions` survive the move unchanged.

**What ClaudeUI does** (`OpencodeSession`):

- **Identity and location.** `cwd` stays the session's identity (status, git, the session tools).
  `location` follows opencode and drives the ruleset, the user's settings, the host gates and the
  judge.
- **On `session.moved`:**
  1. The location is updated at once.
  2. The new directory is leased on the SAME server. `leaseSameServer` checks that the plugin
     guard and the hosted tools are active for that directory.
  3. The ruleset is rebuilt and PATCHed, and the other leases are released.
  4. Any failure fails closed: the session is interrupted and disconnected.
  5. Asks wait for the re-root to finish.
- **User settings after a move.** Deny and ask rules are the union of the spawn directory's and
  the location's settings. Allow rules come from the location's settings only.
- **Subagent children.** A child's ruleset follows where the child works
  (`ChildRulesetKeeper.onMoved`, from the child's own `session.moved`): on the root's location
  it gets its agent's rules again, anywhere else it keeps deny-all and its asks are refused on
  the host side. A child opencode did not move (another workspace, a failed move) stays
  deny-all. A running child is deny-all between the root's re-root and its own move (its next
  step boundary), so its tool calls in that window are refused: fail closed. Accepted residual
  (owner, 2026-12-01): its first step after the move most likely starts before the re-PATCH that
  follows its `session.moved` lands, so that step is offered no tools and the child may end its
  run there (before 2.4.2 it stayed deny-all for the rest of the run; #298). The catch-up after
  a reconnect forgets every child's location and re-reads it.
- **The move-only wake of a finished child** reopens no run and sends no second notification:
  the mapper reopens a finished child's run (or interrupts a user-stopped child again) only at
  the first work event of an execution (`session.step.*`, `text.*`, `reasoning.*`, `tool.*`,
  `permission.asked`, `form.created`), and an execution with none that ends clean (succeeded, or
  interrupted by shutdown) changes nothing. One that fails, or is interrupted otherwise, is
  reported as upstream reports it. A re-read decides from the rows (an assistant row since the
  turn began is work). Cold history agrees: an idle row with no assistant row since the
  previous idle does not end a run (`history.ts` `lastWorkIdle`).
- **Reconnect and resume.** Both lease the server's location. A move that happened while the
  feed was down is picked up at catch-up. If a worktree the session ENTERED was removed while
  the session was closed, the session moves back to its recorded original directory and shows a
  warning, as Claude Code's resume does. With no record to return to (the session started in
  that worktree, or ClaudeUI's removal dropped the record), it is refused with "no longer exists",
  matching Claude Code and X-Agents. It is never silently moved into the main checkout.
- **The hosted tools.** `claudeui_enter_worktree {name?|path?}` creates `<repo>/.claude/worktrees/<name>`
  on branch `worktree-<name>` (`createWorktree`, from origin's default branch), or enters an
  existing managed worktree of the same repo. `claudeui_exit_worktree {}` is keep-only and returns
  to the recorded original directory, only when this session entered the worktree.
  - They do not ask, which matches Claude Code. They are denied in plan mode, for subagent
    children and for dispatch targets.
  - Before posting the move, ClaudeUI PATCHes a transition ruleset. It adds the user's deny and
    ask rules compiled for the destination, and adds no allow. The new asks go before the
    existing denies, so a broad ask never overrides a narrow deny. The new denies go after them.
    That way, an absolute deny inside the destination holds before the re-root lands.
  - A queued move that the connection no longer tracks (after a teardown) is cancelled from the
    inbox on reconnect or resume.
- opencode's own `opencode_session_*` and `opencode_worktree_*` tools stay denied.

## Credentials (ADR-097 §5; `credential-store.ts`)

- Credentials live in opencode's DB (`/api/credential`), not `auth.json`. ClaudeUI owns rows
  `cred_claudeui_<slot>_v<n>` (keys: `{type:'key', key}`; ChatGPT:
  `{type:'oauth', methodID:'chatgpt-browser', refresh:'', access, expires: JWT exp + 24 h,
metadata:{accountID}}`) plus the sign-ins started from ClaudeUI (labelled
  `claudeui:signin:<hex>`). Automatic paths (vends, syncs, route removals, disconnect, quit) never
  touch other rows, except deleting ones PROVEN to be a copy of its own sign-in. An explicit user
  Remove of a provider deletes EVERY row of its integration, the user's included (ADR-097 §5
  amendment 2026-10-21): one `DELETE /api/credential/{id}` per row, inactive rows first and the
  active one last. A missing id is a no-op. Deleting the active row promotes the NEWEST remaining
  row; deleting the last row emits `credential.switched {credentialID: null}`. The provider leaves
  `/api/provider` on the running server unless an env var or an `activation: "enabled"` source
  keeps it.
- Rotation is replace, never PATCH (`PATCH` takes only `label`; a value is silently ignored, a
  re-POST of an id is a 409): POST the next generation `activate:true`, then DELETE the previous.
  2.x hot-reloads credentials (`credential.switched`); there is no recycle.
- opencode reads the active OAuth credential only when a LOCATION activates its plugins, never at
  boot. Of the credential routes, `list`, `remove`, `activate` and relabel never activate one;
  **`credential.create` does** (since 2.2.5: it boots the global-config Location,
  `packages/server/src/handlers/credential.ts`, loading the user's plugins). Up to 2.3.0 the
  ChatGPT and OpenAI plugins then RESOLVED the active connection at load, which can refresh it;
  since 2.3.2 they read the stored credential without resolving it
  (`plugin/provider/chatgpt.ts` and `openai.ts` `load`, `credential-settings.ts`
  `storedCredential`: "it never refreshes a token"), and a refresh can only come from a request
  that resolves it (a turn). The guard stays (defence in depth): the first-contact cleanup runs
  before any location request, and `OpencodeCredentialStore` fails a create closed until the
  cleanup has succeeded in this process and on a lease the manager vouched for
  (`credential-store.ts` `createGuard`, `OpencodeCredentialCleanupError`); every other credential
  operation is unchanged and needs neither.
- An expired ChatGPT bearer surfaces as `session.execution.failed {error:{type:'provider.auth'}}`.
- On 2.2.x a ChatGPT sign-in REPLACES openai's model list with the codex set and disables every
  model that is not newer than `gpt-5.5` (`packages/core/src/plugin/provider/openai.ts`:
  `major > 5 || (major === 5 && minor > 5)`; the list is `plugin/provider/chatgpt.ts`
  `fallbackModels`). A remembered `openai/gpt-5.5` therefore fails the turn with
  "Model unavailable" in ChatGPT mode, which is why the credential contract cases drive
  `openai/gpt-5.6-luna`.

## Config ClaudeUI injects (`opencode-server-config.ts`) and edits (S8)

- Injected (`OPENCODE_CONFIG_CONTENT`, 2.x keys only): `mcp.servers.<name>` (the user's Claude MCP
  catalog for the cwd + `claudeui`, all `codemode:false`), `plugins: [<claudeui-xeng dir>]`,
  `agents.<name>.permissions` (the mode-less overlay: `plan` denies the `general` subagent).
  Nothing else (no `experimental.continue_loop_on_deny`, no `autoupdate`).
- The user's own config stays theirs (ADR-028). ClaudeUI's editors write 2.x keys only and read
  both shapes (2.x normalizes a 1.x file in memory); see ADR-097 §6 "As built (S8)" for the key
  mapping (`agents`, `system`, `permissions`, `request.body`, `capabilities.input`, `variants`,
  `providers`, `experimental.policies`, …). `src/shared/opencode-config-schema.json` is generated
  from the pinned `Config.InfoEncoded`.
- A key a later pin drops stays in the user's file and is harmless: 2.3.2 dropped
  `experimental.shell_timeout_background` and `background_compaction`, which opencode now ignores
  (`config/normalize.ts` copies known keys only). The raw editor never renders `experimental` (a
  pointer to Session behavior), that pane edits only `experimental.subagent_depth`, and a write
  that touches `experimental` validates with `additionalProperties:false` removed
  (`opencode-native-raw.ts` `prepareSchema`), so the leftover blocks nothing; a SET of a dropped
  key is refused. The new `compaction.background` (on by default) has no curated row; the raw
  editor shows `compaction` as a pointer too, so it is set in the file.

## Session list and history (ADR-097 §6, S9; `opencode-session-list.ts`)

- The sidebar lists every root session with ONE paged `GET /api/session?parentID=null` (global);
  archived sessions are left out, the cwd is `location.directory`. A DB created by 2.x has only
  `session_v2`, so there is no direct SQLite read any more.
- Dispatch targets and ClaudeUI's throwaways (`xeng-dispatch`, `side-question`, `agent-generate`)
  are not listed.
- Never blocks the panel: served from the last listing at once; ONE background refresh in flight at
  a time (concurrent triggers share it), at most every 20 s; a refresh that changed the list
  re-emits the merged directory listing once.
- Spawn policy `onInteraction` (owner, 2026-10-07): a refresh may start a server only for the first
  listing of the process, then only on an interaction (the sidebar opening, the app focusing — the
  renderer's `session:list-opencode` nudge) when the listing is older than 5 min. Otherwise it rides
  ANY running server (`acquireIfRunning(…, {anyConfig: true})`: the routes are global). A failed
  start or read backs off exponentially (40 s … 30 min). The usage reconciler never starts one.
  Not installed → [] and no server. History (`GET …/message` of the session and its children) and
  delete ride a running server and start one only when none runs.

## Dispatch targets (ADR-033 on 2.x, S9; `cross-engine-dispatcher.ts`)

- A target holds its OWN turn-running lease (released exactly) and a client scoped to the caller's
  cwd; the feed is shared PER SERVER. It is created with its ruleset (the session's
  `buildSessionRuleset` over the user's deny/ask rules only, then `{claudeui_dispatch_agent,*,
deny}` and `{question,*,deny}`), agent (`plan` in plan mode) and model in the body, titled
  `xeng-dispatch` (the usage reconciler skips it).
- A turn: re-apply the LIVE mode's ruleset (PATCH when changed, switch the agent; a mode switch
  mid-turn re-applies at once), the ChatGPT pre-turn gate, then an inbox prompt (`steer`) — never
  once a Stop or abort has fired. The turn has started when its own inbox item is DELIVERED (a fresh
  execution or one it joined); only a terminal output after that settles it. A success is held
  while a child the target launched has not ended its first round, is executing, or has a
  `<subagent>` report waiting in the target's inbox (`mapper.childWorkPending()`; 2.3.0 ends the
  launching execution on the launch, and the report wakes the target) — never for an idle child
  whose report said `running` (only its own background work, maybe a dev server, will wake it) —
  and settles on the end of the execution that took in the last of them; the turn's watchdog
  still bounds the wait. A give-up settles an idle child's run `stopped` (`mapper.settleGiveUp`).
  Nothing holds for the target's OWN shell: one that reaches its timeout moves to the background
  (2.3.2, §Turns), so the turn settles on the interim text the model wrote around it, and the
  command's end later wakes the target outside any dispatch turn — a stray turn, metered as its
  own row, whose answer nobody reads (accepted, owner 2026-11-23). The target's own S4
  mapper yields the text (the last own step that said something), the usage (every step, children's
  included; steps outside any dispatch turn are metered as rows of their own) and the asks.
- A subagent caller's own deny/ask rules (option a, `caller-restriction.ts`) join the target's
  rules on every target engine, only tighter, and are named to the judge.
- Asks: refused with a message when no dispatch turn is running (idle or draining); a form is
  cancelled with a message; a child's ask its own agent denies is refused; then
  the host pre-check (`host-precheck.ts`: user deny rules, plan mode, user ask rules); then
  ClaudeUI's judge under a judged auto parent, else a card on the dispatching chat. Replies go to
  the asking session, never `always`, every reject with a message.
- Stop/timeout/abort drain the target: wait for an in-flight prompt POST, interrupt the session and
  followed children, cancel that prompt's inbox item, interrupt any execution that starts meanwhile
  (bounded); the next turn waits for it. Dispose also deletes the session before releasing the
  lease. A server exit or a lost feed fails the turn in flight and drops the server's targets (their
  sessions deleted through the next live server); a creation across either rolls back.

## Generated types

`src/core/opencode/protocol-v2/` (the directory keeps its `-v2` name; the 1.x `protocol/` is gone):

| File                   | What                                                                                                                                                       |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `openapi.ts`           | GENERATED from the `GET /openapi.json` the pinned binary serves: every component schema as a type, plus `Operations` / `OPERATIONS` per operationId.       |
| `provenance.json`      | GENERATED: tag, commit, served-spec sha256, the reviewed binary (sha256 + manifest platform) that served it, generator version, the sha256 of each output. |
| `events.ts`            | HAND-CURATED: the SSE events ClaudeUI consumes (see above).                                                                                                |
| `events.reviewed.json` | The sha256 of every upstream file `events.ts` was transcribed from, at the commit it was reviewed against.                                                 |

```sh
bun run generate-opencode-protocol   # regenerate
bun run check-opencode-protocol      # fail on drift; prints + / - / ~ per type and operation
```

**Why the served spec.** Upstream stopped regenerating the committed
`packages/protocol/openapi.json` at 2.0.25: the schema sources moved (`Credential.External`, the
Compatibility flags, the policy actions) while the committed file did not. The binary's own
`GET /openapi.json` is generated from the running schemas, and it is what the binary ClaudeUI ships
actually speaks, so that is the input (owner ruling, 2026-10-10). The generator:

- resolves the binary like the contract suite (`OPENCODE_V2_BIN`, else the managed store's copy of
  `tested`, honouring `CLAUDEUI_HARNESS_STORE`), requires its SHA-256 to equal the manifest's
  reviewed `binarySha256` for this host and `--version` to equal `tested` BEFORE running it, and
  fails with "run `bun run ensure-opencode`" otherwise. `check-opencode-protocol` regenerates from
  it too, so it needs the binary as well;
- runs `serve --stdio` under a throwaway HOME/XDG, every proxy pointed at a refusing address,
  models.dev fetch and autoupdate off, fetches `/openapi.json`, ends the server by closing stdin
  (killed if it ignores that) and removes the home;
- refuses a document that names anything host-specific (the temporary home, the binary's path,
  this machine's home or temp directory, a drive-letter path, the user's name as a path segment);
- digests the spec with its keys sorted (`servedSpecSha256`), but emits types in the order the
  server wrote them, which matches upstream's source order, so a diff reads like the schema diff;
- records the binary's digest and manifest platform in provenance only. The generated files depend
  on the spec alone, so `--check` on another platform accepts a different reviewed binary that serves
  the same spec, and rejects a recorded binary the manifest never reviewed;
- prints an informational summary of component and operation names where upstream's committed spec
  differs from the served one (never a failure).

The event sources (below) are still read from the git checkout at `PIN_COMMIT`.

**Why the events are curated.** The spec types the SSE payload as an opaque JSON string
(`V2EventEncoded`; the server's own `/openapi.json` says the same). The payloads exist only as
Effect Schemas in `packages/schema/src`, and dumping them to JSON would mean installing and running
upstream's source tree. So `events.ts` transcribes the consumed events by hand and references the
generated component types wherever a payload is one (TokenUsage.Info, Permission.Request, Form.Info,
…). A bump that changes any transcribed source file fails generate and check until someone reviews
the upstream diff (the failure prints the `git diff` command), updates `events.ts`, and runs
`bun scripts/generate-opencode-protocol.mjs --accept-events`.

The unit test `src/core/opencode/__tests__/opencode-protocol-v2.test.ts` runs everywhere: it pins the
emitter, the host-neutrality and binary checks, and the drift report, checks the committed
`openapi.ts` against provenance, and regenerates byte-for-byte when the real managed store
(`CLAUDEUI_TEST_HARNESS_STORE`) holds the tested binary.

## Contract suite (the per-bump gate, ADR-097 §8.1)

`src/integration/opencode/` drives a real `opencode serve --stdio` against a localhost
fixture model (scripted by markers in the last user message — `harness/fixture-provider.ts`). It is
gated and skips cleanly without the gate:

```sh
bun run ensure-opencode   # the tested version into the managed store, once
OPENCODE_V2_INTEGRATION=1 bun run test:integration src/integration/opencode
```

The binary defaults to the managed store's copy of the manifest's `tested` (honouring
`CLAUDEUI_HARNESS_STORE`); `OPENCODE_V2_BIN=/abs/path/to/opencode` overrides it. The `OPENCODE_V2_*`
variable names (gate, binary, keep, version mismatch) and the `.cache/opencode-v2-it/` directory
predate the 1.x removal and keep their names; there is no other opencode integration suite (the
1.x one, `OPENCODE_INTEGRATION_TESTS=1`, was deleted at S10a).

- Every server runs with `HOME`/`XDG_*` under `.cache/opencode-v2-it/`, a refusing proxy in every
  proxy variable, models.dev fetch and autoupdate off, and on darwin under a loopback-only
  `sandbox-exec` profile. It is ended by closing stdin, and SIGKILLed if that fails.
- A failed test prints the redacted event sequence, the requests the model received, refused
  outbound attempts and the engine log, and keeps its `.cache/opencode-v2-it/<label>-*` directory
  (`OPENCODE_V2_KEEP=1` keeps all of them).
- The binary must report the pinned version; to try a candidate before bumping, add
  `OPENCODE_V2_ALLOW_VERSION_MISMATCH=1`.
- The ChatGPT credential case needs `sandbox-exec`, so it runs on darwin only.

What it covers, per file: the raw client and wire facts (`client`, `turn`, `inbox`, `permission`,
`form`, `mcp-identity`, `credential`, `credential-location` — which credential route boots a
location, `paths`, `ruleset`, `plugin-permissions`, `external-directory`, `direct-tools` — the
direct `opencode_*` tools, automations on, absent from the tool list the model is sent), the S4
mapper against recorded and live sequences (`mapper`, including a background compaction summary
counted once), and the production stack end to end — the server
manager (`server-manager`: readiness, `_meta` identity incl. a subagent child's, a second
directory, stdin-EOF end), the chat (`session`), credentials (`credentials-s7`), config
(`config`), the dispatcher with an opencode target (`dispatch`: judged ask → runs → returns, a
judge block as a reject with its reason, a card in default mode) and the session list (`session-list`:
two directories in one global listing, the directory filter, delete, history).

## Bump procedure

1. Fetch upstream tags into `vendor/opencode-src` and check the new tag out there.
2. In `src/shared/harness-manifests/opencode.json` set `tested` and `floor`, with each platform
   package's reviewed `integrity` and `binarySha256` (download, verify against npm, hash the binary).
3. Set `PIN_COMMIT` in `scripts/generate-opencode-protocol.mjs` to the tag's commit (check it
   against `git ls-remote origin refs/tags/v<version>`).
4. `bun run update-opencode` (the new `tested` into the managed store: the generator reads the spec
   from THAT binary, after proving its digest is the reviewed one), then
   `bun run generate-opencode-protocol`: review the drift report and the informational difference
   from upstream's committed spec; if an event source changed, review its `git diff`, update
   `protocol-v2/events.ts`, then `--accept-events`. The generated config schema
   (`src/shared/opencode-config-schema.json`) moves with it.
5. The contract suite above (twice, and once with `--maxWorkers=4`). Read the files the S4–S8 notes name as wire facts (mapper, credential
   resolution, config normalization, plugin hooks) for the release's changes. When the release changes
   what a chat streams, re-record the parity recordings (`OPENCODE_V2_CAPTURE=1` on the mapper
   contract file; `history-parity.test.ts` replays them) — 2.3.0 re-recorded all of them; 2.3.2
   added `background-compaction` (`-t` on one case records only its file).
6. Before a release: the Windows lifecycle/shell run (ADR-097 §8.2).
