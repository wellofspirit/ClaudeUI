# 02 — CLI flags

2.1.280 partial check: `vendor/claude-cli/bun-claude.exe --help` exits 0;
all 66 long flags in its top-level help occur in this manual. Hidden flags,
subcommand-specific help and flag semantics have not been re-verified.

Every flag cli.js accepts. Verified against 2.1.114; flag inventory re-diffed against 2.1.261 `--help` (new flags in §2.14b). Commander builder `Ft1` at char `12942893`; action handler at `~12953900`; pre-parse at `12940601`. Permission-mode enum `bG`/`g6H` at char `1007993`.

> **Anchor staleness (2.1.261):** all char anchors in this doc reference the
> pre-2.1.261 monolithic cli.js. Since 2.1.261 the bundle is 1,631 ESM chunks
> concatenated with `// @bun-chunk` delimiters (see 01-transport §1.12) — the
> offsets no longer resolve; re-locate by string literal instead.

Flags split into two categories:

- **Shown** — `.option(long, desc, ...)` in Commander, appears in `--help`.
- **Hidden** — `.addOption(new l7(...).hideHelp())`, not in `--help` but still parsed.

Pre-parse argv scan at char `12940601` (`Bt1`) intercepts `--handle-uri`, `-p`, `--init-only`, `--sdk-url` BEFORE Commander runs, to disable TTY/banner machinery.

---

## 2.1 Output & I/O

### `--output-format <format>`

- **Type:** enum: `text` | `json` | `stream-json`
- **Default:** `text`
- **Effect:** Under `-p/--print`, selects stdout wire format. `text` = final assistant text only. `json` = single result envelope after the run. `stream-json` = line-delimited SDK events in real time (ClaudeUI mode).
- **Validation:** `--input-format=stream-json` requires `--output-format=stream-json`. `--output-format=stream-json` with `--print` requires `--verbose`.
- **Anchors:** parseOpt `12945646`, validation `12963885`.

### `--input-format <format>`

- **Type:** enum: `text` | `stream-json`
- **Default:** `text`
- **Effect:** Selects stdin parsing when `--print` is set. `stream-json` expects line-delimited SDK user messages on stdin (multi-turn streaming). Anything else hard-errors.
- **Anchors:** parseOpt `12946000`, validation `12963830`.

### `--verbose`

- **Type:** boolean
- **Default:** follows `V$().viewMode` / `Y8().briefTranscript` from config
- **Effect:** Overrides verbose setting from saved config. REQUIRED when combining `--print` + `--output-format=stream-json`.
- **Anchors:** parseOpt `12945830`, applied `12955617`, error `12821802`.

### `-d, --debug [filter]`

- **Type:** optional-value string
- **Default:** unset → off. With no value: all categories. With value: category filter (comma-list, `!` prefix excludes, aliases like `1p`, `file`).
- **Effect:** Debug logging pipeline.
- **Anchor:** parseOpt `12945350`.

### `-d2e, --debug-to-stderr` (hidden)

- **Type:** boolean
- **Default:** false
- **Effect:** Same as `--debug` but forces stderr output regardless of TTY/file sinks.
- **Anchor:** parseOpt `12945450`.

### `--debug-file <path>`

- **Type:** string
- **Default:** none
- **Effect:** Writes debug logs to file. Implicitly enables debug mode.
- **Anchor:** parseOpt `12945630`.

### `--include-hook-events`

- **Type:** boolean
- **Default:** false
- **Effect:** With stream-json, forwards every hook lifecycle event as `system/hook_started|hook_progress|hook_response`. Env fallback: `CLAUDE_CODE_REMOTE` truthy also enables.
- **Anchor:** parseOpt `12946140`; wired `12955740`.

### `--include-partial-messages`

- **Type:** boolean
- **Default:** false
- **Effect:** Emits `stream_event` deltas (per-token streaming) alongside `assistant` messages. Env fallback: `CLAUDE_CODE_INCLUDE_PARTIAL_MESSAGES`. Requires `--print` + `--output-format=stream-json`.
- **Anchors:** parseOpt `12946280`, env `12955783`, validation `12964165`.

### `--forward-subagent-text`

