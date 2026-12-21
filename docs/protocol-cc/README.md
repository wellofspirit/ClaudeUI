# cli.js Protocol Manual

Reference documentation for the complete wire protocol between ClaudeUI's SDK harness (`src/core/sdk/`) and cli.js, the program inside Anthropic's Claude Code executable. This is a maintenance manual — it's meant to be kept complete, current, and specific so a future session with zero context can:

- Understand how a message crosses the wire
- Look up the full shape of any message cli.js can send
- Look up the full shape of any message we can send cli.js
- Look up what any CLI flag does without guessing
- Build a new integration (new control request, new stream event consumer) without re-reverse-engineering cli.js

## Verified against

**Tested binary: 2.1.354 (2026-12-22); compatibility floor: 2.1.334.** The version below
identifies the last readable JavaScript, not the managed install.

```
cli.js version: 2.1.334
upstream SDK:   @anthropic-ai/claude-code 2.1.334 (Bun 1.4.x standalone binary, chunked ESM graph)
```

> **Since 2.1.339 there is no cli.js text.** Anthropic's binaries are compiled ahead of
> time: a `BUNAOT01` machine-code image, no JS source (01 §1.1, §1.12). ClaudeUI no longer
> extracts, patches or rebundles anything: it installs Anthropic's binary into its managed
> store and changes one instruction to open cli.js's own `dictate` control request (07 §7.3;
> ADR-127). The char anchors in these docs refer to the extracted `vendor/claude-cli/cli.js`
> of the version each cites (2.1.334 is the last JS build, and the compatibility floor); in an
> AOT build, re-locate by string literal, which survives in the image's string pool.
>
> Bundle-format note (2.1.261 to 2.1.334): the extracted `cli.js` was a
> concatenation of minified ESM chunks behind `// @bun-chunk` delimiter lines
> (1,631 at 2.1.261, 1,652 at 2.1.268, 2,121 at 2.1.285 on win32-x64).
> Char anchors recorded in these docs before 2.1.261 refer to the old monolithic
> bundle — re-locate by string literal.

The doc should be re-verified each time Claude Code's tested version (`src/shared/harness-manifests/claude.json#tested`) bumps. See `12-maintenance.md` for the drift check workflow.

