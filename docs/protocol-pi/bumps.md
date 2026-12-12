# pi version-bump assessments

Per-bump compatibility assessments for pi, newest first. A bump's assessment is written here; the wire reference is in [README.md](README.md).

## 1.9.1 → 1.10.0 compatibility assessment (2026-12-12)

All six platform archives matched the [release checksums](https://github.com/earendil-works/pi/releases/download/v1.10.0/SHA256SUMS).
On macOS arm64, the isolated binary listed `openai-codex/gpt-6.3-astra` over RPC.
`set_model` and `get_state` confirmed low, medium, high, xhigh and max. The map
disables `off` and maps `minimal` to low. The picker honors explicit nulls,
including base tiers disabled by llama.cpp chat templates.

RPC framing, event types, CLI tool lists and retry/overflow patterns are unchanged.
Codemode now waits for pending namespaces at each lookup or call instead of using
`reachesTools` to discover dependencies up front. The bridge does not use that
API; nested calls still reach the tool gate through `ctx.executeTool`.

## 1.7.0 → 1.9.1 compatibility assessment (2026-12-12)

All six Windows, Darwin and Linux x64/arm64 archives individually matched the
[release SHA256SUMS](https://github.com/earendil-works/pi/releases/download/v1.9.1/SHA256SUMS).
`bun run update-pi` installed and verified the host archive in an isolated store.

- `vendor/pi-src/packages/coding-agent/` has no changes to `docs/rpc.md`, `src/modes/rpc/`
  or `src/cli/args.ts`. The plain `--tools` list still works. Prompt preflight now rechecks
  streaming after awaits; the host still serializes prompts. The system prompt names the
  selected model. Model rank and label affect fuzzy selection, not explicit model ids.
- `src/core/agent-session.ts` now emits `entry_appended` for extension `appendUsage`
  calls, using the existing usage entry with arbitrary kind. See [accounting](README.md#cache-warming)
  for deduplication, headline totals, child caps and the dispatch limitation.
- `vendor/pi-src/packages/ai/src/utils/{retry,overflow}.ts`: Bedrock throttling, upstream SSE
  failures and Gemini `MALFORMED_RESPONSE` are transient. Google AI Ultra allowance resets
  permit later resume under ADR-089; a model excluded from the plan cannot be fixed by resuming
  the same child, even on HTTP 429. OpenCode Go decoded-body overflow overrides gateway errors.
- pi now bounds stdio MCP shutdown at about 2.5 seconds; the host EOF grace is 3 seconds.
  MCP adds stateless 2026-07-28 negotiation and codemode adds `api()` lookup.
  A direct tool with provider-incompatible parameter names can be demoted to codemode.
  Restricted children explicitly exclude unlisted MCP tools and check nested calls at the bridge.
- `google-ai-ultra` is a native subscription id, registered separately from the ordinary provider
  list. Sign-in stays with pi. The 1.9.1 Codex catalog predates the upstream Astra 6.3 addition;
  a catalog refresh on December 12 still returned only the earlier Astra ids.
- Upstream 1.8 breaking changes: Windows Git Bash `getShellConfig()` uses environment transport;
  `SessionManager.open` without a custom directory defaults new sessions to cwd-based storage.
  ClaudeUI drives the CLI over RPC rather than calling these APIs. Custom OpenRouter chat image
  entries need `openrouter-chat-images`; `openrouter-images` now denotes `POST /images`.

## 1.6.0 → 1.7.0 compatibility assessment (2026-12-01)

No RPC command, event or field was added or removed: `docs/rpc.md`, `docs/session-format.md`
(session JSONL stays v3) and `modes/rpc/rpc-types.ts` are byte-identical. `cli/args.ts` and the
mixed `--tools` rule are unchanged, so the plain `send_message` appended to `--tools` is fine (the
name guard lives in `src/core/agents/agent-defs.ts`).

- **Retry patterns** (`packages/ai/src/utils/retry.ts`, identical at v1.6.1 and v1.7.0): new
  retryable patterns (`admission ceiling`, `rate increased too quickly`, status 525,
  `provider.?(?:is.?)?temporarily.?unavailable`, `"type":"api_error"`, `provider finish_reason: error`,
  `provider stopped with: error`, `returned an empty response`, `stopped before completing the response`,
  `ended the response before it was complete`, `connection to the provider was reset`,
  `reported a failure while generating the response`, `repeat the request later`), all ported into
  `src/core/pi/pi-agent-failure.ts`. Mistral's text changed to `Provider stopped with: error`, so a
  mirror left at 1.6.0 would have classified its transient failures as permanent. `overflow.ts`:
  `request_too_large` is now word-bounded, so `plugin_request_too_large` is not an overflow; ported.
- **`enableInstallTelemetry` and `PI_TELEMETRY` removed**: pi deleted the setting, the install ping
  and the env var. ClaudeUI removed the Settings "Install telemetry" toggle (and its search keyword)
  and `PI_TELEMETRY` from the probe env and the four gated pi suites. `enableAnalytics` stays.
- **Attribution headers** to OpenRouter, NVIDIA and OpenCode are now always sent; the removed toggle
  used to gate them too.
- **`models.json` errors** are now a stderr warning in RPC mode (ClaudeUI debug-logs stderr; no
  parser change).
- **Additive**: bash `fullOutputError` and `Usage.imageOutput`.
- **Windows shutdown** now reaps bash process trees on stdin EOF.
- **Copilot Claude models** can cache-warm; the existing usage ledger path records it.
- **Release assets:** same six names; every archive matched `SHA256SUMS`.
- **Gated suite:** 25 of 25 in 10 files, no skip, on the darwin-arm64 1.7.0 managed-store binary,
  model calls on `openai-codex/gpt-5.6-luna`, with the 1.5.1 credential recipe below (the `!command`
  now names the 1.7.0 binary). The real `auth.json`'s sha256 was unchanged after the run.

## 1.5.2 → 1.6.0 compatibility assessment (2026-11-23)

`git diff v1.5.2..v1.6.0`. No RPC command, event or field was added or removed; `docs/rpc.md`,
`docs/session-format.md`, `modes/rpc/rpc-types.ts`, `packages/agent/src/types.ts`,
`packages/ai/src/types.ts`, auth storage, the model registry and the settings manager are unchanged.
`cli/args.ts` changed only its help text, so the plain `send_message` appended to `--tools` is fine.

- **Retry patterns** (`packages/ai/src/utils/retry.ts`): four new retryable patterns
  (`connection.?closed`, bare socket codes `ECONNRESET|ECONNABORTED|ECONNREFUSED|ETIMEDOUT|EPIPE`,
  `connection reset by peer`, `websocket.?connection.?limit.?reached`); ported into
  `src/core/pi/pi-agent-failure.ts`, so a subagent that failed on a dropped connection stays
  resumable. `overflow.ts`, `core/tools/path-utils.ts`, `utils/paths.ts` and the MCP server-name rule
  are unchanged.
- **Session replacement in RPC** (`modes/rpc/rpc-mode.ts`): the extra `rebindSession()` after
  `new_session` / `switch_session` / `fork` / `clone` is gone, so `session_start` handlers run once
  (the bridge's MCP and skills failure notices fire once per fork/clone instead of twice). Startup and
  post-replacement diagnostics (e.g. "Could not restore model x/y") now go to stderr, which ClaudeUI
  debug-logs and keeps in the exit-diagnostic tail.
- **`get_last_assistant_text`** skips a message with `stopReason !== "stop"` and no text. ClaudeUI
  calls it on success paths only.
- **Abort mid-batch** (`packages/agent/src/agent-loop.ts`): every call not yet started now gets
  `tool_execution_start` / `end` and an "Operation aborted" result before the hooks run, so the bridge
  `tool_call` gate is not reached after an abort. ADR-090's `stopReason: "error"` path is unchanged;
  the line references in README "An abort during a tool batch" are to 1.5.x.
- **Models**: `openai-codex`'s default is now `gpt-6.2-sol` (ClaudeUI always passes a model); GPT-6.2
  has no `off` / `minimal` thinking levels and pi clamps them, so a subagent defined with
  `thinking: off` runs at the lowest level the model has.
- **find tool**: path patterns are anchored at the search path; containment checks `path`, not the
  pattern.
- **Bulk of the diff** is `apps/p2`, `apps/p3`, `apps/p2-mac`, `packages/chord` and `packages/durable`,
  none of which the pi binary ships.
- **Release assets:** same six names; every archive matched `SHA256SUMS` after download.
- **Gated suite:** 25 of 25, no skip, on the darwin-arm64 1.6.0 managed-store binary, model calls on
  `openai-codex/gpt-5.6-luna`, with the 1.5.1 credential recipe below. The real `auth.json`'s sha256
  and mtime were unchanged after the run.

## 1.5.1 → 1.5.2 compatibility assessment (2026-11-17)

`git diff v1.5.1..v1.5.2`. No RPC command, event, field, CLI flag or session-format change;
`docs/rpc.md`, `modes/rpc/`, `cli/`, `core/session-manager.ts` and `packages/agent/src` are
unchanged.

- **Missing session folder** (`main.ts`, `core/session-cwd.ts`): interactive pi now offers
  Continue / Fork / Cancel when a session's stored working directory is gone. RPC mode keeps the old
  path (prints `MissingSessionCwdError` and exits 1); ClaudeUI matches neither message. Offering the
  same choice through `--fork` is backlog (#269).
- **Anthropic OAuth version string** (`packages/ai/src/api/anthropic-messages.ts`): the
  `claude-cli/…` user-agent pi sends for `pi /login` Anthropic sign-ins moved to 2.1.322. ClaudeUI
  syncs only `openai-codex`.
- **Bulk of the diff** is `apps/p2`, `packages/chord` and `packages/durable`, none of which the pi
  binary ships; `packages/coding-agent` changed by about 350 lines (the prompt above and its tests).
- **Release assets:** same six names; every archive matched `SHA256SUMS` after download.
- **Gated suite:** 25 of 25, no skip, on the darwin-arm64 1.5.2 managed-store binary, model calls on
  `openai-codex/gpt-5.6-luna`, with the 1.5.1 credential recipe below unchanged. The real
  `auth.json`'s sha256 and mtime were unchanged after the run.

## 1.5.0 → 1.5.1 compatibility assessment (2026-11-10)

`git diff v1.5.0..v1.5.1`. No RPC command, event or field was added or removed; `docs/rpc.md`
changed only in its Shutdown section.

- **Shutdown** (`modes/rpc/rpc-mode.ts`): pi now waits for pending work (an MCP or provider token
  refresh) before exiting. Once a shutdown has started, a stdin EOF or a single SIGTERM/SIGHUP no
  longer interrupts it; a second signal exits at once. `ctx.shutdown()` while idle now exits right
  away. ClaudeUI's dispose (stdin EOF, tree-kill after `PI_DISPOSE_GRACE_MS` = 2 s) is unchanged:
  the `openai-codex` token is refreshed by ClaudeUI's CredentialSync, not by pi (owner, 2026-11-10).
  A refresh pi runs itself (vendors logged in with `pi /login`, pi's own MCP OAuth) that is still in
  flight 2 s after dispose can still be cut off.
- **Cache warming** default `"streaming"` → `"idle"` (see §Cache warming).
- **Retry patterns** (`packages/ai/src/utils/retry.ts`): one new retryable phrase, `cut short after
the reply had begun`; ported into `src/core/pi/pi-agent-failure.ts`.
- **MCP**: the server-name rule moved, unchanged, from `core/mcp-servers.ts` to
  `packages/mcp/src/config.ts`.
- Unchanged upstream files ClaudeUI ports: `core/tools/path-utils.ts`, `utils/paths.ts`; the edit
  tool's `details` shape (`{diff, patch, firstChangedLine?}`) is unchanged.
- The `anthropic` provider's default model is now `claude-opus-5-5`; ClaudeUI always passes a model.
- **Gated suite:** 25 of 25, no skip, on the darwin-arm64 1.5.1 managed-store binary, model calls on
  `openai-codex/gpt-5.6-luna`. **Credential recipe, corrected:** the isolated agent directory needs
  the `!command` in **both** files. The `models.json` `providers.openai-codex.apiKey` is what makes
  the provider count as configured (without it: `Model not found`), and an `auth.json`
  `openai-codex` `api_key` record is what the request uses (`auth.json` wins over `models.json` at
  request time; a placeholder there gives `Failed to extract accountId from token`). Same on 1.5.0
  and 1.5.1 (`model-registry.ts` unchanged). The command is `!/usr/bin/env
PI_CODING_AGENT_DIR=<real agent dir> <store>/pi/<version>/pi/pi auth check --provider
openai-codex --no-refresh --credentials`. The store's `<version>/pi` is a directory; the binary is
  `pi/pi` inside it. The real `auth.json`'s sha256 and mtime were unchanged after the run.

## 1.4.0 → 1.5.0 compatibility assessment (2026-11-04)

`git diff v1.4.0..v1.5.0` (all paths below at `v1.5.0`). Nothing under
`packages/coding-agent/src/modes/rpc` changed and `docs/rpc.md` is untouched, so the wire
ClaudeUI speaks — the command/event union, usage snapshots, `get_session_stats` — is the one
measured on 1.4.0. Every CLI flag ClaudeUI passes
(`--mode rpc`, `-e`, `--session`, `--session-id`, `--session-dir`, `--append-system-prompt`,
`--tools`, `--exclude-tools`, `--thinking`, the `--no-*` discovery flags) parses exactly as
before: `packages/coding-agent/src/cli/args.ts` changed only help text and one new environment
variable. The session file format is unchanged too; the
`packages/coding-agent/src/core/session-manager.ts` changes are behaviour fixes (a failed write is
rolled back instead of leaving an in-memory entry with no file line, path comparison is
case-insensitive on Windows, `fork` writes through one file handle).

- **Project trust is the host's (`--approve`):** `packages/coding-agent/src/main.ts:754-759` now
  resolves `trustStore.get(cwd) ?? !hasTrustRequiringResources`, where 1.4.0 had
  `!hasTrustRequiringResources || trustStore.get(cwd) === true` — so a saved "do not trust" in
  `~/.pi/agent/trust.json` wins even for a folder with no trust-requiring resources, silently
  dropping its `AGENTS.md`, skills and extensions. `resolveProjectTrusted`
  (`packages/coding-agent/src/core/project-trust.ts`) made the same change. ClaudeUI decides
  trust (the user opened the folder in the app), so every pi spawn now passes `--approve`
  (`src/core/pi/pi-locate.ts` `PI_APPROVE_ARGS`): it sets `projectTrustOverride = true`
  (`packages/coding-agent/src/cli/args.ts:241-242`) and pi skips its trust store and the
  `project_trust` extension event entirely. The bridge's `pi.on('project_trust')` handler is gone;
  the `--no-*` ephemeral spawns (model discovery, a side question) carry the flag too, which is
  harmless because it only covers project-local resources.
- **OpenRouter billed cost:** `packages/ai/src/utils/openrouter-cost.ts` now replaces
  `usage.cost.total` with OpenRouter's BILLED figure and sets
  `usage.cost.totalFromProvider = true` (`types.ts:485`); the four component figures
  (`input`/`output`/`cacheRead`/`cacheWrite`) stay catalog list-price estimates. ClaudeUI takes
  that total as the engine figure and the component sum as the list-price equivalent
  (`src/core/pi/message-cost.ts`), so an API-key OpenRouter turn bills what OpenRouter charged
  while a subscription still reads the list price. Absent or `false` (every session recorded
  before 1.5.0) keeps the old rule: pi's total is the equivalent. `get_session_stats` reports one
  cumulative `cost` with no such flag, so a resumed session's seeded base keeps the old rule.
- **Failure classification:** `packages/ai/src/utils/retry.ts` added Zhipu/Z.ai error code 1308
  (`'"code"\s*:\s*"?1308(?![0-9])'`) to the non-retryable provider-limits pattern, and
  `packages/ai/src/utils/overflow.ts` added the LiteLLM pre-call overflow text
  `/context window exceeded/i`. `src/core/pi/pi-agent-failure.ts` is re-synced to 1.5.0: a z.ai 1308
  quota stays resumable under ADR-089 and the LiteLLM overflow stays permanent.
- **Tool-argument validation (breaking upstream):** arguments are validated as JSON Schema by
  `@earendil-works/pi-schema` instead of TypeBox, and loosely typed arguments are coerced before
  validation — a `null` the model sends for a required string now arrives as `"null"` (it was
  `""`), a numeric string becomes a number, a single value becomes a one-item array. TypeBox
  features outside JSON Schema (`Type.Refine()`, `Type.BigInt()`, `Format.Set()` formats) no longer
  apply, and validation-failure text the model sees is pi-schema's (`- path: missing`). ClaudeUI's
  bridge tools declare plain JSON Schema, so nothing to re-port; handlers that read a string
  argument see `"null"` where they used to see `""`.
- **`setActiveTools` order:** `_applyToolLoadout` now keeps the tools that stay active in their
  existing order and appends newly activated ones, so an extension setting the same tool set in a
  different order no longer rebuilds the system prompt. ClaudeUI registers tools per load and does
  not reorder, so no change in behaviour.
- **Embedded Bun 1.3.14 → 1.4.4:** `.github/workflows/build-binaries.yml` builds the shipped
  binaries with Bun 1.4.4. The gated suite passes on the darwin-arm64 1.5.0 managed-store binary,
  25 of 25 with no skip (`pi-rpc` 7, `pi-resume-tools` 2, `pi-session-tools` 3, `pi-mcp` 3 and the 10
  model-call cases on `openai-codex/gpt-5.6-luna`), so the bridge's long-poll and the `-e` path hold
  under Bun 1.4.4.
- **Running the model-call cases (2026-11-04):** `PI_CODING_AGENT_DIR` points at an isolated agent
  directory; `vitest.config.ts` hands it to the integration project only. In that directory,
  `auth.json` carries an `openai-codex` entry (the tests' credential gate), and `models.json` sets
  `providers.openai-codex.apiKey` to `!/usr/bin/env PI_CODING_AGENT_DIR=<real agent dir> <pi> auth
check --provider openai-codex --no-refresh --credentials`. pi 1.5.0 does not treat an `api_key`
  record in `auth.json` as configuring `openai-codex`; the `models.json` key does. The command reads
  the real credential without refreshing it. The real `auth.json`'s mtime and size were unchanged
  after the run.
- **Also worth knowing:** the default OpenAI model moved from `gpt-5.5` to `gpt-6.1-sol` (only
  reachable when a session sets no model of its own; ClaudeUI resolves one before spawning), and the
  catalog moved to models.dev v2 with realtime/image-only models no longer offered as chat models.

## 1.3.0 → 1.4.0 compatibility assessment (2026-10-22)

- **RPC contract:** RPC commands/events, `docs/rpc.md` and CLI arguments are unchanged.
  No bridge protocol adaptation was required.
- **Resumed tools:** real RPC tests cover older transcripts with and without compaction:
  newly registered bridge tools activate, recorded removals stay inactive, and plan
  entry/exit toggles `exit_plan` while restoring the prior loadout. The compaction
  case fails on 1.3.0 because it reactivates a removed tool. The MCP suite resumes
  a recorded MCP selection before the bridge registers its server, then verifies
  declaration, execution and permission denial through the real bridge.
- **Failure classification:** the host mirror now uses bounded HTTP retry statuses,
  the new upstream/HTTP2/token-fetch/disconnected-stream errors, and anchored HTTP
  413 overflow matching (including hyphenated provider names). Business workspace
  admin limits remain resumable under ADR-089; this does not enable upstream
  automatic retries or alter sign-in routing. Classifier guards failed before
  the port and pass afterward.
- **Compaction:** `compaction.reserveTokens` now controls the trigger, so its helper
  describes when compaction starts. Summary output uses the model output limit.
  `branchSummary.reserveTokens` remains relevant and unchanged.
- **Catalog/API audit:** discovery and unavailable-model fallback remain host-owned;
  no static catalog was added for removed upstream models. ClaudeUI does not consume
  the changed `telemetry`, attribution-header hook or `resolveTranscriptTools` APIs.
- **Windows x64 verification:** all 22 gated tests pass across nine files with no skips,
  using an isolated agent directory
  and live entry-level `openai-codex/gpt-5.6-luna` calls, including approval, hosted
  tools, dispatch, subagents and fork/clone. The credential is supplied from the app
  vault only in child-process memory: isolated `auth.json` and provider `apiKey`
  reference an environment variable. Real credential file hashes and mtimes remain
  unchanged; no refresh or secret file copy occurs. All six platform archives were
  downloaded and checked against the release's `SHA256SUMS`; only Windows x64 was
  executed. The separate real-app verifier covers UI/session behavior.

## 1.1.0 → 1.3.0 compatibility assessment (2026-10-21)

`git diff v1.1.0..v1.3.0`. RPC mode and `docs/rpc.md` are **unchanged** across the
range (no diff under `packages/coding-agent/src/modes/rpc` or `src/cli/args.ts`), so
the wire ClaudeUI speaks — prompt/steer/fork/clone, the event union and the tool
list — is the same one measured on 1.1.0.

- **Extension API (1.2.0, breaking upstream):** `before_agent_start` is now a union
  on `messageType` (`"user"` carries `prompt`/`images`, `"custom"` carries the
  `triggerTurn` message), a run counts as busy while it starts (so
  `pi.sendUserMessage` requires `deliverAs`), and `pi mcp list --json` reports
  `resources: true` instead of resource counts. The bridge source uses none of
  `before_agent_start`, `sendUserMessage` or `mcp list --json`; its
  `pi.sendMessage(..., { deliverAs: 'steer' })` calls are unchanged.
- **Active tools on resume (1.3.0):** a resumed session keeps the tools it
  activated, with `--tools +name`/`-name` applied on top; an explicit `--tools`
  list, `--no-tools` or `--no-builtin-tools` still selects tools outright. The
  no-mixed-modifier rule from 1.1.0 stands (plain names and `+`/`-` entries cannot
  be mixed), and `TOOL_NAME_RE` still rejects a leading modifier.
- **Retry classifiers:** `retry.ts` widened three patterns — "The service
  **is temporarily** unavailable", "Provider returned **an** error" and gateway
  "unable to forward upstream" — and `src/core/pi/pi-agent-failure.ts` is re-synced
  to 1.3.0. `overflow.ts` is unchanged.
- **Provider/model behaviour:** thinking blocks from a previous model are dropped
  on model switch, OpenRouter lists only the models a key may use, and the
  `kimi-coding` base-URL override now needs `/v1`. ClaudeUI writes `models.json`
  through the shared provider adapter; no ClaudeUI-built entry targets
  `kimi-coding`'s base URL.
- **Live probe (2026-10-21):** the mixed-`--tools` refusal still fires on the
  1.3.0 binary (`pi --mode rpc --tools bash,+read` exits 1 with "tool names
  cannot be mixed with +name or -name entries"), so `TOOL_NAME_RE`'s rule stays.
  On Windows x64 the gated suite ran 11 tests with 9 skipped: the 9 are the
  model-call cases, skipped because no isolated `!command` credential was
  provisioned for this bump (the vitest setup moves HOME). The credential-free
  cases (`pi-rpc` 5, `pi-mcp` 3, plus 3 in `pi-session-tools`) pass; the
  model-call cases are owed.

## 1.0.4 → 1.1.0 compatibility assessment (2026-10-10)

`git diff v1.0.4..v1.1.0`. Of the contracts ClaudeUI consumes:

- **RPC, session files, extension runner:** `packages/coding-agent/src/modes/rpc/` and `core/session-manager.ts` are unchanged; `extensions/types.ts` only gains the two additive fields below. No command, event or hook is added, removed or reshaped.
- **`--tools` modifier entries (behaviour change):** `--tools` now accepts `+name`/`-name` entries that adjust the default selection (`settings-manager.ts` `getToolListError`, `cli/args.ts`). A list is either all plain names/patterns or _only_ modifiers; a mix is an error and pi exits 1 at startup (`Error: --tools: tool names cannot be mixed with +name or -name entries`, confirmed on the 1.1.0 binary). `--exclude-tools` is not validated. ClaudeUI's host-run subagents always append plain `send_message` to a definition's `--tools` list, so a `-foo`/`+foo` entry in an agent file would have failed every launch. `TOOL_NAME_RE` (`src/core/agents/agent-defs.ts`) therefore rejects a leading `+` or `-` (warned and ignored like any other non-tool-name entry; `-` stays legal inside a name). The same rule applies to `disallowedTools` (`--exclude-tools`) for consistency: there the entry could only ever have matched nothing.
- **Ported classifiers:** `retry.ts` gained `server_busy` and `servers are currently busy` (retried instead of ending the turn); `overflow.ts` is unchanged. `src/core/pi/pi-agent-failure.ts` is re-synced to 1.1.0 and classifies both as transient.
- **Standalone binary and `.env`:** the Bun-compiled binary no longer loads `.env`, `.env.local` and `.env.development` from the launch directory into pi's environment (upstream `1ffb6bd62`, #10473). The 1.0.4 standalone did, so a project `.env` could change pi's behaviour inside ClaudeUI; this is why the floor moved to 1.1.0.
- **Additive wire fields (typed in `pi-protocol.ts`, optional, not consumed):** `agent_settled.aborted` (an abort was requested during the run; `agent-session.ts` `_emitAgentSettled`), `tool_execution_end.durationMs` (`packages/agent/src/types.ts`) and `durationMs` on assistant messages (`AssistantMessageEventStream`, monotonic, absent on legacy and deferred results) and `toolResult` messages. Absent on older pi, so all are optional.
- **Not driven by ClaudeUI:** program status reporting (OSC 7501), codemode output format, classifier models, `pi mcp login --timeout`.

On Windows x64 the whole gated suite passes on the 1.1.0 managed-store binary, 16 of 16 (`PI_INTEGRATION_TESTS=1 bun run test:integration src/integration/pi`): the 8 credential-free cases (`pi-rpc` 5, `pi-mcp` 3) and the 8 model calls on `openai-codex/gpt-5.6-luna` (bridge 2, dispatch target 1, fork 3, hosted tools 1, subagent 1). As before, the run used an isolated `PI_CODING_AGENT_DIR` whose `openai-codex` credential is a `!command` (`pi auth check --no-refresh --credentials` against the real agent directory, read-only), so no token was copied to disk or refreshed. The vitest setup moves `HOME`, so without `PI_CODING_AGENT_DIR` the model-call files skip.

## 1.0.2 → 1.0.4 compatibility assessment (2026-10-06)

`git diff v1.0.2..v1.0.4` (51 commits; most of the 203 changed files are the new `pi-env`/durable packages and codemode, which ClaudeUI does not drive). Of the contracts ClaudeUI consumes:

- **RPC, session files, extension runner:** `packages/coding-agent/src/modes/rpc/`, `core/session-manager.ts`, `core/extensions/runner.ts` and `packages/agent/src/` are unchanged. `extensions/types.ts` adds one method to the pi-provided `ToolLoadout` (`getPromptGuidelines`). No command, event or hook is added, removed or reshaped.
- **CLI:** one flag added (`--no-mcp`), none removed. `--tools` and `--exclude-tools` now take `*` patterns, and a `--tools` list with no `mcp__` entry keeps pi's own MCP tools _registered_ (previously it dropped them); they stay undeclared to the model unless `tool_search` is allowed, and are reachable through `codemode`. ClaudeUI passes `--tools`/`--exclude-tools` only for host-run subagents with an explicit tool list (`pi-subagents.ts`): a definition naming `codemode` or `tool_search` can now reach pi-configured MCP servers, still behind the bridge's `tool_call` gate; a literal `*` in a definition's (dis)allowed tools is now a glob.
- **Provider ids (1.0.3, breaking upstream):** the Azure provider was renamed `azure-openai-responses` → `azure` (provider key in `auth.json`, `models.json`, `settings.json`; the api id and `AZURE_OPENAI_*` env vars are unchanged). ClaudeUI's API-key vendor list (`src/core/auth/pi-vendor-ids.ts`) followed. `openai-codex` is unchanged.
- **Auth:** a started OAuth refresh now completes and persists the rotated refresh token even when its request is cancelled (1.0.3), which can only reduce lost-refresh-token cases for ClaudeUI's fed `openai-codex` credential. Output files (truncated tool output, codemode images) are now user-only (0600).
- **Ported classifiers:** `retry.ts` gained 5 patterns (ChatGPT subscription limit/unavailable, "model is at capacity", HTTP/2 pending-stream cancel) and `overflow.ts` 1 (z.ai CN) since 0.87.1; `src/core/pi/pi-agent-failure.ts` is re-synced to 1.0.4.

Credential-free checks on the 1.0.4 managed-store binary: the RPC/command/skill integration cases pass (5 of 13; the 8 model-call cases are credential-gated and were not run), and a bridge load registers all eight ClaudeUI tools with no extension error.

## 0.87.1 → 1.0.2 compatibility assessment (2026-10-05, historical)

Source comparison covered the original tested tag, not only the intervening local checkout (`git diff v0.87.1..v1.0.2`), across RPC types/server, extension types/runner, CLI arguments, session persistence and auth/provider code. Of the contracts ClaudeUI consumes:

- **RPC commands/events:** no command or event type was removed or renamed. Three success responses gained required `data.disposition`: `prompt` (`handled | queued | started`), `steer` and `follow_up` (`handled | queued`). ClaudeUI's generic response envelope already accepts `data`, so this is wire-compatible. Optional, unconsumed additions include nested-tool `parentToolCallId`, structured tool output, assistant `thinkingLevel` and nested-call history.
- **Extension API:** the consumed hooks and actions (`tool_call`, `before_agent_start` (shared Claude skills, [skill-catalog.md](../architecture/skill-catalog.md)), `session_start`, `project_trust`, `registerTool`, `registerCommand`, `sendMessage`, `getActiveTools`, `setActiveTools`) retain their shapes. Seven API methods were added (`registerToolRenderer`, `getSettings`, `registerMcpServer`, `unregisterMcpServer`, `getMcpServers`, `registerVirtualModel`, `unregisterVirtualModel`) and none was removed. Two hook event types were added (`mcp_servers_change`, `provider_stream_event`); six optional fields were added across existing tool hook events (`parentToolCallId` on five event records and `structuredContent` on `tool_result`), plus `structuredContent` on the corresponding handler result. Tool definitions and execution context gained optional MCP/codemode metadata and nested execution; existing definitions remain valid. Source inspection found no built-in codemode/MCP/tool-search name collision with ClaudeUI's tools; a real 1.0.2 load also registered all eight ClaudeUI bridge tools together with no extension error. Explicit `-e` files still load under `--no-extensions`.
- **CLI/session/auth:** none of ClaudeUI's spawn flags was removed. `--provider` now requires `--model` (ClaudeUI never sends it alone), `--no-extensions` additionally disables built-ins, and `--models` ignores empty patterns. Session files now flush on the first user message rather than waiting for the first assistant reply; the existing history reader accepts the same entry union. `openai-codex` remains registered with the same credential/provider id, although upstream now labels it legacy beside a new `openai` ChatGPT OAuth route.
- **Prompt disposition is newly observable, not a new hang:** a no-op extension command returned success and no `agent_settled` on both 0.87.1 and 1.0.2; only 1.0.2 added `data: {disposition: "handled"}`. Clients can use the field to avoid waiting when no independent extension work starts, but the old behavior is a pre-existing limitation rather than a 1.0 regression. ClaudeUI's own `/cui-deliver` may deliberately start independent work, so `handled` alone cannot replace its settle tracking.

No adapter change was required by the source diff or credential-free real-binary smoke tests. The model-call integration cases remain credential-gated and were not run during this assessment; therefore this is measured acceptance of **1.0.2**, not a claim that every historical wire note was manually re-verified.

How ClaudeUI drives the [pi coding agent](https://github.com/earendil-works/pi) and what we
verified against the real binary. Everything here was probed on Windows against the pinned
standalone build (`src/shared/harness-manifests/pi.json#tested`). The **authoritative protocol reference for the
pinned version is pi's own docs at the pinned tag**: `vendor/pi-src/packages/coding-agent/docs/rpc.md`
(plus `extensions.md`, `providers.md`, `session-format.md`, `settings.md`, `skills.md`) — consult
those before theorizing, they are version-exact and offline. (Until ADR-082 §8 unbundled pi, the
same files shipped in the vendored payload's `docs/`; the release archive in ClaudeUI's store,
`~/.claude/ui/harnesses/pi/<version>/docs/`, still carries them.)

`vendor/pi-src` is the upstream source checkout at the tested tag (CLAUDE.md's rule for engine
sources; gitignored). Create or move it with:

```bash
git clone --depth 1 --branch v<pi tested version> https://github.com/earendil-works/pi vendor/pi-src
```

Key source locations (in `vendor/pi-src`): `packages/coding-agent/src/modes/rpc/` (RPC types + server),
`packages/coding-agent/src/core/session-manager.ts` (session files),
`packages/ai/src/auth/` (credentials), `packages/ai/src/providers/*.models.ts` (built-in catalog).