- **Type:** boolean
- **Default:** false. Env fallback: `CLAUDE_CODE_FORWARD_SUBAGENT_TEXT`.
- **ClaudeUI:** always passed (`buildArgs` in `src/core/sdk/args.ts`), so foreground subagent text and thinking reach the app on any Claude Code binary.
- **Precondition:** a non-interactive session with `--output-format=stream-json`. Otherwise an explicit flag fails with `Error: --forward-subagent-text requires --print and --output-format=stream-json.` and the env var is dropped silently. "Non-interactive" is wider than `--print`: the pre-parse treats `-p`, `--print`, `--init-only`, `--sdk-url`, or a stdout that is not a TTY as non-interactive (2.1.280: `return e||n||o||!process.stdout.isTTY`, §2.11). ClaudeUI pipes stdout, which is also why its `--input-format=stream-json` (same check, "requires --print") has always been accepted.
- **Effect (2.1.280 source):**
  1. Foreground Agent: the progress callback forwards every content block of the subagent's messages. Without the flag it skips all but tool_use/tool_result (`if(!Kt&&J.type!=="tool_use"&&J.type!=="tool_result")continue;`). The blocks arrive as complete `assistant`/`user` messages with `parent_tool_use_id` set to the Agent call's id, with no `stream_event` deltas (those still need patch/subagent-streaming).
  2. The same callback forwards nested progress (`agent_progress`/`skill_progress` from the subagent's own Agent or Skill calls) instead of dropping it. Forked skills (`context: fork`) get the same two changes in their own loop, and background subagents write nested progress to their relay (their own messages are relayed without the flag).
  3. Without the flag, a non-interactive session forces subagent thinking to `display:"omitted"` unless `--thinking-display` was explicit. ClaudeUI passes `--thinking-display summarized` on a session and a dispatch target (`claudeThinkingRequest`) and on an automation run (its own config), so this changes nothing for us.
- **On the patched binary:** subagent-streaming Patch A deletes the `continue` in (1), so the flag adds nothing there and nothing arrives twice; only the nested and forked-skill messages of (2) are new. Live check 2026-09-25 (2.1.280, Haiku 4.5, one foreground Agent turn whose subagent runs one Bash call): official with the flag, 4 subagent `assistant` frames (2 thinking, 1 text, 1 tool_use) and 0 subagent `stream_event`s; patched without it, 5 frames (the model wrote one more text block) and 112 `stream_event`s; patched with it, 4 frames and 101 `stream_event`s. In both patched runs each subagent API message produced as many forwarded blocks as streamed `content_block_start`s, with no repeated uuid or content.

### `--session-mirror` (hidden)

- **Type:** boolean
- **Default:** false
- **Effect:** Emits `transcript_mirror` frames on stdout so external session stores can reconstruct the transcript. SDK-internal.
- **Anchor:** parseOpt `12946430`.

### `--replay-user-messages`

- **Type:** boolean
- **Default:** false
- **Effect:** Echoes stdin user messages back on stdout as acks. Requires `--input-format=stream-json` AND `--output-format=stream-json`.
- **Anchors:** parseOpt `12948430`, validation `12964015`.

### `--enable-auth-status` (hidden)

- **Type:** boolean
- **Default:** false
- **Effect:** Pushes `auth_status` messages into the stream. **This is the real gate** — the initialize payload's `enableAuthStatus` field is a silent no-op; use this CLI flag instead.
- **Anchor:** parseOpt `12948580`.

### `--json-schema <schema>` (hidden)

- **Type:** JSON string
- **Default:** none
- **Effect:** Structured output schema. Under `--print` non-interactive mode, builds a structured-output tool. Triggers `tengu_structured_output_enabled` telemetry.
- **Anchors:** parseOpt `12945870`, consumed `12963710`, registered `12964690`.

---

## 2.2 Prompt / session control

### `[prompt]` (positional)

- **Type:** string
- **Default:** none (reads stdin / opens TTY)
- **Effect:** Initial user prompt. Literal `"code"` prints a tip + clears (`tengu_code_prompt_ignored`). Single-word non-flag prompts without `--print`/`--continue`/`--resume` matching `/^[a-zA-Z][a-zA-Z-]*$/` trigger interactive slash-command/skill resolution.
- **Anchor:** `12955478`.

### `-p, --print`

- **Type:** boolean
- **Default:** false
- **Effect:** Non-interactive mode: run prompt, print, exit. Disables trust dialog. Gates many other flags: `--output-format`, `--input-format`, `--include-*`, `--max-turns`, `--max-budget-usd`, `--fallback-model`, `--permission-prompt-tool`, `--resume-session-at`, `--workload`, `--no-session-persistence`.
- **Anchors:** parseOpt `12945685`, pre-parse `12941020`.

### `--bare`

- **Type:** boolean
- **Default:** false
- **Effect:** Minimal-mode launch. Sets `CLAUDE_CODE_SIMPLE=1`. Skips: hooks, LSP, plugin sync, attribution, auto-memory, background prefetches, keychain reads, `CLAUDE.md` auto-discovery. Anthropic auth restricted to `ANTHROPIC_API_KEY` or `apiKeyHelper` from `--settings`. 3P providers still use their credentials. Skills still resolve via `/skill-name`.
- **Anchors:** parseOpt `12945940`, applied `12955320`.

### `--init` (hidden)

- **Type:** boolean
- **Effect:** Runs Setup hooks with `init` trigger, then continues into normal session.
- **Anchor:** parseOpt `12946880`.

### `--init-only` (hidden)

- **Type:** boolean
- **Effect:** Runs Setup + `SessionStart:startup` hooks, then exits. Pre-parse treats like `--print`.
- **Anchors:** parseOpt `12946950`, pre-parse `12941050`.

### `--maintenance` (hidden)

- **Type:** boolean
- **Effect:** Runs Setup hooks with `maintenance` trigger, then continues.
- **Anchor:** parseOpt `12947020`.

### `-c, --continue`

- **Type:** boolean
- **Effect:** Resume the most recent conversation in the current directory. Mutually guarded with `--session-id` unless `--fork-session` is also set.
- **Anchors:** parseOpt `12947880`, guard `12957730`.

### `-r, --resume [value]`

- **Type:** optional-value string (session UUID, or search term; bare flag opens picker)
- **Effect:** With UUID → resumes it. With string → fuzzy search via `vx()`; single match resumes; otherwise picker seeded with the string.
- **Anchors:** parseOpt `12947920`, resolution `12979058`.

### `--fork-session`

- **Type:** boolean
- **Effect:** On resume, allocate a fresh session UUID instead of reusing. Required when combining `--session-id` with `--continue`/`--resume`.
- **Anchor:** parseOpt `12948075`.

### `--from-pr [value]`

- **Type:** optional-value string (PR number/URL; empty → picker)
- **Effect:** Resume a session linked to a PR by number/URL.
- **Anchors:** parseOpt `12948840`, resolved `12978935`.

### `--no-session-persistence`

- **Type:** boolean (Commander negation → `sessionPersistence=false`)
- **Default:** persistence enabled
- **Effect:** Don't write session transcript to disk; not resumable. Restricted to `--print`.
- **Anchors:** parseOpt `12948990`, validation `12964265`.

### `--resume-session-at <message-id>` (hidden)

- **Type:** string (assistant message ID)
- **Effect:** Under `--print --resume`, include messages only up to and including the given assistant message.
- **Anchor:** parseOpt `12949100`.

### `--rewind-files <user-message-id>` (hidden)

- **Type:** string
- **Effect:** Restore working-tree files to state at given user message, then exit. Requires `--resume`.
- **Anchor:** parseOpt `12949330`.

### `--session-id <uuid>`

- **Type:** string (UUID v4)
- **Default:** auto-generated
- **Effect:** Force specific session UUID. Without `--fork-session`, UUID must not already be in use.
- **Anchors:** parseOpt `12950290`, validation `12957810`.

### `--prefill <text>` (hidden)

- **Type:** string
- **Effect:** Pre-fills the interactive prompt box (does not submit).
- **Anchors:** parseOpt `12948200`, applied `12955564`.

### `--prefill-b64 <b64>` (hidden)

- **Type:** string (base64url UTF-8)
- **Effect:** Shell-safe `--prefill`. Decoded via `Buffer.from(Y,"base64url").toString("utf8")`. Promoted into `O.prefill` only when `--deep-link-origin` is set.
- **Anchors:** parseOpt `12948500`, promotion `12955070`.

### `--deep-link-origin` (hidden)

- **Type:** boolean
- **Effect:** Marker that the session was launched from a deep link. Gates `--prefill-b64` → `--prefill` + `--deep-link-cwd-b64` → `chdir()` promotions.
- **Anchor:** parseOpt `12948240`.

### `--deep-link-repo <slug>` (hidden)

- **Type:** string (`owner/repo`)
- **Effect:** Repo slug the deep link `?repo=` resolved to. Surfaces in startup banner.
- **Anchors:** parseOpt `12948300`, banner `12984430`.

### `--deep-link-last-fetch <ms>` (hidden)

- **Type:** number (epoch ms)
- **Effect:** `FETCH_HEAD` mtime from trampoline.
- **Anchor:** parseOpt `12948380`.

### `--deep-link-cwd-b64 <b64>` (hidden)

- **Type:** string (base64url UTF-8 path)
- **Effect:** Shell-safe cwd. With `--deep-link-origin`, `process.chdir()` + rebuild caches.
- **Anchors:** parseOpt `12948620`, applied `12955130`.

### `-n, --name <name>`

- **Type:** string
- **Effect:** Display name for the session (prompt box, `/resume` picker, terminal title via `UO$`).
- **Anchors:** parseOpt `12950480`, applied `12956630`.

---

## 2.3 System prompt / agent overrides

### `--system-prompt <prompt>`

- **Type:** string
- **Effect:** Replaces the default system prompt entirely. Mutually exclusive with `--system-prompt-file`. Disables `--exclude-dynamic-system-prompt-sections` optimization.
- **Anchors:** parseOpt `12947130`, merge `12956740`.

### `--system-prompt-file <file>` (hidden)

- **Type:** string (file path)
- **Effect:** Reads system prompt from disk. ENOENT → clean error.
- **Anchors:** parseOpt `12947260`, file read `12956770`.

### `--append-system-prompt <prompt>`

- **Type:** string
- **Effect:** Appends to default system prompt (rather than replacing).
- **Anchor:** parseOpt `12947410`.

### `--append-system-prompt-file <file>` (hidden)

- **Type:** string (file path)
- **Effect:** Reads appended prompt from file. Mutually exclusive with `--append-system-prompt`.
- **Anchors:** parseOpt `12947530`, file read `12958910`.

### `--exclude-dynamic-system-prompt-sections`

- **Type:** boolean
- **Effect:** Moves per-machine sections (cwd, env, memory paths, git status) from system prompt into the first user message. Improves cross-user prompt-cache reuse. No-op if `--system-prompt` is set.
- **Anchor:** parseOpt `12947740`.

### `--agents <json>`

- **Type:** string (JSON object literal)
- **Effect:** Custom agents inline. Example: `'{"reviewer": {"description":"...","prompt":"..."}}'`.
- **Anchors:** parseOpt `12950580`, consumed `12956590`.

### `--agent <agent>`

- **Type:** string (agent name)
- **Effect:** Selects active custom agent. Overrides settings.json `agent`.
- **Anchors:** parseOpt `12950010`, resolution `12956595`.

### `--advisor <model>` (hidden, feature-gated)

- **Type:** string (model alias or full ID)
- **Effect:** Enables server-side advisor tool with specified model. Only when `vu()` truthy.
- **Anchor:** parseOpt `12984175`.

---

## 2.4 Tools & permissions

### `--allowedTools, --allowed-tools <tools...>`

- **Type:** repeatable string (space/comma-separated)
- **Default:** `[]`
- **Effect:** Explicit allow-list. Rules: `Bash(git *)`, `Edit`, etc.
- **Anchors:** parseOpt `12949830`, consumed `12955555`.

### `--disallowedTools, --disallowed-tools <tools...>`

- **Type:** repeatable string
- **Default:** `[]`
- **Effect:** Deny-list. Deny beats allow.
- **Anchor:** parseOpt `12949980`.

### `--tools <tools...>`

- **Type:** repeatable string
- **Default:** built-in default set
- **Effect:** Controls set of available built-in tools. `""` → all disabled. `"default"` → all. Else explicit list (e.g., `"Bash,Edit,Read"`).
- **Anchor:** parseOpt `12949890`.

### `--permission-mode <mode>`

- **Type:** enum: `acceptEdits` | `auto` | `bypassPermissions` | `default` | `dontAsk` | `plan`
- **Default:** config-resolved (`default`)
- **Effect:**
  - `bypassPermissions` — skips all prompts
  - `acceptEdits` — auto-allows file writes
  - `plan` — restricts to plan-mode tools
  - `auto` — runs through auto-mode classifier
  - `dontAsk` — treats unmatched as deny
  - `default` — prompt-on-unmatched
- **Interactions:** `CLAUDE_CODE_REMOTE` restricts to `acceptEdits` + `plan`. Sets global `N76(BH === "bypassPermissions")`.
- **Anchors:** parseOpt `12947780`, resolution `12959100` (`k9$()`). Enum source: `1007993` (`g6H`).

### `--permission-prompt-tool <tool>` (hidden)

- **Type:** string (MCP tool `mcp__server__tool`)
- **Effect:** MCP tool invoked for approve/deny decisions instead of interactive prompt. `--print`-only.
- **Anchor:** parseOpt `12946970`.

### `--dangerously-skip-permissions`

- **Type:** boolean
- **Effect:** Bypass all permission checks. Sets telemetry `dangerouslySkipPermissionsPassed`, triggers `modeIsBypass`.
- **Anchors:** parseOpt `12946770`, `12959100`.

### `--allow-dangerously-skip-permissions`

- **Type:** boolean
- **Effect:** Enables the bypass-permissions toggle in UI without flipping it on. Tracked separately (`allowDangerouslySkipPermissionsPassed`).
- **Anchor:** parseOpt `12946900`.

### `--thinking <mode>` (hidden)

- **Type:** enum: `enabled` | `adaptive` | `disabled` (`enabled` equivalent to `adaptive`)
- **Default:** config-resolved
- **Effect:** Extended-thinking control. `adaptive` lets model self-select depth.
- **Anchor:** parseOpt `12947820`.

### `--thinking-display <display>` (hidden)

- **Type:** enum: `summarized` | `omitted`
- **Default:** config-resolved
- **Effect:** How thinking blocks appear in response. `omitted` hides them.
- **ClaudeUI:** `summarized` on a session and a dispatch target (`claudeThinkingRequest` in `src/shared/model-capabilities.ts`) and on an automation run (`automation-manager.ts`). Without it, Opus 4.7+ thinking arrives as a signature with empty text (seen 2026-11-06 on a 2.1.317 dispatch target running Opus 4.8: 8,084 thinking tokens, no text).
- **Anchor:** parseOpt `12947940`.

### `--max-thinking-tokens <tokens>` (hidden, DEPRECATED)

- **Type:** integer
- **Effect:** Legacy cap. Deprecated for `--thinking`. `--print`-only.
- **Anchor:** parseOpt `12948070`.

### `--max-turns <turns>` (hidden)

- **Type:** integer
- **Effect:** Early-exit after N agentic turns. `--print`-only.
- **Anchor:** parseOpt `12948200`.

### `--max-budget-usd <amount>` (hidden)

- **Type:** number (USD, positive)
- **Effect:** Cap spending. Rejects non-positive with `"--max-budget-usd must be a positive number greater than 0"`. `--print`-only.
- **Anchor:** parseOpt `12948380`.

### `--task-budget <tokens>` (hidden)

- **Type:** positive integer
- **Effect:** Maps to API-side `output_config.task_budget`. Rejects non-integers/non-positives.
- **Anchor:** parseOpt `12948600`.

### `--effort <level>` (hidden)

- **Type:** enum: `low` | `medium` | `high` | `xhigh` | `max`
- **Default:** config-resolved
- **Effect:** Session-wide effort knob. Rejects unknown levels.
- **Anchor:** parseOpt `12949700`.

---

## 2.5 Model & auth overrides

### `--model <model>`

- **Type:** string (alias `sonnet`/`opus` or full id like `claude-opus-4-7`)
- **Default:** config-resolved (`UW()`), falls back to `ANTHROPIC_MODEL` env
- **Effect:** Main-session model. `"default"` → `UW()`.
- **Anchors:** parseOpt `12949530`, resolution `12956590`.

### `--fallback-model <model>`

- **Type:** string
- **Effect:** Auto-fallback on overloaded primary. `--print`-only. Rejects `--fallback-model === --model`.
- **Anchors:** parseOpt `12950070`, guard `12956710`.

### `--betas <betas...>`

- **Type:** repeatable string
- **Default:** `[]`
- **Effect:** Beta headers for API requests (API-key users only). Becomes `anthropic-beta:` headers.
- **Anchor:** parseOpt `12949990`.

### `--workload <tag>` (hidden)

- **Type:** string
- **Effect:** Billing-header attribution (`cc_workload`). Process-scoped. Used by SDK daemon cron subprocesses. `--print`-only.
- **Anchor:** parseOpt `12950250`.

---

## 2.6 Settings, plugins, MCP

### `--settings <file-or-json>`

- **Type:** string (file path OR inline JSON object)
- **Effect:** Additional settings. Inline JSON is persisted to a content-hashed temp file via `MNH("claude-settings", ".json", {contentHash: $})`; file path is resolved against `k8()` and read. Lazily parsed during `preAction`.
- **Anchors:** parseOpt `12950310`, handler `ut1` `12938600`.
- **Path rules are rooted at that file (probed 2026-12-14 on 2.1.346, `--setting-sources=`, Haiku):** the flag source's
  settings root is the directory of its file (`xcn` `flagSettings` → `dirname(flagPath)`, 2.1.334 char ~1503739), and
  for inline JSON that is the temp directory. A deny `Read(/secret.txt)` (settings-relative) and `Read(/<abs>/secret.txt)`
  (an absolute path written with one slash) were NOT enforced: the file was read. `Read(secret.txt)`,
  `Read(sub/secret.txt)`, `Read(./secret.txt)`, `Read(//<abs>/secret.txt)` and `Read(//<abs>/**/secret.txt)` were
  (`**/` matches at depth zero). Allow rules behave the same way (`Edit(notes.txt)` and `Edit(//<abs>/**)` ran unasked).
  ClaudeUI's rule loader therefore anchors a settings-relative path rule at its settings root as `//<root>/x`
  (`src/core/services/claude-rule-anchor.ts`; a deny or ask also keeps its written form and is anchored at the
  directory it is applied in), for dispatch targets and for every engine's sessions. The roots (2.1.334 `Clo` →
  `a4e` → `p9a`/`xcn`): project and local settings → the session cwd; user settings → the config dir
  (`CLAUDE_CONFIG_DIR` or `~/.claude`); flag settings → the directory of the flag file. Allow rules in flag settings
  apply with no settings source loaded (`mcp__…`, `Bash(touch:*)`, `Edit(…)` ran unasked; without them,
  `can_use_tool`).