**2.1.354 (2026-12-22, ADR-127).** Both official macOS builds reject `dictate`; both patched
builds answer offline. The matcher finds one gate on each of six platforms, landing at +8
on arm64 and +13 on x64. Public flag names are unchanged. Opus and Sonnet now resolve to
5.6 in the isolated first-party catalog (13 §13.3). [Upstream](https://github.com/anthropics/claude-code/releases/tag/v2.1.354)
requires retention for the new default Opus unless the organization is confirmed for zero
retention with it. Sonnet 5.6 rejects `disabled` and `between_tools` thinking overrides
in `CLAUDE_CODE_EXTRA_BODY`.

**2.1.353 (2026-12-20, ADR-127).** The official macOS binaries still reject `dictate`.
The new boolean gate has one match per platform; the patched arm64 and x64 copies answer
offline. The managed arm64 copy also transcribed a spoken test phrase through `dictate`.
The public flag names and `initialize.models` match 2.1.346. The skill argument
shorthand now consumes one digit; use `$ARGUMENTS[10]` for higher indices. In isolated
stream-json probes of both arm64 copies, MCP rules such as `mcp__fixture__echo(text:r*)`
restricted matching calls for deny and ask, even alongside a whole-tool allow. Scoped
allows did not grant access. In native Auto, upstream now includes settings block rules
(`permissions.deny`, `autoMode.soft_deny`, `autoMode.hard_deny`) in model context on
every provider. This includes any sensitive strings embedded in those rules.

**2.1.346 (2026-12-12, ADR-127): first AOT pin.** Tested is 2.1.346 and the floor 2.1.334, the last JS build. Claude Code is no longer bundled: it installs into ClaudeUI's managed store from `downloads.claude.ai`, size- and SHA-256-checked, with the Tested build's digest pinned for six platform keys, and the `dictate` gate patched at install time (01 §1.12). The three JS patches are gone: `voice-server` (replaced by upstream `dictate`), and `subagent-streaming` and `bash-output-streaming` (subagent text still arrives through `--forward-subagent-text`; token deltas and unbuffered Bash output do not). The gate pattern was found exactly once in the 2.1.346 binaries of all six keys. On darwin-arm64 the official binary answers `dictate` with `Unsupported control request subtype: dictate` (`error_code: 'unsupported_request'`), the patched one answers it, offline and with ClaudeUI's spawn flags, and a live capture returned the exact transcript. Probed: 2.1.346 accepts `--allow-account-switch` and reads `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG`, which ClaudeUI now sets on every spawn (01 §1.5); 2.1.334 rejects the flag and ignores the variable. Changelog items for ClaudeUI: since 2.1.341 a run whose auto mode could not check an action ends with `is_error: true`; AOT builds ignore `BUN_OPTIONS` / `BUN_INSPECT`. The message, flag and control-subtype catalogs were not re-diffed (there is no JS to diff), so the "Verified against" block stays at 2.1.334.

**2.1.280 verification:** all 14 patch application/upstream-detection steps and all 12 patch test suites passed on Windows. Live tests used the app-selected account directory through `CLAUDE_SECURESTORAGE_CONFIG_DIR` and `SKIP_SECURESTORAGE=1`, not the system login. The localhost SSE ordering and per-request usage fixtures passed (6 tests); the native binary's top-level `--help` catalog (66 long flags) was compared with 02-cli-flags; the production OAuth URL/client ID and JSON refresh-body shape were checked in the native binary. The context catalog drift check found an `opus` alias/pricing change, mirrored in `src/shared/`. The banner remains at 2.1.268 because these checks do not establish full wire-catalog, hidden-flag, or provider-specific manual verification.

**2.1.285 verification (2026-09-30):** all three registry patches apply (4 of 2,121 chunks modified; `voice-server` re-anchored because the fallback text became an imported constant, see its README). The rebundled binary runs, and the trailer's new flag bits 11 and 12 are dropped (01 §1.12). Both live patch suites passed twice on Windows (`test:patch`, 18/18 checks per run, Haiku 4.5). A stream-json probe exercised `voice_server_start`/`stop` end to end, and the localhost SSE ordering fixtures passed (5 tests). Drift checks: `--help` gained `--client-data-url` and `--desktop` (02 §2.14b); new system subtypes `session_title_changed` and `per_turn_effort_changed` (04 §4.29–4.30); production OAuth constants and the host-token contract anchors are unchanged. The model catalog adds Sonnet 5.5 and remaps `sonnet`, mirrored in `src/shared/` (13 §13.5 note). The banner stays at 2.1.268 for the reason given above.

**2.1.289 (2026-10-05, bounded):** additive only against 2.1.285 — `system/instruction_size_warning` (04 §4.31), outbound `get_task_output` (07 §7.3), `--client-data-url` removed (never passed), `project` → `purge`; 0 consumed-wire breaks. `voice-server`'s reply-helper locator was made chunk-scoped (its README), with a local anchor regression suite.

**2.1.290 bounded verification (2026-10-06):** bundled build and the compatibility floor (floor = tested = 2.1.290, owner ruling). Compared pristine darwin-arm64 concats and native `--help` against 2.1.289. Public-contract drift: 0 long flags added or removed (71 → 71; `attach`/`logs` also take a session name); zod `subtype` literals +1, `system/file_attachments_missing` (`@internal`, bridge-worker only, answers the `@internal` `file_attachments` ClaudeUI never sends); one optional `@internal` user-frame field `refused_message_id`; one print-mode control handler `set_proactivity_level {level, offer_bypass}` with no public schema; capability id `register_repo_root_v1` appears only in the cloud-hosted unavailable set, not in `system/init`. No removals; production OAuth constants and the model-id set are unchanged. 0 consumed-wire breaks. All three registry patches apply unchanged (2,252 chunks), `test:patch` passes 3/3 (subagent-streaming 9/9, voice-server-anchors 4/4, bash-output-streaming 9/9, Haiku 4.5), the voice start/connect/idempotent-start/native-fallback/stop probe passes, and the localhost SSE ordering fixtures pass. Hidden/provider/plugin surfaces were not manually re-verified, so the banner stays at 2.1.268.

**2.1.293 bounded verification (2026-10-08):** bundled build and the compatibility floor (floor = tested = 2.1.293, ADR-082 §3). Compared pristine darwin-arm64 concats and native `--help` against 2.1.290. Public-contract drift: 0 long flags added or removed (71 → 71, `--help` byte-identical; `plugin install` gained `--marketplace <source>`, unused). Zod `subtype` literals +2: `system/permission_check_status` (`@internal`, on the wire in print mode when an auto-mode permission check runs past ~4 s; 04 §4.32; not consumed) and host→CLI `ui_prompt_autocomplete` (`@internal`, never sent). Additive public fields: `run_id` on every `task_*` frame and `background_tasks_changed` entry, `parent_task_id` on `task_started` and those entries, `subagent_type` on the entries (04 §4.5 note); `agent_id` on forwarded subagent `assistant`/`user` frames, which still carry `parent_tool_use_id`, so ClaudeUI's placement and turn-start checks are unaffected (03 §3.3). Additive `@internal`: `stream_event.abandoned_blocks` on cli.js's synthesized `message_stop` (05 §5.8), `result.safety_stops`, `api_error` value `usage_limit_reached`, `request_marker_lists_v1` in `system/init.capabilities`; `@internal` `result.system_prompt_detail` removed. No print-mode handler removed; production OAuth constants and the host-token contract anchors are unchanged. 0 consumed-wire breaks. Model catalog: new `claude-haiku-5-5`, and the first-party `haiku` alias moved to it (13 header note). All three registry patches apply unchanged (2,290 chunks), `test:patch` passes 3/3 (subagent-streaming 9/9, voice-server-anchors 4/4, bash-output-streaming 9/9, Haiku 4.5), the voice start/connect/idempotent-start/native-fallback/stop probe passes, and the localhost SSE ordering fixtures pass (5 tests). Hidden/provider/plugin surfaces were not manually re-verified, so the banner stays at 2.1.268.

**2.1.330 bounded verification (2026-11-23):** bundled build and the compatibility floor are
2.1.330. Compared pristine darwin-arm64 concats and native `--help` against 2.1.326, by schema diff
rather than a live wire log. `--help` keeps the same 67 long flags with three wording changes. Hidden
options added: `--initialize-fields <names>` (the `settings` / `disallowedTools` of the initialize
request in place of their flags, under `--await-initialize`, which is now documented too),
`--hold-repository-while-parked`, `--metadata` and `auth login --organization-gateway` (02 §2.14b);
ClaudeUI passes none. The stdout union gains `system/shell_cwd` (sent only to a host whose PostToolUse
matcher sets `replacedByFrame: "shell_cwd"`, 04 §4.34) and the schema-only `system/task_list_statuses`
(04 §4.35); the top-level `type` set is unchanged. `system/init` gains `served_by_anthropic` and
`host_dropped_env` (04). The CLI → host request set is unchanged (18 subtypes), with additive
`can_use_tool` fields (08 §8.3). Host → CLI gains five `@internal` requests (`dictate`,
`reload_connectors`, `log_host_events`, `update_cloud_session`, `comparison_fork`), plus
`update_queued_message`, which has no schema and sits behind a server flag (07 §7.3). It also gains
`initialize` fields for the VS Code "bypass switched to auto" flow and `set_permission_mode.answers_bypass_switch_back`.
That flow is inert unless the host sends `offersBypassSwitchBack` / `keepsBypassHeld`. Every other change is
additive, and no handler ClaudeUI depends on changed shape, so there are 0 consumed-wire breaks. The
production OAuth config object, the refresh, authorize and exchange bodies and the login scope list are
unchanged. The host-token anchors are structurally identical at new offsets (06 §6.7, 08 §8.7). One
change reaches ClaudeUI: cli.js now also keeps `CLAUDE_CODE_OAUTH_SCOPES` out of a child that does
not get the session's token (02 §2.14). The model catalog only gained capability flags (13), and the
sandbox auto-allow default read is unchanged. Patches: subagent-streaming F2 and E were re-anchored
(the progress callback is its own statement before the gate; the runner chunk has no session-id yield
site), and bash-output-streaming was re-anchored (each patch's README). voice-server's helper-form anchor
still matches on all three platforms. The boot probe and the cross-platform apply passed. The live patch
suites passed on the rebuilt binary with a real login (subagent-streaming 9/9, foreground and
background; bash-output-streaming 9/9; voice-server anchors OK). The auto-mode changes (wider allow-rule
stripping) are recorded in 14 by their own slice, not by this check.

**2.1.334 bounded verification (2026-12-03):** bundled build and the compatibility floor are
2.1.334. Compared pristine darwin-arm64 concats (3,854 to 3,914 chunks) against 2.1.333 by schema and
literal diff, not a live wire log, plus one live probe of the auto-compact window. Changed: the
auto-compact window of native-1M models can shrink to 400,000 tokens (13 §13.6; `get_context_usage`
gains fields, 07 §7.3); `can_use_tool` gains `protected_file`, `command_reason`, `ask_rule_source` and
`decision_reason_code` `call_got_no_result` (08 §8.3), `control_cancel_request` gains `answered`
(08 §8.9); host to CLI gains `remove_directory` (07 §7.3); `system/init` gains three capability
tokens, `task_notification` two fields, `command_lifecycle` `cancelled` an `idle`, and
`system/informational` the tag `auto_compact_window` (03, 04); a new env var gates the
replayed-thinking probe (02 §2.14); the `claude-opus-5-5` catalog entry gains one capability (13);
classifier tool calls are new on cli.js's side (14). Identical: the top-level type set, the `result`
schema, the CLI to host subtypes, the system subtype set, the tool input schemas, the baked catalog
otherwise, the OAuth and host-token contract, the transcript entry types, the stage-2 auto-mode prompt
and every patch anchor's structure. Gates: boot probe 3,726 ms on 2.1.334; the patches apply on
win32-x64, darwin-arm64 and linux-x64 (linux's rebundle is skipped for the ELF binary, as expected);
sdk-contract 11/11 with 0 skipped; live patch suites 3/3 on the rebuilt binary with a real login
(bash-output-streaming 9/9, subagent-streaming 9/9, voice-server anchors OK).

**2.1.333 bounded verification (2026-12-01):** bundled build and the compatibility floor are
2.1.333. Compared pristine darwin-arm64 concats (3,532 to 3,854 chunks) against 2.1.330 by schema
diff and string search, not a live wire log. Additive only; 0 consumed-wire breaks. Stdout: most
lines can carry `written_at`, and `keep_alive` is documented as an inbound frame with a new emitter
(03 §3.2); `system/ui_audio` is new (04 §4.36); `system/informational` gains the tags `prompt_as_file`
and `conversation_not_saved`, and `permission_rule_not_saved` gains its reason texts (04 §4.27);
`system/init` gains five keys and four capability tokens, and `task_notification.waiting_on_agents`
and `task_updated.patch.review_warning` are new (04 §4.2, §4.4, §4.6). Host to CLI gains
`set_host_prompt_open`, `decide_held_peer_message` and `set_peer_delivery` (07 §7.3), and
`mcp_set_servers.connect_in_background` (07 §7.4); CLI to host gains `ui_view` (08 §8.10), `can_use_tool` gains six
optional fields and `decision_reason_code` three values, and a `deny` answer can carry `byEscape`
(08 §8.3). Three more hidden options (02 §2.14b). The model catalog differs only in `per_provider`
alias targets (13 §13.3). The production OAuth config object stays, with a new `CHATS_CLIENT_ID`; the
localhost object is gone. The auto-mode changes are recorded in 14 by their own slice, and patch
results in each patch's README.

**2.1.326 bounded verification (2026-11-17):** bundled build and the compatibility floor are
2.1.326. Compared pristine darwin-arm64 concats (2,917 → 3,150 chunks) and native `--help` against
2.1.321, by schema diff rather than a live wire log. `--help` changed wording only: the long-flag set
is the same 67 names. Hidden: `--managed-settings-in-initialize` and the teammate flag
`--lead-verify-key` were added, and the hidden `worktree-hook` command (02 §2.14b); ClaudeUI passes
none. The absent `sandbox.autoAllowBashIfSandboxed` now reads as false behind a server gate (02 §2.6).
The stdout message union adds one subtype, `system/late_allow_not_run` (cloud workers only, 04 §4.33),
and the top-level `type` set is unchanged. A voice-call message is now stored in the transcript as a
`system/voice_call_talk` row, which is not on stdout (04 §4.27). The CLI → host control-request set is
unchanged (18 subtypes). Its `oauth_token_refresh` gains `token_state` and `refused_call`, and its 401
path now tolerates a same-token answer to a "not refused" ask (08 §8.7). Host → CLI gains two
`@internal` requests, `set_message_waiting` and `prompt_draft_activity`, plus `reload_plugins.refuse_if_busy`
(07). `update_environment_variables` now answers `{applied: [...]}` (06 §6.7), and `supersedes` /
`retracted_message_uuids` also cover a response whose tool call could not be parsed (03 §3.3–3.4).
Every other change is additive. No handler ClaudeUI depends on changed shape, so there are 0
consumed-wire breaks. The OAuth `TOKEN_URL`, client ids, the refresh body and the authorize and
exchange bodies are unchanged. The prod config gained `PRIVACY_CONSENTS_SCOPE_REGISTERED: true`, so
cli.js's claude.ai **login** scope list now ends with `user:privacy_consents:write`, which
`CLI_OAUTH.loginScopes` requests too (owner, 2026-11-23). The host-token anchors (the gate and its entrypoint
set, the reason enum, the env credential with `refreshToken:null`, the env-update allowlist and the
child-env scrub) hold, at new offsets (02 §2.14, 06 §6.7, 08 §8.7). The auto-mode stage-2 prompt is byte-identical apart from its
runtime slot's name, and the default rules are byte-identical (21 / 1 / 72 / 16). The
classifier-bypass predicate now strips more wildcard shell rules; 14 §3.0 records it and
ClaudeUI's `isClassifierBypassingRule` mirrors it. `bash-output-streaming` applies on all three platforms through its
≤2.1.319 branches: the late-callback guard and the two-argument `startPolling` are gone (its README).
The boot probe, the cross-platform apply and the sdk-contract suite passed. The live patch
suites are run separately and are not recorded here.

**2.1.321 bounded verification (2026-11-10, facts slice):** compared pristine darwin-arm64 concats
and native `--help` against 2.1.319. `--help` is byte-identical (83 flag lines). The baked model
catalog gains `claude-fable-5-2` and `claude-mythos-5-2` and the `fable` alias moves to Fable 5.2,
mirrored in `src/shared/` (13). Zod `subtype` literals +2: `system/ui_notify` and `ui_notify_cancel`
(plugin `$.ui` surface, emitted only when `CLAUDE_CODE_NOTIFICATIONS_HOST` is set; ClaudeUI sets
none, like the already-present `ui_toast` / `ui_status`; not consumed). The
`<task-notification>` envelope builder is byte-identical; a background command's description inside
`<summary>` is now clipped to its first 500 and last 300 characters when over 1,000 (`src/core/services/task-notification-xml.ts`
header). Hand-back sentences, OAuth constants, the OAuth login/refresh bodies (the exchange and
refresh requests now run behind an abortable 30 s wrapper; bodies and headers unchanged), the
host-token contract anchors, `DANGEROUS_*` lists, worktree result strings and the auto-mode
stage-2 prompt and default rules (14) are unchanged. Patches: three anchors moved by one token
each (subagent-streaming Patch C: the converter head's second argument is now a call,
`FN(e,s())`; bash-output-streaming Part A: a late-callback guard opens `onProgress`; Part B:
`startPolling(id,flag)` takes a second argument), re-anchored as described in each patch README.
Boot probe ok; all three patches apply to the win32-x64, darwin-arm64 and linux-x64 bundles; live
suites 3/3 on haiku (bash-output-streaming 9/9, subagent-streaming 9/9, voice-server anchors);
`sdk-contract` 11/11.

**2.1.319 bounded verification (2026-11-09):** bundled build and the compatibility floor are
2.1.319; the banner names it. Compared pristine darwin-arm64 concats against 2.1.317. `--help`
and the model catalog are byte-identical (13); the SDK converter, the system arms and the control
subtypes ClaudeUI sends or answers are unchanged; OAuth and host-token anchors unchanged. Additive
only: `result.credential_expires_at` / `stopped_by_permission_check` / `process_turn_threads` (03
§3.7), `system/status.resume_held_for_plan` (04 §4.3) and notification key `config-two-files` (04
§4.14), control `set_has_subscribers` (07 §7.3), four `permission_denied.decision_reason_code`
values (04 §4.25), `tool_progress.inner_call` (03 §3.8), and two new `<result>` lines of a
hand-back (04 §4.4). `subagent-streaming` Patch C re-anchored on the `case"progress":` dispatch
head because the chain gained a new first arm (its README). All three registry patches apply to
win32-x64, darwin-arm64 and linux-x64; the darwin boot probe passes; the sdk-contract suite passes
(9/9); `test:patch` passes 3/3 (subagent-streaming 9/9, voice-server-anchors 4/4,
bash-output-streaming 9/9, Haiku 5.5). Linux and Windows bundles were applied and syntax-checked, not
executed.

**2.1.317 bounded verification (2026-11-04):** bundled build and the compatibility floor are
2.1.317; the banner above now names it. All three registry patches apply to win32-x64,
darwin-arm64 and linux-x64 (Linux ELF rebundling remains unsupported), and the darwin boot probe
passes (warn-only gate on macOS). `subagent-streaming` Patch C needed a re-anchor: 2.1.317 deleted
the remote/container-only `bash_progress` arm from the SDK converter's `case"progress":` chain (now
`else if(e.data.type==="tool_heartbeat")`) and moved the `agent_progress` predicate into an
**imported** binding in another chunk (its README). The bundle's own layout also changed: Bun now
writes `bytecode.len` as "start of this module's bytecode → start of the contents region" and
`module_info` as `[0,0]`, so `rebundle-cli` reads those dropped fields as lengths only (01 §1.12).
Model catalog: 22 models, same ids, aliases, context windows, pricing, output limits, default and
per-effort cost indexes; only capability flags moved — `tool_loaded_text` added to 18 models and
`total_tokens_reminder` dropped from `claude-opus-5-5` and `claude-sonnet-5-5` (neither flag is
mirrored). `DANGEROUS_DIRECTORIES`/`DANGEROUS_FILES` (agent-control paths), the `EnterWorktree`
result strings and the three internal cloud-session queries are unchanged. Auto-mode stage-2 prompt
is byte-identical to 2.1.308; the default rule lists changed by exactly one entry (the
`Scheduled-Task Fires` allow rule is gone: 21 environment / 1 hard-deny / 72 soft-deny / 16 allow).
Offline SDK contracts pass 6/6. Native macOS/Linux execution, the live patch suites
(`test:patch`), voice transcription and the full hidden/provider/plugin surface were not verified;
the banners in the per-version notes below are historical.

**2.1.308 bounded verification (2026-10-22):** bundled build and compatibility floor
are 2.1.308. Against pristine 2.1.306, the complete baked model catalog (19,901
characters), production OAuth URL/client constants, native long-flag set are unchanged. The schema-literal audit adds three internal
outbound cloud queries (`list_cloud_sessions`, `get_cloud_session`,
`get_cloud_session_transcript`) and the stored attachment `projects_thread_ask`.
ClaudeUI does not send these queries or consume that attachment; no literals were removed. Host-token gates, null-refresh-token
credentials and different-token 401 adoption remain present; no auth exchange was
performed. Auto-mode stage-2 prompt and default rules are unchanged. All three
patches apply unchanged to win32-x64, darwin-arm64 and linux-x64 (Linux ELF
rebundling remains unsupported); Windows boot passes. Offline SDK contracts pass
6/6. Isolated Haiku live patch suites pass: subagent 9/9, Bash 9/9, voice anchors
4/4. Voice start/TCP/stop succeeds on the patched binary; official 2.1.308 rejects
`voice_server_start`. Native macOS/Linux execution, voice transcription and the
full hidden/provider/plugin surface were not verified; the comprehensive banner
below remains historical.
**2.1.306 bounded verification (2026-10-21):** bundled build and the compatibility floor (floor = tested = 2.1.306, ADR-082 §3). Compared the pristine 2.1.293 win32-x64 concat and the native `--help` against 2.1.306: 0 long flags added or removed (71 → 71). Zod `subtype` literals +2: `system/checkpoint_done` (ephemeral transcript bookkeeping with `live_turn_id`/`stored_through_live_index`; not consumed) and `system/rewind_stand_in` (rewind stand-in marker carrying `source_uuid`; not consumed). No removals; unknown system subtypes stay tolerated. Production OAuth constants (`TOKEN_URL`, client ids) and every host-token anchor (the `CLAUDE_CODE_SDK_HAS_OAUTH_REFRESH` gate, the same-token 401 path, `CLAUDE_CODE_SESSION_ACCESS_TOKEN`, `refreshToken:null`, `oauth_token_refresh`) are byte-identical between the two bundles. 0 consumed-wire breaks. Patches: `voice-server` and `bash-output-streaming` applied unchanged; `subagent-streaming` needed only a wider Patch-F sanity window (the sub-agent generator declaration moved to ~21.9k before the RVY gate; anchors unchanged), 2,484 chunks. Boot probe ok; cross-platform apply ok on win32-x64, darwin-arm64 and linux-x64. `test:patch` passes 3/3 on the app account's token (subagent-streaming 9/9 — background subagents still stream 194 stamped `stream_event`s, so 2.1.302's background scheduling does not replace the patch — voice-server-anchors 4/4, bash-output-streaming 9/9), and the localhost SSE ordering fixtures pass (6 tests). Model catalog: Sonnet 5.5 moved to `tier_2_10_cache_read_0_10` (cache reads $0.10/MTok, 2.1.296's change), mirrored in `src/shared/pricing.ts`; `maximum_window:1e6` + `clamp_long_context_without_beta` appeared on the beta-1M models (native-1M set unchanged), `total_tokens_reminder` on every model's capabilities and image limits 2000→2576/maxImageTokens 4784 — none of the three is mirrored. Hidden/provider/plugin surfaces were not re-verified, so the banner stays at 2.1.268.

**2026-09-25 (ADR-079):** the patch counts above predate the patch-set reduction. At that point the registry held three patches — `subagent-streaming`, `voice-server`, `bash-output-streaming` (01 §1.12) — and `bun run test:patch` ran two live suites (`voice-server` had none; its local anchor regression suite was added at 2.1.289). `automode-verdict` joined from pre-release and was removed on 2026-09-28 by owner ruling: auto-mode allow verdicts were not worth a patch, and denials are native `permission_denied` (04 §4.25). Two were removed on 2026-09-27: `subprocess-proxy-strip` (the in-app proxy now reaches cli.js's children) and `skip-securestorage` (multi-account now hands cli.js the active account's token through `CLAUDE_CODE_OAUTH_TOKEN` and answers `oauth_token_refresh`, on Claude Desktop's contract: 02 §2.14, 06 §6.7, 08 §8.7). Of the nine the reduction retired, five were deleted as dead or upstream and four replaced by native surfaces, each documented here against the 2.1.280 bundle: `background_tasks`, `cancel_async_message` and `reload_plugins` (07), `command_lifecycle` (03 §3.21), `rate_limit_event.rate_limit_info.unifiedWindows` (03 §3.11). The app reads the patches a binary carries from `version.json` `patches` (01 §1.12) and runs on Anthropic's unpatched binary with subagent token streaming and live Bash output absent and voice off.

---

## Table of contents

| #   | Doc                                                | What                                                           |
| --- | -------------------------------------------------- | -------------------------------------------------------------- |
| 01  | [Transport](01-transport.md)                       | Spawn, stdio, ndjson, env, startup/teardown, signals, wire log |
| 02  | [CLI flags](02-cli-flags.md)                       | Every `--flag` cli.js accepts — effect, default, interactions  |
| 03  | [Inbound messages](03-inbound-messages.md)         | Every stream-json `type` cli.js emits to us                    |
| 04  | [System subtypes](04-system-subtypes.md)           | Every `system/<subtype>` variant and its fields                |
| 05  | [Stream events](05-stream-events.md)               | `stream_event` deltas — every event.type and delta.type        |
| 06  | [Outbound messages](06-outbound-messages.md)       | Every stream-json `type` cli.js accepts from us on stdin       |
| 07  | [Control outbound](07-control-outbound.md)         | Every control_request subtype we send cli.js                   |
| 08  | [Control inbound](08-control-inbound.md)           | Every control_request subtype cli.js sends us                  |
| 09  | [Initialize](09-initialize.md)                     | Deep dive on the initialize request/response                   |
| 10  | [MCP hosting](10-mcp-hosting.md)                   | `mcp_message` wire protocol + server lifecycle                 |
| 11  | [Cancellation](11-cancellation.md)                 | Three-tier cancellation + timeouts                             |
| 12  | [Maintenance](12-maintenance.md)                   | How to keep the manual and harness in sync                     |
| 13  | [Context window](13-context-window.md)             | How cli.js resolves model context windows + ClaudeUI's mirror  |
| 14  | [Auto mode classifier](14-auto-mode-classifier.md) | `permissionMode: "auto"` — two-stage LLM permission classifier |
| 15  | [Peer sessions](15-peer-sessions.md)               | Peer messages, cross-session socket, holds, context ceilings   |
| 16  | [Goal](16-goal.md)                                 | `/goal`: reply frames, verdict frames, `goal_status` rows      |

---

## Architecture at a glance

```
┌─────────────────────────────────────────┐
│  ClaudeUI (Electron main)               │
│    src/core/sdk/query.ts                │
│    - spawns cli.js                      │
│    - speaks stream-json over stdio      │
│    - hosts SDK MCP servers in-process   │
│    - routes control_requests            │
└──────────────┬──────────────────────────┘
               │ stdin:  NdjsonWriter
               │ stdout: NdjsonReader
               │ stderr: pass-through
               ▼
┌─────────────────────────────────────────┐
│  cli.js                                 │
│    --output-format stream-json          │
│    --input-format stream-json           │
│    --verbose                            │
└─────────────────────────────────────────┘
```

Every line in either direction is exactly `{JSON}\n`. No framing, no length prefix. One object per line.

---

## Message families

Four kinds of things cross the wire:

1. **Stream messages** — `{type: 'assistant'|'user'|'system'|'result'|...}` — the observable state of the agent.
2. **Control requests** — `{type: 'control_request', request_id, request: {subtype, ...}}` — synchronous RPCs. Both sides can initiate.
3. **Control responses** — `{type: 'control_response', response: {subtype: 'success'|'error', request_id, response|error}}` — match by `request_id`.
4. **Control cancels** — `{type: 'control_cancel_request', request_id}` — one-way cancel signal for an in-flight control_request.

See `01-transport.md` for the details, `03-inbound-messages.md` and `06-outbound-messages.md` for the stream messages, `07`/`08` for control requests.

---

## Quick-start pointers

- **"What does cli.js send us when X happens?"** → `03-inbound-messages.md` (type overview) then `04-system-subtypes.md` or `05-stream-events.md` (detail).
- **"How do I trigger Y in cli.js?"** → `07-control-outbound.md` (control subtype); or set a flag at spawn per `02-cli-flags.md`.
- **"cli.js is asking me something, what shape do I respond with?"** → `08-control-inbound.md`.
- **"How does MCP routing work end-to-end?"** → `10-mcp-hosting.md`.
- **"How does auto mode decide to allow or block?"** → `14-auto-mode-classifier.md`.
- **"Session got into a bad state"** → `01-transport.md` wire-log section + `11-cancellation.md`.

---

## Who is this for

- **Future sessions** working on a new cli.js feature or integration.
- **Debugging** a wire-protocol issue that `DEBUG_SDK=1` doesn't immediately diagnose.
- **Maintenance** when Claude Code bumps upstream and the `dictate` gate or message shapes drift.

It is NOT:

- A tutorial for MCP protocol (see the MCP spec)
- A tutorial for the Anthropic API (see docs.anthropic.com)
- A design document (see the ADRs — notably ADR-127 for how ClaudeUI installs and patches Claude Code; ADR-006, the retired rebundling pipeline, for the history)

---

## Conventions

- **Code anchors**: where a behavior was verified, we cite `cli.js@char<offset>` (the character offset in the extracted file of the version cited; no file exists since 2.1.339) or `src/core/sdk/<file>.ts:<line>`.
- **Gating**: when a message or subtype only fires under a specific flag or env var, it's marked **Gate:** at the top of its section.
- **Versions**: if a field was added in a specific cli.js version, it's annotated `(added 2.1.X)`. If it was removed, `(removed 2.1.Y)`.
- **JSON shapes**: given as JSON with comment annotations (not valid JSON). The actual wire format is strict JSON.

---

## Contributing

See `12-maintenance.md` for the full drift-check workflow. Short form:

1. When you discover a new wire shape / subtype / flag, document it here before (or alongside) the code change.
2. When you fix a drift, update the affected doc with the new cli.js version.
3. Don't use vague language ("mostly always", "sometimes") — if you're unsure, verify with a live probe (or bundle-analyzer on a JS build, 2.1.334 or older) and cite what you checked.

Keep the manual exhaustive. Partial is worse than missing — a half-accurate doc is a trap.