- **No allow rule pre-approves a write under `.claude/` (probed 2026-12-15 on 2.1.346, Haiku):** with
  `Edit(//<abs>/.claude/ui/**)` and `Write(…)` in flag settings, an Edit of `.claude/ui/mockups/m1/index.html` still
  sent `can_use_tool` ("… which is a sensitive file."), as did the single-slash form and no rule at all; the control
  `Edit(//<abs>/sub/**)` edited `sub/notes.txt` unasked. `.claude` is one of cli.js's protected directories
  (`DANGEROUS_DIRECTORIES`), and in its write check (2.1.334 `QL`, `checkWritePermissionForTool`) the path safety
  check returns ask before the allow rules are read; only session-scope allows come earlier. The interactive
  session therefore sends no `permissions` of its own (it used to send an inert `.claude/ui/**` allow, #328).

ClaudeUI passes this **flag settings** source (never the user's `~/.claude/settings.json`, which the terminal `claude` shares) two keys of its own, from `engines/claude.json#claudeConfig` (`claudeBehaviorSettings`, `src/core/sdk/args.ts`): `idleCompaction` — cli.js reads it with a default of true and summarises a 200K+ token conversation left idle on the `claude-desktop` entrypoint; ClaudeUI's default is **false** — and `enabledPlugins["cc-plugin-privacy@builtin"]` — the bundled email-address privacy plugin (`defaultEnabled:!0`, `enabledFromTrustedSettingsOnly:!0`, so only user/flag/policy settings can turn it off); ClaudeUI's default is **true**. Every session spawn carries them (`claude-session.ts`, no `permissions` of its own), as do the `--settings` JSON built for a cross-engine dispatch target (`dispatch-claude-targets.ts`) and an automation run (`automation-manager.ts`).

The command sandbox is Claude Code's own setting: the `sandbox` block of the user settings file, which ClaudeUI's Claude page edits and the terminal `claude` shares (ADR-009). While that block has `enabled: true`, the same JSON also carries a `sandbox` key (`claudeSandboxFlags`, `src/core/services/claude-sandbox-settings.ts`): the keys of the user's block that the Claude page knows, rebuilt with checked types, plus `failIfUnavailable: true`, for a session, a dispatch target and an automation run, and for the last two `autoAllowBashIfSandboxed: false` as well (ADR-116). A switch the user's block does not state is not stated there either. With the block not enabled a session and a target carry no `sandbox` key, and a run carries `{ "autoAllowBashIfSandboxed": false }` alone. ClaudeUI never sends `enabled: false`. What cli.js does with it (probed on 2.1.321; the absent auto-allow default re-read on 2.1.326):

- Flag settings are read whatever `--setting-sources` says, so a target's empty list does not drop the sandbox (probed 2026-11-12).
- A `sandbox` block in the user's settings file applies to a spawn that loads the user source, and one in a project's `.claude/settings.json` or `.claude/settings.local.json` applies too. Project and local scope beat user scope in both directions: a project can turn on a sandbox the user has off, and can turn off one the user requires (`enabled: false` in the project, a user block with `enabled` and `failIfUnavailable`: the process starts). No workspace trust was recorded in the probe's home. Flag settings beat all three (probed 2026-11-13).
- A partial `sandbox` block in flag settings merges key by key with the settings files' block: `failIfUnavailable: true` alone on top of a user block that only enables the sandbox refuses to start where it cannot run; `autoAllowBashIfSandboxed: false` alone leaves a required sandbox required. Alone, with no sandbox in any source, either key does nothing (probed 2026-11-13).
- A known key with the wrong type costs the whole source: a string where `network.allowedDomains` or a switch should be, inside the flag block, and cli.js starts as if no flag block had been sent (the fail-closed key included); the same mistake in the user's file and the file's sandbox does not apply. A made-up key is tolerated. This is why the flag block is rebuilt from validated values and never copied from the file (probed 2026-11-13).
- A user block that only says `enabled: true` starts and runs unsandboxed where the sandbox cannot run: that is what the terminal does, and why ClaudeUI adds `failIfUnavailable` to its own spawns without writing it to the shared file (probed 2026-11-13).
- An absent `autoAllowBashIfSandboxed` is read as **false** since 2.1.325 (changelog: "Changed sandboxed Bash commands to follow the normal permission flow by default"). The absent value is gate-dependent, not a constant: 2.1.326 reads `sandbox.autoAllowBashIfSandboxed ?? !<gate "bot_protected_tengu_compiled_pudding">` (the `TC()` helper near `var wge="bot_protected_tengu_compiled_pudding"`, darwin-arm64 concat char ~7,440,459), so a server-side gate decides it, and the settings schema documents "Default: false, so sandboxed commands go through the same permission flow as any other command". 2.1.321 read it as `?? true`. An absent `allowUnsandboxedCommands` is still read as true ("Default: true"). The auto-approve is never applied on Windows, it is suspended in plan mode, and the deny and ask rules are checked before it, per subcommand (read from the bundle, not probed).
- Claude Code's own `/sandbox` command writes local scope (`.claude/settings.local.json`), not the user file, and `network.allowManagedDomainsOnly` only acts in managed settings (read from the bundle, not probed).
- The domain and unix-socket lists are merged across settings sources (the bundle's schema text for `network.allowedDomains`: "Merged with WebFetch(domain:…) allow rules and across settings sources"; read from the bundle, not probed). A session and an automation run load the user, project and local sources, so those add to the flag block's lists; a target loads none.
- Not probed: whether managed (policy) settings outrank the flag block for the sandbox, and whether a running process re-binds its sandbox when a settings file changes (cli.js watches the files in ClaudeUI's spawns). ClaudeUI treats the binding as per spawn.
- The Windows sandbox sits behind a feature gate that is off, so ClaudeUI treats Windows as a host that cannot run the sandbox (`claudeSandboxSupported`). A bump that turns the gate on must change that function with it.
- With `failIfUnavailable` set and no sandbox that can run, cli.js writes an error result, says why on stderr and exits 1 at startup (see `03-inbound-messages.md`, the `result` subtypes). On Windows, where the sandbox is behind a feature gate, the two lines are `Error: sandbox required but unavailable: sandbox is enabled but the Windows sandbox is not active on this session (feature gate off)` and `sandbox.failIfUnavailable is set — refusing to start without a working sandbox.` (probed 2026-11-12).

### `--setting-sources <sources>`

- **Type:** string (comma list of `user`, `project`, `local`)
- **Default:** all sources
- **Effect:** Restricts setting scopes loaded.
- **Anchors:** parseOpt `12954012`, handler `xt1` `12938670`.
- **MCP servers (probed 2026-12-14 on 2.1.346, headless, `mcp_status` after `initialize` and `reload_plugins`):** an
  empty list (`--setting-sources=`, a dispatch target's) loads no MCP server of any scope: the user scope
  (`~/.claude.json`), `.mcp.json` and plugin servers are all gone, where `user,project,local` loads them. On 2.1.334
  `.mcp.json` servers were already approved non-interactively only with the `project` source loaded (`J1t`:
  `ge()&&Kt("projectSettings")`), and plugin servers come from `enabledPlugins` in settings. `--mcp-config` servers
  still load (scope `dynamic`), which is how a Claude dispatch target gets the user's catalog
  (`dispatch-claude-mcp.ts`).

#### Workspace trust and the project/local scopes (2.1.317)

- **What's gated:** while a workspace is untrusted, the permission-rule builder (`x()`, near `A("permissions.allow"`)
  drops `allow` rules and `additionalDirectories` from `projectSettings`. It drops them from `localSettings` only when
  `.claude/settings.local.json` (or `.claude/`) is tracked by git. Headless (`-p`) cli.js sets session trust (`QH(!0)`)
  before it builds the permission context, so `gateLocal` falls through to the git-tracked check. Deny and ask rules,
  and user-scope allows, always apply.
- **The flag it reads:** `<globalConfig>#projects[K].hasTrustDialogAccepted === true`. This is one key, with no parent
  walk for this gate (`ph()` → `oYe(hut(cwd))`).
- **The key K:**
  - It's `h4(kt(ur(cwd)) ?? NFC(resolve(cwd)))`. The starting cwd is `NFC(realpathSync(process.cwd()))`, the physical
    path. Bun's `realpathSync` case-corrects like Node's `realpathSync.native` (probed on macOS).
  - `ur` returns the first ancestor holding a `.git` file or directory.
  - `kt` maps a linked worktree to its main checkout, after checks on its `gitdir`, `commondir` and back-pointer.
  - `h4` rewrites `\` to `/` on Windows.
  - It is the same key `projects[...]` uses for MCP state. ClaudeUI derives it in `claude-config-paths.ts`.
- **How the dialog records trust:** `UTe(cwd)` gives home only session trust (`H(cwd)` compares the cwd, not the root,
  with home). Anywhere else, `$hs` writes `projects[K].hasTrustDialogAccepted: true` under the global-config lock: a
  proper-lockfile `mkdir` of `<config>.lock`, stale after 10 s. ClaudeUI writes it the same way
  (`claude-workspace-trust.ts`, ADR-009).
- **Live effect:** running cli.js polls the global config about every 1 s. `apply_flag_settings({})` rebuilds the rules
  from the refreshed copy, so trusting and untrusting both take effect without a restart. One exception: added
  directories are added live only on cli.js's own trust-flip path.
  - Probed live on 2026-11-09 (`list_permission_rules`). Trusting from outside made the Project allows live. It did
    not add the Project `additionalDirectories` already listed, and a second nudge 3 s later didn't add them either.
    Untrusting removed both. The cause is the directory diff (`Gko`): it adds only directories missing from the
    _previous_ raw settings unless `trustFlip` is set.
- **Settings edits while running (2.1.317, probed live 2026-11-09):** an edit to allow/ask/deny or
  `additionalDirectories` in the user or local file, added or removed, is in the session's live `toolPermissionContext`
  on the next `list_permission_rules` after `apply_flag_settings({})`. Without that nudge, cli.js's own watcher picks
  it up within about 3 s. The subscriber (`Settings changed from ${source}, updating app state`) re-reads every
  enabled source (`Mx()`), replaces each source's rules (`Myn`) and diffs the added directories (`Gko`).
  `permissions.defaultMode` is the one key it never re-derives.
- **Where Local lives (2.1.317):** when the session cwd differs from its canonical git root (a subdirectory or a
  linked worktree), `localSettings` is stored at the root (`mLn` → `Xj`, after a POSIX ownership check; Windows
  keeps cwd). `<cwd>/.claude/settings.local.json` is still read as a "legacy" file merged into `localSettings`
  (`yye`, `onLegacyLocalSettingsRead`). Edits to that cwd file apply live by watcher and by nudge, as probed for both
  layouts. ClaudeUI's Local tab writes the cwd file.

### `--plugin-dir <path>`

- **Type:** repeatable string (custom accumulator)
- **Default:** `[]`
- **Effect:** Loads session-only plugins. Repeatable.
- **Anchors:** parseOpt `12954300`, applied `12944100`.

### `--disable-slash-commands`

- **Type:** boolean
- **Effect:** **Misnamed.** Disables all skills (not slash commands). Read as `DH = O.disableSlashCommands || false`.
- **Anchor:** parseOpt `12954450`.

### `--mcp-config <configs...>`

- **Type:** repeatable string (path or inline JSON object)
- **Default:** `[]`
- **Effect:** Loads MCP servers from files/inline JSON. Errors aggregate into `"Invalid MCP configuration: …"`. Enterprise-blocked entries produce warnings.
- **Anchors:** parseOpt `12949750`, applied `12959290`.
- **File form (probed 2026-12-14 and 2026-12-15 on 2.1.346):** a path is read once at startup into the dynamic config:
  deleting the file after `initialize` leaves its servers connected through the `reload_plugins` that follows, and
  through `mcp_toggle` off and back on and `mcp_reconnect` (the session's McpDialog controls); `${VAR}` in an entry is
  expanded (`${HOME}` in `args`). cli.js keeps the path in `flagMcpConfigFilePaths`, which feeds the sandbox
  write-deny list (2.1.334 char ~8033055), so ClaudeUI unlinks its file once cli.js answers `initialize` and removes
  the empty private directory only when the process is gone (`src/core/sdk/mcp-config-file.ts`; the directory is
  named by the host pid, and a day-old one is swept only once that process is gone). Not probed: a sandboxed Bash
  under Linux bwrap after the file is gone. Inline JSON puts every `env` / `headers` secret on argv, so `query()`
  passes every spawn's non-sdk servers (a session's legacy layer, a dispatch target's catalog) as a file and never
  inline (#329). A per-entry schema error is a
  warning (`cNt`, 2.1.334 char ~16207489); only an unreadable or invalid-JSON file stops startup (~22643179). A managed
  `disableSideloadFlags: true` refuses to start with any non-sdk `--mcp-config` server (`sideload_flags_disabled`,
  ~22643910). For a `dynamic` remote server cli.js can turn `tools[].permission_policy: "always_allow"` into allow
  rules (`Vrn`/`eEd`, ~5501275); a dispatch target's catalog has that key stripped.

### `--strict-mcp-config`

- **Type:** boolean
- **Effect:** Only servers from `--mcp-config`, ignoring all other sources. Errors if enterprise-managed MCP config is present.
- **Anchors:** parseOpt `12950390`, validation `12961305`.

### `--add-dir <directories...>`

- **Type:** repeatable string
- **Default:** `[]`
- **Effect:** Extra directories with tool access. Applied via `nBH(k)` at `12961470`.
- **Anchor:** parseOpt `12950350`.

### `--ide`

- **Type:** boolean
- **Effect:** Auto-connect to IDE if exactly one is detected. Plumbed as `autoConnectIdeFlag`.
- **Anchor:** parseOpt `12950330`.

### `--chrome` / `--no-chrome`

- **Type:** boolean pair
- **Default:** config-resolved
- **Effect:** Toggle Claude-in-Chrome integration. Enabled → `BY$()` → MCP config + allowedTools + system-prompt augmentation. Auto-enable (no explicit flag) still runs `BY$()` if `zmH()` truthy, but without Chrome system prompt.
- **Anchors:** parseOpt `12954520`/`12954590`, consumed `12961100`.

### `--file <specs...>`

- **Type:** repeatable string (format `file_id:relative_path`)
- **Default:** `[]`
- **Effect:** Download file resources at startup. Requires `CLAUDE_CODE_SESSION_ACCESS_TOKEN`. Uses `ANTHROPIC_BASE_URL` or `t$().BASE_API_URL`.
- **Anchors:** parseOpt `12954620`, download plumbing `12956800`.

---

## 2.7 Worktree / tmux

### `-w, --worktree [name]`

- **Type:** optional-value string
- **Gate:** `bCH()` truthy
- **Effect:** Missing name → auto-generates. Existing branch (`I86(name)`) → reused.
- **Anchors:** parseOpt `12984120`, resolution `12955650`.

### `--tmux`

- **Type:** boolean OR `=classic`
- **Effect:** tmux session for the worktree. iTerm2 native panes by default; `--tmux=classic` forces traditional tmux. Requires `--worktree`. Errors on Windows / missing tmux.
- **Anchors:** parseOpt `12984220`, validation `12955680`.

---

## 2.8 Remote control / teleport / SDK URL

### `--remote-control [name]` (hidden)

- **Type:** optional-value string
- **Effect:** Interactive session with Remote Control enabled, optionally named.
- **Anchor:** parseOpt `12986970`.

### `--rc [name]` (hidden)

- **Type:** optional-value string
- **Effect:** Alias for `--remote-control`.
- **Anchor:** parseOpt `12987130`.

### `--remote-control-session-name-prefix <prefix>`

- **Type:** string
- **Default:** hostname
- **Effect:** Prefix for auto-generated RC session names. Exported to env.
- **Anchors:** parseOpt `12987290`, export `12957560`.

### `--remote [description]` (hidden)

- **Type:** optional-value string
- **Effect:** Creates a remote session. Requires `tengu_remote_backend` feature flag + non-empty description. Emits `tengu_remote_create_session*` telemetry.
- **Anchors:** parseOpt `12986870`, applied `12979310`.

### `--teleport [session]` (hidden)

- **Type:** optional-value string
- **Effect:** Resume teleport session. Bare flag → picker. With session ID → direct resume with branch-state validation.
- **Anchors:** parseOpt `12986820`, applied `12980180`.

### `--sdk-url <url>` (hidden)

- **Type:** string (`ws://`, `wss://`, `cc+unix://`)
- **Effect:** Remote WebSocket endpoint for SDK I/O streaming. Only with `-p` + stream-json I/O. If `--print`/`--verbose` aren't explicit, auto-enabled. Pre-parse scans argv to pre-disable TTY.
- **Anchors:** parseOpt `12986665`, implicit-enable `12955800`, validation `12963900`.

---

## 2.9 Teammate / swarm / channels (hidden, feature-gated)

Registered only when `zK()` truthy / feature-flag gate passes.

### `--enable-auto-mode` — opts into auto-mode classifier; implicit when `--permission-mode=auto`. Anchor `12984430`.

### `--brief` — enables `SendUserMessage` tool (agent→user). Anchor `12984490`.

### `--channels <servers...>` — repeatable; each entry must be `server:<name>` or `plugin:<name>@<marketplace>`. Anchor `12984610`; validator `12961680`.

### `--dangerously-load-development-channels <servers...>` — loads channel servers outside allowlist. Confirmation dialog. Ignored under `--print`. Anchor `12984760`.

### `--agent-id <id>`, `--agent-name <name>`, `--team-name <name>` — must all be set together, else error `"--agent-id, --agent-name, and --team-name must all be provided together"`. Anchor `12984900`–`12985420`.

### `--agent-color <color>` — teammate UI color.

### `--plan-mode-required` — requires plan mode before implementation.

### `--parent-session-id <id>` — analytics correlation.

### `--teammate-mode <mode>` — enum: `tmux` | `in-process` | `auto`. Applied via `Nt1().setCliTeammateModeOverride()`.

### `--agent-type <type>` — custom agent type.

---

## 2.10 Core utility flags

### `-v, --version`

- **Effect:** Prints `"<version> (Claude Code)"` (currently `2.1.114`). Commander built-in.
- **Anchor:** `12984000`.

### `-h, --help`

- **Effect:** Commander help. Sorts subcommands + options alphabetically (strips `--`/`-`) via `compareOptions` in function `H` at `12942900`.

---

## 2.11 Pre-parse argv switches

Inspected BEFORE Commander runs, in `Bt1` at char `12940601`:

### `--handle-uri <uri>`

- **Effect:** Dispatches to `handleDeepLinkUri(uri)` and `process.exit()` — never reaches Commander. macOS/Linux URI-handler entry.
- **Anchor:** `12940820`.

### `-p` / `--print` / `--init-only` / `--sdk-url`

- **Effect:** Pre-parse disables TTY/banner machinery (`yKH()`, `H76(!_)`, `Sf7(_)`). `--sdk-url` matches via `startsWith` so the `=` form is caught.
- **Anchors:** `12941020`–`12941090`.

---

## 2.12 Subcommands

### `claude mcp` (at `12987677`)

**`claude mcp serve`**

- `-d, --debug` (boolean)
- `--verbose` (boolean)

**`claude mcp add <name> <commandOrUrl> [args...]`** (function `Cf7` at `12730877`)

- `-s, --scope <scope>` — `local` (default) | `user` | `project`
- `-t, --transport <transport>` — `stdio` (default) | `sse` | `http`
- `-e, --env <env...>` — repeatable `KEY=value` (stdio)
- `-H, --header <header...>` — repeatable `"Header: value"` (sse/http)
- `--client-id <id>` — OAuth client ID
- `--client-secret` — prompt OR `MCP_CLIENT_SECRET`
- `--callback-port <port>` — fixed port for OAuth callback
- `--xaa` (hidden, gated on `CLAUDE_CODE_ENABLE_XAA=1`) — XAA federated identity. Requires `--client-id` + `--client-secret` + prior `claude mcp xaa setup`.
- `-h, --help`

Warns on stdio-transport commands that look like URLs.

**`claude mcp remove <name>`**

- `-s, --scope <scope>` — scope to remove from.

**`claude mcp list`** — no flags. Health-checks stdio servers.
**`claude mcp get <name>`** — no flags. Health-checks stdio servers.

**`claude mcp add-json <name> <json>`**

- `-s, --scope <scope>` — default `local`
- `--client-secret` — prompt or env

**`claude mcp add-from-claude-desktop`**

- `-s, --scope <scope>` — default `local`. macOS + WSL only.

**`claude mcp reset-project-choices`** — no flags.

**`claude mcp xaa …`** (function `xf7` at `12735170`; gated on `me()`)

- `xaa setup`: `--issuer <url>` (required, https or loopback), `--client-id <id>` (required), `--client-secret` (prompts or reads `MCP_XAA_IDP_CLIENT_SECRET`), `--callback-port <port>` (positive int).
- `xaa login`: `--force`, `--id-token <jwt>`.
- `xaa show` / `xaa clear`: no flags.

### `claude auth` (at `12990547`)

**`claude auth login`**

- `--email <email>`
- `--sso`
- `--console` — Anthropic Console (API billing)
- `--claudeai` — Claude subscription (default)

**`claude auth status`**

- `--json` (default) / `--text`

**`claude auth logout`** — no flags.

### `claude plugin` (alias `plugins`, at `12991809`)

Global hidden `--cowork` is added to every plugin subcommand.

- `plugin validate <path>` — `--cowork`
- `plugin list` — `--json`, `--available` (requires `--json`), `--cowork`
- `plugin marketplace add <source>` — `--cowork`, `--sparse <paths...>`, `--scope <scope>` (`user` default / `project` / `local`)
- `plugin marketplace list` — `--json`, `--cowork`
- `plugin marketplace remove <name>` (alias `rm`) — `--cowork`
- `plugin marketplace update [name]` — `--cowork`
- `plugin install <plugin>` (alias `i`) — `-s, --scope` (`user` default), `--cowork`
- `plugin uninstall <plugin>` (aliases `remove`, `rm`) — `-s, --scope` (`user` default), `--keep-data`, `--cowork`
- `plugin enable <plugin>` — `-s, --scope` (auto-detect default), `--cowork`
- `plugin disable [plugin]` — `-a, --all`, `-s, --scope`, `--cowork`
- `plugin update <plugin>` — `-s, --scope` (`user` default), `--cowork`

### `claude setup-token` — no flags.

### `claude agents` — `--setting-sources <sources>`.

### `claude auto-mode` (only if `sa8() !== "disabled"`, at `12997063`)

- `auto-mode defaults` / `auto-mode config` — no flags
- `auto-mode critique` — `--model <model>`

### `claude remote-control` (hidden, alias `rc`) — no flags. Hands off to `bridgeMain(process.argv.slice(3))` at `12998170`.

### `claude doctor` — no flags.

### `claude update` (alias `upgrade`) — no flags.

### `claude install [target]` — `--force`. Positional: `stable` | `latest` | specific version.

---

## 2.13 Validation error catalog

Early-exits from the action handler (char `12963500+`):

| Error message                                                                                                  | Condition                                 |
| -------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| `Error: Invalid input format "<x>"`                                                                            | `--input-format` not `text`/`stream-json` |
| `Error: --input-format=stream-json requires output-format=stream-json`                                         | mismatched formats                        |
| `Error: --sdk-url requires both --input-format=stream-json and --output-format=stream-json`                    | sdk-url w/ text                           |
| `Error: --replay-user-messages requires both --input-format=stream-json and --output-format=stream-json`       | bad combo                                 |
| `Error: --include-partial-messages requires --print and --output-format=stream-json`                           | bad combo                                 |
| `Error: --forward-subagent-text requires --print and --output-format=stream-json.`                             | bad combo                                 |
| `Error: --no-session-persistence can only be used with --print mode`                                           | missing `--print`                         |
| `Error: --session-id can only be used with --continue or --resume if --fork-session is also specified.`        | fork missing                              |
| `Error: Invalid session ID. Must be a valid UUID.`                                                             | UUID parse fail                           |
| `Error: Session ID <uuid> is already in use.`                                                                  | no fork, dup UUID                         |
| `Error: Fallback model cannot be the same as the main model.`                                                  | equal models                              |
| `Error: Cannot use both --system-prompt and --system-prompt-file.`                                             | both set                                  |
| `Error: System prompt file not found: <path>`                                                                  | ENOENT                                    |
| `Error: Append system prompt file not found: <path>`                                                           | ENOENT                                    |
| `Error: --tmux requires --worktree`                                                                            | missing worktree                          |
| `Error: --tmux is not supported on Windows`                                                                    | platform                                  |
| `Error: tmux is not installed.`                                                                                | missing binary                            |
| `Error: --agent-id, --agent-name, and --team-name must all be provided together`                               | partial teammate set                      |
| `Error: Session token required for file downloads.`                                                            | `--file` without token                    |
| `Error: --remote requires a description.`                                                                      | empty `--remote` w/o backend flag         |
| `Error: Remote sessions are disabled by your organization's policy.`                                           | entitlement false                         |
| `Error: Unable to create remote session`                                                                       | API fail                                  |
| `Error: --max-budget-usd must be a positive number greater than 0`                                             | parser reject                             |
| `Error: --task-budget must be a positive integer`                                                              | parser reject                             |
| `--effort: It must be one of: low, medium, high, xhigh, max`                                                   | parser reject                             |
| `You cannot use --strict-mcp-config when an enterprise MCP config is present`                                  | policy conflict                           |
| `You cannot dynamically configure MCP servers when an enterprise MCP config is present`                        | `--mcp-config` + enterprise               |
| `Error: Invalid MCP configuration: ...`                                                                        | `--mcp-config` parse errors               |
| `Invalid MCP configuration: "<name>" is a reserved MCP name.`                                                  | name collision                            |
| `"--channels"/"--dangerously-load-development-channels" entries must be tagged: ...`                           | missing prefix                            |
| `Error: --xaa requires CLAUDE_CODE_ENABLE_XAA=1 in your environment`                                           | XAA gate                                  |
| `Error: --xaa requires: --client-id, --client-secret, 'claude mcp xaa setup' (settings.xaaIdp not configured)` | XAA prereqs                               |

---

## 2.14 Environment variables read by cli.js

### Runtime / packaging

- `NODE_OPTIONS` — scanned by `FLH()` at `50765` for `--use-system-ca`/`--use-openssl-ca` + inspector detection
- `NODE_EXTRA_CA_CERTS` — appended to CA trust
- `CLAUDE_CODE_SIMPLE` — set by `--bare`; downstream branches gate on this
- `CLAUDE_CODE_DISABLE_TERMINAL_TITLE` — skips `process.title = "claude"`
- `CLAUDE_CODE_EXIT_AFTER_FIRST_RENDER` — early-exit in `Uq6()`
- `CLAUDE_CODE_ENTRYPOINT` — telemetry (`github-action`/`sdk-ts`/`sdk-py`/`sdk-cli`/`claude-vscode`/`claude-desktop`/`local-agent`/`remote`/`cli`)
- `CLAUDE_CODE_REMOTE` — toggles `_GK(true)` (hook-event inclusion); restricts `permissionMode` to `acceptEdits`/`plan`
- `CLAUDE_CODE_REMOTE_SESSION_ID` — session ID for proxy + `--file` downloads
- `CLAUDE_CODE_REMOTE_MEMORY_DIR` — remote memory directory override
- `CLAUDE_CODE_INCLUDE_PARTIAL_MESSAGES` — env fallback for `--include-partial-messages`
- `CLAUDE_CODE_SESSION_ACCESS_TOKEN` — required for `--file`
- `CLAUDE_CODE_WEBSOCKET_AUTH_FILE_DESCRIPTOR` — FD-based WS auth
- `CLAUDE_CODE_QUESTION_PREVIEW_FORMAT` — `markdown`/`html`; not honored under `sdk-*`
- `CLAUDE_CODE_NO_FLICKER` — suppresses alt-screen transition
- `CLAUDE_CODE_FORCE_FULLSCREEN_UPSELL` — force fullscreen upsell
- `CLAUDE_CODE_GIT_BASH_PATH` — Windows-only git.exe override path
- `CLAUDE_CODE_EXECPATH` — internal bootstrap path
- `CLAUDE_CODE_HOST_HTTP_PROXY_PORT` / `CLAUDE_CODE_HOST_SOCKS_PROXY_PORT` — parent proxy ports
- `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` — disables feedback/telemetry
- `CLAUDE_CODE_ENABLE_TELEMETRY` — opt-in telemetry
- `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS` — strips experimental beta headers
- `CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL` — skip IDE extension auto-install
- `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS` — gates team-mode flags
- `CLAUDE_CODE_AUTO_COMPACT_WINDOW` — overrides auto-compact window
- `CLAUDE_CODE_PROFILE_QUERY` — `=1` enables query profiling
- `CLAUDE_CODE_DISABLE_LEGACY_MODEL_REMAP` — keeps legacy model names
- `CLAUDE_CODE_ENABLE_XAA` — gates `claude mcp xaa *` + `--xaa`
- `CLAUDE_CODE_DISABLE_REPLAYED_THINKING_PROBE` (2.1.334) — turns off the replayed-thinking probe. Upstream
  changelog: an unknown 400 or 422 reply is silently resent, then once more without the earlier thinking.
  The gate (@14636525) is `!CLAUDE_CODE_DISABLE_REPLAYED_THINKING_PROBE && <history holds thinking or
redacted_thinking> && !IMn() && (ANTHROPIC_UNIX_SOCKET !== undefined || !nct())`. It is off on first-party
  `api.anthropic.com` (OAuth or key; `ANTHROPIC_BASE_URL` unset or api.anthropic.com, `Ca`/`Mc` @2432079)
  and on for a non-Anthropic `ANTHROPIC_BASE_URL`, a unix socket, third-party providers and gateways.
  Entry needs a `status === 400` reply (check `Y8` @14813812); at most two resends, the first identical, the
  second with earlier thinking stripped (`a8t` @14880011; retry causes `retry:replayed-thinking-probe-repeat`
  and `retry:replayed-thinking-probe`); only the stripped resend's refusal may be a 400 or a 422. ClaudeUI:
  custom-endpoint sessions (`claude-spawn-prep.ts` → `args.ts`) and single-account sessions with an inherited
  `ANTHROPIC_BASE_URL` hit it; multi-account host-token spawns delete `ANTHROPIC_BASE_URL` (see "Host-owned
  OAuth token"), so they do not. The owner kept upstream's default on 2026-12-03: ClaudeUI does not set the
  variable.
- `CLAUDE_CODE_API_KEY_HELPER_TTL_MS` — cache TTL for `apiKeyHelper` output
- `CLAUDE_CODE_AGENT_NAME` — required for team-mode broadcast
- `CLAUDE_CODE_TEAMMATE_COMMAND` — teammate subprocess command
- `CLAUDE_CODE_MAX_OUTPUT_TOKENS` — overrides `max_tokens`
- `CLAUDE_CODE_SUBAGENT_MODEL` — default model for Task-spawned subagents
- `CLAUDE_CODE_USE_POWERSHELL_TOOL` — enables PowerShell tool (preview)
- `CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST` — provider managed externally
- `CLAUDE_CODE_OAUTH_TOKEN` / `CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR` — OAuth token sources
- `CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR` — FD-based API key
- `CLAUDE_CODE_OAUTH_CLIENT_ID_OVERRIDE` — custom OAuth client ID
- `CLAUDE_CODE_CLIENT_CERT` / `CLAUDE_CODE_CLIENT_KEY` — mTLS
- `CLAUDE_CODE_CERT_STORE` — CA store override
- `CLAUDE_CODE_USE_BEDROCK` / `CLAUDE_CODE_SKIP_BEDROCK_AUTH`
- `CLAUDE_CODE_USE_VERTEX` / `CLAUDE_CODE_SKIP_VERTEX_AUTH`
- `CLAUDE_CODE_USE_FOUNDRY` / `CLAUDE_CODE_SKIP_FOUNDRY_AUTH`
- `CLAUDE_CODE_USE_ANTHROPIC_AWS` / `CLAUDE_CODE_SKIP_ANTHROPIC_AWS_AUTH`
- `CLAUDE_CODE_USE_MANTLE` / `CLAUDE_CODE_SKIP_MANTLE_AUTH`
- `CLAUDE_CODE_SYNC_PLUGIN_INSTALL` — gates `system/plugin_install` + synchronous install progress
- `CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS` — gates `system/session_state_changed`
- `CLAUDE_CODE_SDK_HAS_OAUTH_REFRESH` — gates outbound `oauth_token_refresh` control_request
- `CLAUDE_CODE_CONTAINER_ID` — gates bash/pwsh `tool_progress` emission
- `CLAUDE_CODE_BRIEF` — env toggle for brief mode
- `CLAUDE_REMOTE_CONTROL_SESSION_NAME_PREFIX` — exported by `--remote-control-session-name-prefix`

### Host-owned OAuth token (multi-account)

What `buildEnv()` sets on every multi-account spawn that has no custom endpoint profile (`src/core/sdk/args.ts`, `applyHostTokenEnv`), matching Claude Desktop 2.9939.2's spawn env. Anchors are `.cache/pristine-cli.js` (2.1.280) offsets.

| Variable                            | Value                                                      | What cli.js does with it                                                                                                                                                                     |
| ----------------------------------- | ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CLAUDE_CODE_ENTRYPOINT`            | `claude-desktop` (every spawn)                             | Half of the `oauth_token_refresh` gate `Mnt()` @3069074 (`Avo` @3069008)                                                                                                                     |
| `CLAUDE_CODE_OAUTH_TOKEN`           | the active account's access token                          | `PM()` @3094847 makes it the credential: `{accessToken, refreshToken: null, expiresAt: null}`. No refresh token, so a 401 goes to the host (08 §8.7). Never written to a file                |
| `CLAUDE_CODE_OAUTH_SCOPES`          | the credential's granted scopes, space-separated (or `""`) | `cb()` @3094678 splits it; empty falls back to `["user:inference"]`                                                                                                                          |
| `CLAUDE_CODE_SUBSCRIPTION_TYPE`     | the credential's `subscriptionType`, or `""`               | `PM()`'s `subscriptionType` (`""` reads as null)                                                                                                                                             |
| `CLAUDE_CODE_RATE_LIMIT_TIER`       | the credential's `rateLimitTier`, or `""`                  | `PM()`'s `rateLimitTier` (`""` reads as null)                                                                                                                                                |
| `CLAUDE_CODE_SDK_HAS_OAUTH_REFRESH` | `1`                                                        | The other half of `Mnt()`: cli.js asks us for a fresh token instead of failing the turn                                                                                                      |
| `CLAUDE_CODE_ACCOUNT_UUID`          | the account row's `accountUuid` (both or neither, below)   | ClaudeUI addition, Desktop parity unverified. With an env token, cli.js's identity for the account: the served model-catalog cache key `h()`, Grove, telemetry, org-scoped readers (2.1.321) |
| `CLAUDE_CODE_ORGANIZATION_UUID`     | the account row's `organizationUuid` (both or neither)     | Same; also the org half of the catalog key (`U()`), which otherwise falls back to `~/.claude.json`'s `oauthAccount` org, whichever login last wrote it                                       |

Removed from the spawn env at the same time: `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_CUSTOM_HEADERS` (as Desktop does), an inherited `ANTHROPIC_BASE_URL` (Desktop pins the base URL to its own API host, so the account's token never goes to a gateway named in the user's shell), and any inherited `CLAUDE_CODE_OAUTH_TOKEN`, `SKIP_SECURESTORAGE`, `CLAUDE_SECURESTORAGE_CONFIG_DIR`, `CLAUDE_CODE_ACCOUNT_UUID`, `CLAUDE_CODE_ORGANIZATION_UUID` or `CLAUDE_CODE_USER_EMAIL` (the email is never set: with all three and no `oauthAccount`, cli.js's `hNs` writes one into the shared `~/.claude.json`). With multi-account on and no readable token the spawn is refused (`HostTokenUnavailableError`); it never falls through to the machine's default login. Under a custom endpoint profile the profile's `ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN` win and none of the above is set. Single-account spawns pass the inherited env through.

What reaches cli.js's children (Bash, MCP stdio servers, hooks): its child-env builder `Zs()` @2440665 deletes `CLAUDE_CODE_OAUTH_TOKEN` (in `uPt` @767797) and `CLAUDE_CODE_SUBSCRIPTION_TYPE`, `CLAUDE_CODE_RATE_LIMIT_TIER`, `CLAUDE_CODE_SDK_HAS_OAUTH_REFRESH` (`Ne` @2441912). The two identity UUIDs pass through (2.1.321's `Scn` strip list omits them), so a `claude` an agent starts from Bash inherits this account's org over its own login's. Through 2.1.326 `CLAUDE_CODE_OAUTH_SCOPES` passed through as well (only a scope list; since 2.1.330 it does not, below). The orchestrator's live probe (official 2.1.280, Windows) confirmed both from a Bash child, and found the token in no file cli.js wrote. Re-read on 2.1.326 (darwin-arm64 concat, not probed): the strip set is `qe=new Set([...imt(),"CLAUDE_CODE_SUBSCRIPTION_TYPE","CLAUDE_CODE_RATE_LIMIT_TIER",…,"CLAUDE_CODE_SDK_HAS_OAUTH_REFRESH",…])` @2390108, and `imt()` starts from the token list `vFe=["CLAUDE_CODE_OAUTH_TOKEN","CLAUDE_CODE_SESSIONS_OAUTH_TOKEN",…]` @853581. Against 2.1.321 it adds five unrelated names and still omits `CLAUDE_CODE_OAUTH_SCOPES` and the two identity UUIDs. The env credential builder is `j_()` @4251437, and the `CLAUDE_CODE_OAUTH_TOKEN` variant is `wq()` @4251676 (it now returns `{tokens, loginEnded}`). Both read the same scopes, subscription and tier variables.

**2.1.330: `CLAUDE_CODE_OAUTH_SCOPES` no longer reaches a child that does not get the session's token** (darwin-arm64 concat, read from the bundle, not probed). The builder is `Hs()` @2272620 and its strip set `lt=new Set([...Yke(),"CLAUDE_CODE_SUBSCRIPTION_TYPE","CLAUDE_CODE_RATE_LIMIT_TIER",…])` @2276774. `Yke()` @2269605 starts from the token list `P6e=["CLAUDE_CODE_OAUTH_TOKEN","CLAUDE_CODE_SESSIONS_OAUTH_TOKEN",…]` @609287 and adds `CLAUDE_CODE_OAUTH_SCOPES` when the parent env holds `CLAUDE_CODE_OAUTH_TOKEN` and the child keeps neither that token nor `CLAUDE_CODE_OAUTH_REFRESH_TOKEN` (`bra()` @609788), or on a BYOC remote worker. The child keeps the token only when it is the unix-socket placeholder beside `ANTHROPIC_UNIX_SOCKET`, which ClaudeUI never sets, so on every host-token spawn the scopes are stripped too. The bridge child spawn applies the same rule through `qDo()` @609918. The subscription, tier and refresh-flag names are still stripped and the two identity UUIDs still pass through. The env credential builder is `sm()` @4038476 and the `CLAUDE_CODE_OAUTH_TOKEN` variant `wj()` @4038715, structurally identical to 2.1.326's.

**Why the identity UUIDs (2.1.321, probed 2026-11-11).** cli.js builds the picker at startup from its served model catalog cached under `<config home>/cache/model-catalog/`, and refreshes that cache in the background for the next launch; a headless (stream-json) spawn never waits on a stale cache. The cache file is `<orgUuid>-<sha256(accountUuid)[:12]>-<surface>.json` when cli.js knows the account (store login, or an env token with both UUIDs), else `tok-<sha256(accessToken)[:12]>-<surface>.json`. Without the UUIDs every rotated host token got a cold cache and the picker fell back to the bootstrap list (`additional_model_options`), which named Fable only as a concrete id with no `fable` alias row (dropped by ADR-100 until 2026-11-14; it now surfaces as that concrete row). The UUIDs come from the account row (the usage poll's identity check), so an account's first spawn before that poll still uses the token key. The cache counts as fresh for about an hour (`staleAt` ≈ `fetchedAt` + 1 h ±10%); a fresh entry is used without a network call (`We()` → `cache_fresh`), so a new model reaches the picker within about an hour of the server offering it.

The initialize response's `account` is then `{tokenSource: "CLAUDE_CODE_OAUTH_TOKEN", apiProvider: "firstParty"}` with no email (the orchestrator's probe; 09 §`account`), which is why the app derives login state from the account's own credential in this mode (`src/core/services/claude-login-state.ts`).

### Anthropic SDK

`ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL`, `ANTHROPIC_DEFAULT_OPUS_MODEL`, `ANTHROPIC_DEFAULT_SONNET_MODEL`, `ANTHROPIC_DEFAULT_HAIKU_MODEL`, `ANTHROPIC_SMALL_FAST_MODEL`, `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BEDROCK_BASE_URL`, `ANTHROPIC_VERTEX_BASE_URL`, `ANTHROPIC_FOUNDRY_BASE_URL`, `ANTHROPIC_AWS_BASE_URL`, `ANTHROPIC_CUSTOM_*`.

### MCP auth

`MCP_CLIENT_SECRET`, `MCP_XAA_IDP_CLIENT_SECRET`.

### Proxy

`HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`.

### Runtime diagnostics

`GITHUB_ACTIONS`, `GITHUB_ACTION_INPUTS`.

---

## 2.14b Flags added between 2.1.115 and 2.1.261 (from `--help` diff)

Compact catalog — only `--forward-subagent-text` is wired into ClaudeUI (§2.1). Descriptions from 2.1.261
`--help`; none of the hidden flags the harness relies on (`--thinking`,
`--max-thinking-tokens`, `--max-turns`, `--effort`, `--sdk-url`, `--agent-id`,
`--parent-session-id`, `--session-id`, `--fork-session`) were removed.

Re-diffed at **2.1.268**: no additions and no removals to the top-level flag set.
(The bundle gained the literals `--attach-serve`, `--remove-session-state`,
`--force-remove-worktree` and a dozen others, but none reach `--help` — they are
subcommand options and tool-description text, not CLI flags.)

Re-diffed at **2.1.285**: two additions, no removals (70 → 72 long flags in
`--help`; the bundle's `new Option("--…")` set went 80 → 82, also additions only,
so every hidden flag listed above is still present). Neither is wired into ClaudeUI:

- `--client-data-url <url>` — URL for a signed configuration document; cli.js exits
  if it cannot load it or the document does not cover the selected model.
- `--desktop` — open in the Claude Desktop app instead of the terminal (with
  `--continue` or `--resume <id>` to pick the session).

Re-diffed at **2.1.289** from the retained official 2.1.285 and 2.1.289 darwin-arm64
binaries: one removal and no additions (72 → 71 long flags). `--client-data-url`
was removed; ClaudeUI did not pass it. Every harness-consumed long flag remains.
The command catalog also replaced `project` with `purge [path]`; neither command is
used by the stream-json harness.

Re-diffed at **2.1.290** against 2.1.289: no long flag added or removed (71 → 71). Only
the `attach` and `logs` commands changed, to accept a session name in place of the id.

Re-diffed at **2.1.293** against 2.1.290: top-level `--help` is byte-identical (71 → 71).
`plugin install` gained `--marketplace <source>`; the harness does not use it.

Re-diffed at **2.1.326** against 2.1.321 (pristine darwin-arm64 binaries, isolated `HOME`, no
login): the long-flag set in `--help` is the same 67 names; only wording changed (`--add-dir`,
`--append-system-prompt`, `--bare`, `--brief`, `--chrome`, `--fallback-model`, `--file`, `--from-pr`,
`--model`, `--no-session-persistence`, `--prompt-suggestions`, `--resume`, `--safe-mode`,
`--settings`, `--tools`, `--verbose`, `--worktree`, `install`, `rm`). The bundle's option
definitions (`new Option(…)` / `.option(…)`) gained, all hidden:

- `--managed-settings-in-initialize` (`cli.js@char23325582`): read managed settings from the
  `managedSettings` field of the initialize request instead of `--managed-settings`, and exit if they
  cannot be used. It is for SDK use and requires `--await-initialize`. A failure ends in a startup
  result with `startup_failure_reason: "managed_settings_not_delivered"` (03 §3.7).
- `--lead-verify-key <time.key>` (teammate launch; the public key that checks the team lead's
  messages).
- the hidden `worktree-hook` command (`--event create|remove`, `--name <slug>`, `--path <absolute>`,
  `--trusted-folder <absolute>`, `--json`): runs the WorktreeCreate/WorktreeRemove hooks for Claude
  Desktop. `ultrareview` also gained a hidden `--review-md <file>`.

Removed: `plugin install --registry <url>`. Every flag `src/core/sdk/args.ts` can pass is still in
the bundle, except `--assistant`, which is in neither 2.1.321 nor 2.1.326. That branch is dead:
no caller sets `QueryOptions.assistant`.

Re-diffed at **2.1.330** against 2.1.326 (pristine darwin-arm64 binaries, isolated `HOME`, no
login; the rebuilt `vendor/claude-cli/bun-claude --help` is byte-identical to the pristine one):
the long-flag set in `--help` is the same 67 names, and only three descriptions changed
(`--autocompact`: "at least 100k tokens", no upper bound; `-n, --name` also names a new cloud
session; `--restricted` also starts no plugin language servers). The bundle's option definitions
gained five, all hidden; ClaudeUI passes none:

- `--await-initialize` (unchanged since 2.1.326, `cli.js@char22292246`, documented here for
  the first time): read the `initialize` control request from stdin during startup, so its
  launch-scoped fields (`plugins`, `mcpServers`) apply as their command-line flags would. Only for
  the process that writes that request as the first stdin line at spawn, and only with
  `--input-format=stream-json`. ClaudeUI sends `initialize` after spawn and does not pass it.
- `--initialize-fields <names>` (new, `cli.js@char22313108`): with `--await-initialize`, read the
  named fields of the initialize request in place of their flags, comma-separated: `settings` for
  `--settings`, `disallowedTools` for `--disallowedTools`. It exits with "Error: --initialize-fields
  requires --await-initialize and --input-format=stream-json with stdin piped, and cannot be used
  with --sdk-url or a subcommand." when misused. A field it cannot use ends the run with a startup
  result whose `startup_failure_reason` is `initialize_fields_not_delivered` (03 §3.7). The
  initialize response confirms each field in `settings_applied` / `disallowed_tools_applied`
  (07 §7.3). It keeps a long `--settings` JSON or tool list off the command line.
- `--hold-repository-while-parked` (spare processes with `--project-config-root`, requires
  `--await-claim`), `--metadata <key=value>` (repeatable; cloud sessions on a self-hosted
  environment), and `auth login --organization-gateway` (sign in to an organization gateway through
  its identity provider).

Re-diffed at **2.1.333** against 2.1.330 (pristine darwin-arm64 concats, read from the bundle, not
probed): no option was removed and no ClaudeUI-passed flag changed. The bundle's option definitions
gained three, all hidden; ClaudeUI passes none:

- `--instruction-dirs <json>` (`cli.js@char22883419`): "Load instruction files from these added
  directories, given as a JSON list of absolute paths. A path that is not also an added directory loads
  nothing (SDK use only)". It sits beside `--add-dir` in the launch-argument value sets (@2196796).
- `--launch-model-request <request>` (@22868790): takes the launch's model request apart from `--model`.
  Startup reads it through `k_("--launch-model-request") ?? CLAUDE_BG_LAUNCH_MODEL_REQUEST` (@22270166) and
  records it beside `--model` (`tW("--launch-model-request", …)` @22269503, @22648800). ClaudeUI keeps
  passing `--model`.
- `plugin list --locked-off` (@42728217): "Include built-in plugins your organization's settings turn off
  (requires --json)".

`--allowedTools`, `--disallowedTools` and `--tools` are still variadic in the argument scanner (the set
`gft` @2196887 reads following values until the next flag). New in 2.1.333 (absent from 2.1.330): an
argv check in `chunk-em9bdk1z.js` (@19249072) over `new Set(["--allowedTools","--allowed-tools","--tools"])`
looks only at the values AFTER an option's first one, for a list that was split across several argv values
(items that read as tool names, spaces or commas inside an unclosed `(`). `Fpt` (@19261585) then stops the
launch with `<problem> · <fix>` and "Claude Code stopped before granting tools · for a tool list, repeat
<option> before it", behind a server flag that defaults on. The older startup warning (`kd()` @22281158,
called @22356002, identical to 2.1.330's; `cut-tool-list-*`) on an entry that does not look like a rule or
tool name is unchanged. ClaudeUI passes each list as one comma-joined value (`src/core/sdk/args.ts`), so the
new check never sees a second value.

Re-diffed at **2.1.334** against 2.1.333 (pristine darwin-arm64 concats, read from the bundle, not
probed): the option definitions are identical except two outside ClaudeUI's use, the gateway's
`--check <checks...>` and the orchestrator's `--health-host`. The 2.1.333 tool-list argv check is still
present (@18686143, was @19249063); its set of known tool names gains one name, and the `--tmux` and
`--worktree` early scans now go through `eagerFindCliArg`. ClaudeUI's comma-joined lists are unaffected.

`--nested-model-access` also appears, but as a runner-mode argument parsed by hand, not a commander
option. No option was removed. Of the 38 flags `args.ts` can pass, all are still in the bundle
except the dead `--assistant` branch (as at 2.1.326).

| Flag                                          | Type / values      | Effect                                                                                                                                                                                                                                                                               |
| --------------------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--forward-subagent-text`                     | boolean            | Forward subagent text + thinking blocks as assistant/user messages with `parent_tool_use_id` set. Requires a non-interactive session + `--output-format=stream-json`. ClaudeUI always passes it (see §2.1); since ADR-127 no ClaudeUI patch adds the subagent `stream_event` deltas. |
| `--prompt-suggestions [bool]`                 | optional bool      | In print/SDK mode emits a `prompt_suggestion` message after each turn with a predicted next user prompt (new outbound message type).                                                                                                                                                 |
| `--permission-prompts <target>`               | `host` \| `none`   | Who answers permission prompts under `--print`: the SDK host / `--permission-prompt-tool`, or nobody.                                                                                                                                                                                |
| `--autocompact <auto\|tokens>`                | `auto` or 100k–1M  | Auto-compact window size override.                                                                                                                                                                                                                                                   |
| `--system-prompt-snapshot <on\|off>`          | enum               | Record the system prompt once per conversation, reuse verbatim on every request/resume (default on for the built-in prompt).                                                                                                                                                         |
| `--bg`, `--background`                        | boolean            | Start the session in the background, print the id for `claude attach`/`logs`/`stop`/`rm`.                                                                                                                                                                                            |
| `--cloud [desc\|id\|url]`                     | optional value     | Create a cloud session, or attach by session ID / claude.ai/code URL.                                                                                                                                                                                                                |
| `--environment <ccpool_…>`                    | string             | Create a cloud session on a self-hosted environment.                                                                                                                                                                                                                                 |
| `--plugin-url <url>`                          | string, repeatable | Fetch a plugin .zip from a URL for this session only.                                                                                                                                                                                                                                |
| `--restricted`                                | boolean            | Removes built-in tools that run commands/code (Bash, PowerShell, REPL, …). Also settable via `CLAUDE_CODE_RESTRICTED` env (parsed in the entry stub).                                                                                                                                |
| `--safe-mode`                                 | boolean            | Start with all customizations (CLAUDE.md, skills, plugins, hooks, MCP, commands/agents, output styles, …) disabled.                                                                                                                                                                  |
| `--ax-screen-reader`                          | boolean            | Screen-reader-friendly rendering (flat text, no borders/animations).                                                                                                                                                                                                                 |
| `-n, --name <name>`                           | string             | Set a display name for this session.                                                                                                                                                                                                                                                 |
| `--allowed-tools` / `--disallowed-tools`      | list               | Kebab-case aliases of `--allowedTools` / `--disallowedTools`.                                                                                                                                                                                                                        |
| `--append-subagent-system-prompt-file <path>` | string (hidden)    | Subagent system prompt appended from a file (2.1.261; for prompts too large for argv). Not in `--help`; present in the bundle.                                                                                                                                                       |

## 2.15 Flags our harness doesn't currently use

Candidates worth considering for future wiring:

- `--workload` — billing tag for automations (lowest-hanging fruit)
- `--task-budget` — token cap distinct from `--max-budget-usd`
- `--max-thinking-tokens` — deprecated, still accepted
- `--effort` — thinking-effort knob
- `--advisor` — feature-gated
- `--enable-auto-mode`, `--brief`
- `--channels`, `--dangerously-load-development-channels`
- `--agent-id`/`--agent-name`/`--team-name`/`--agent-color`/`--parent-session-id`/`--teammate-mode`/`--agent-type`/`--plan-mode-required` (swarm)
- `--thinking`, `--thinking-display` (currently driven via settings)
- `--from-pr`, `--teleport`, `--remote`, `--remote-control`, `--rc`, `--remote-control-session-name-prefix`
- `--prefill`, `--prefill-b64`, `--deep-link-origin`, `--deep-link-repo`, `--deep-link-last-fetch`, `--deep-link-cwd-b64`
- `--rewind-files`
- `--chrome`/`--no-chrome`
- `--ide` (ClaudeUI uses IPC instead)
- `--init`, `--init-only`, `--maintenance`
- `--handle-uri`
- `--enable-auth-status` — currently attempted via initialize payload (no-op). Should move to CLI flag for auth_status to actually fire.

---

## 2.16 Key code anchors

- **Commander builder `Ft1`:** char `12942893`. Decompile: `bundle-analyzer.cmd extract-fn vendor/claude-cli/cli.js 12942893`.
- **Action handler (anonymous):** `.action(async (Y, O) => {` at `~12953900`. Guards `12963500`–`12964400`.
- **Permission mode table (`g6H`/`bG`):** `1007993`.
- **MCP add handler `Cf7`:** `12730877`.
- **XAA handler `xf7`:** `12735170`.
- **Pre-parse / URI handler `Bt1`:** `12940601`.
