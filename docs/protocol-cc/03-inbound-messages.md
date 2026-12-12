# 03 — Inbound messages (cli.js → us)

Every top-level `type` cli.js writes to stdout in `--output-format stream-json --verbose` mode. Every line is `{...}\n`.

Verified against cli.js 2.1.114 (patched). Emission architecture detail at `_research_outbound_messages.md` if you need the fine-grained anchors.

---

## 3.1 Emission architecture

cli.js has **three** paths that reach stdout:

1. **Main generator pipeline** (`Ts1` → `M.write(line)`) at char `~12822400`. Everything yielded by the turn generator passes through here.
2. **Control channel** (`h.enqueue`) at char `~12843100+`. Control responses/cancels plus some out-of-band system events (auth_status, rate_limit_event native, permission-mode status, prompt_suggestion, transcript_mirror).
3. **Direct `process.stdout.write`** — used by the ClaudeUI patches that emitted messages (`bash-output-streaming`, subagent-streaming E/G, team-streaming B; all retired, the first two with ADR-127).

A fourth pseudo-path queues vT-class system subtypes (`task_notification`, `task_started`, `task_updated`, `task_progress`, `notification`) through `JtH`, flushed by `ZtH()` at char `~12838006` / `~12840696` (which injects `uuid` + `session_id` at flush time).

---

## 3.2 Catalog

| Type                     | Emitted by                                      | Gate                                                                                      | See                                        |
| ------------------------ | ----------------------------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------ |
| `assistant`              | Generator                                       | Always                                                                                    | §3.3                                       |
| `user`                   | Generator (synthetic tool_result + replays)     | Always                                                                                    | §3.4                                       |
| `stream_event`           | Generator                                       | `--include-partial-messages`                                                              | §3.5, and `05-stream-events.md` for deltas |
| `system`                 | Generator + vT queue + control channel          | Varies per subtype                                                                        | §3.6 + `04-system-subtypes.md`             |
| `result`                 | Generator                                       | Always (once per turn)                                                                    | §3.7                                       |
| `tool_progress`          | Generator                                       | `CLAUDE_CODE_REMOTE` or `CLAUDE_CODE_CONTAINER_ID` for bash/pwsh; Code Mode only for REPL | §3.8                                       |
| `tool_use_summary`       | Generator                                       | Always when tool_use_summary attachment produced                                          | §3.9                                       |
| `rate_limit_event`       | Native, print loop (builder `bKe`, at 22241254) | OAuth sessions; when a window's rounded percentage or reset time moves                    | §3.11                                      |
| `bash_output`            | Patch `bash-output-streaming` (direct stdout)   | Rate-limited ≤1/200ms per tool                                                            | §3.12                                      |
| `auth_status`            | Control channel                                 | `--enable-auth-status` flag                                                               | §3.13                                      |
| `prompt_suggestion`      | Control channel                                 | `promptSuggestions: true` in initialize                                                   | §3.14                                      |
| `transcript_mirror`      | Direct write from file watcher                  | `sessionMirror: true` (ClaudeUI doesn't use)                                              | §3.15                                      |
| `command_lifecycle`      | Native lifecycle forwarder (`mw`, at 22677075)  | The inbound `user` frame carried a `uuid` (ClaudeUI: every frame)                         | §3.21                                      |
| `control_request`        | Control channel                                 | Per inbound subtype — see `08-control-inbound.md`                                         | §3.16                                      |
| `control_response`       | Control channel                                 | One per inbound outbound control_request                                                  | §3.17                                      |
| `control_cancel_request` | Control channel                                 | On abort of pending inbound control_request                                               | §3.18                                      |
| `keep_alive`             | Control channel and the remote writers          | Liveness heartbeat; see the 2.1.333 note below (receivers ignore it)                      | §3.2 note, 06 §6.6                         |

**2.1.326 schema diff (against 2.1.321, darwin-arm64):** the stdout message union (the schema whose
`.describe()` starts "Every conversational and informational message the CLI emits") has the same
top-level `type` set. Its only new member is `system/late_allow_not_run` (04 §4.33). Field additions
are listed in §3.3, §3.4, §3.5 and §3.7.

**2.1.330 schema diff (against 2.1.326, darwin-arm64 concats, read from the bundle, not probed):**
the stdout union goes from 66 to 68 members with the same top-level `type` set. The two new members
are `system/shell_cwd` (04 §4.34) and `system/task_list_statuses` (04 §4.35). Additive fields, all
optional and none read by ClaudeUI (its parsers ignore unknown keys):

- `assistant.api_error` (§3.3) gains `oauth_refresh_store_refused` (a refreshed login could not be
  saved, for example a locked macOS Keychain) and `named_profile_unusable`.
- `user` (§3.4): `client_content_width` (`@internal`, the sending client's chat-column width in CSS
  pixels), and `plugin_approval` in the per-`tool_use_id` display metadata.
- `result` (§3.7): `begun_message_ids` (`@internal`; the API `msg_*` ids of the main conversation's
  responses that began to stream in this turn, only with partial messages on), and the startup
  reason `initialize_fields_not_delivered` (below).
- `control_cancel_request` (§3.18): `takes_late_allow` and `tool_use_id` (`@internal`, only from a
  remote session's worker). ClaudeUI's cancel path keys only on `request_id`.
- `conversation_reset`: `user_message_from_human` (`@internal`, beside `user_message_uuid`).

**2.1.333 (against 2.1.330, darwin-arm64 concats, read from the bundle, not probed):** two additions
to the stdout set, both ignorable by ClaudeUI.

- **`keep_alive`** `{"type":"keep_alive"}`, no other field. The schema (`Mu` @3538917) says either
  side may send it, "the CLI emits it periodically, for example while a long-running control
  request is in progress; receivers must ignore it". For the SDK `startup()` / `prewarm()` path, which
  sets `CLAUDE_CODE_SDK_READS_STARTUP_MARKS`, the CLI also writes `keep_alive` lines with a
  `startup_mark` field (the name of a start-up checkpoint passed) before the initialize response.
  Emitters on the stdio stream (each is `enqueue({type:"keep_alive"})`):
  - the 30 s heartbeat `Yc()` @44844794 (`setInterval(…,30000)`) held for the length of a
    `fork_conversation`, `register_repo_root`, `add_directory` or `stage_file` request and an `mcp_call`
    (handlers @44895853 to @44908230). Since 2.1.333 a `read_file` that sets `upload_if_larger: true`
    with no `anchor` is held the same way (@44896890, `It().finally(Yc())`); 2.1.330 had no heartbeat
    there.
  - `pulseKeepAlive` of the print loop's park (`Zm(hc, CLAUDE_CODE_REMOTE)` @44820960 and @44830310, throttled to one per 30 s,
    `sO=30000` @44155881), so only a remote (`CLAUDE_CODE_REMOTE`) session sends it, and the agent-team
    inbox poll loop (`pulseKeepAlive` at the `poll` generator @44348047).
  - **New in 2.1.333: `probeHost`.** After stdin has reached EOF and the loop is parked on background
    work (`drain.inputClosed && n6s()` @44166639, `probeHost: Zm(hc, lo && !CLAUDE_CODE_REMOTE)` @44830925),
    cli.js writes a `keep_alive` at most every 30 s to find out whether anything still reads its stdout.
    "Host gone" is stdin EOF plus a stdout write error; the `claude -p` wind-down then stops the background
    tasks after `CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS` (`W7n=600000`, i.e. 10 minutes, @7705628; `0` waits
    forever; the stderr text "Nothing reads the output any more; stopping background tasks" @44164734).
    `n6s()` is `qsa()>0 && S("tengu_lonely_heron",!0)` @7711757.
    The remote writers have their own copies (`writeEvent({type:"keep_alive"})` in the session-worker
    heartbeat @43065154, a bridge timer @43430939); they are not on a local stdio stream.

  ClaudeUI: `claude-session.ts` handles unknown top-level types in its default arm and returns (the
  `keep_alive` frame is swallowed, `startup_mark` included). It never ends the child's stdin while the
  child lives, so the host-gone wind-down above cannot fire mid-session; a session that did close stdin
  and kept background tasks would hit the 10-minute ceiling.

- **`written_at`**: an RFC 3339 UTC string on most stdout messages (78 occurrences in the schema, 5 in
  2.1.330; e.g. `init`, `assistant`, `task_*`), stamped when the process wrote the line, on its own clock.
  Only on a message that bears no timestamp of its own. A result held back while background work
  finishes carries the release time, and a message written twice carries each copy's time. Absent on a
  line printed without the writer (the results of most failed starts and an internal error that ends
  the session), on other transports and output formats, and from older emitters. ClaudeUI compares no
  whole frames and reads none of it.

**2.1.334 (against 2.1.333, darwin-arm64 concats, read from the bundle, not probed):** the top-level
type set and the `result` schema are identical. `command_lifecycle` `cancelled` gains `idle` (§3.21;
the bundle report does not record its type); `system/task_notification` gains
`summary_ends_in_waiting_note` and `usage.duration_ms` (04 §4.4). None is read by ClaudeUI.

---

## 3.3 `assistant`

Anthropic-shaped assistant message. Fires on every assistant response, including partial streaming updates (same `message.id` shared across partials).

**Anchors:** main `DB8` transformer at char `6309065`; subagent variants at `7817076` (E), `7656339` (G); teammate at `8648903` (B).

**Gate:** Always (when `outputFormat === 'stream-json' && verbose`). Subagent/team paths need their patches applied.

### Shape (top-level assistant)

```jsonc
{
  "type": "assistant",
  "message": {
    "id": "msg_XXXX",                 // shared across partial updates — upsert by this id
    "role": "assistant",
    "content": [...],                 // Anthropic content blocks: text, thinking, tool_use, citations
    "model": "claude-opus-4-7",
    "stop_reason": "end_turn"|"tool_use"|"max_tokens"|"stop_sequence"|"tool_deferred"|"tool_deferred_unavailable",
    "usage": {
      "input_tokens": 1234,
      "output_tokens": 567,
      "cache_creation_input_tokens": 890,
      "cache_read_input_tokens": 100
    }
  },
  "parent_tool_use_id": null,         // null for top-level; tool_use_id of parent Task when subagent
  "session_id": "...",
  "uuid": "...",
  "error": null                       // populated when assistant generation itself errored
}
```

### Subagent variant (`parent_tool_use_id` non-null)

```jsonc
{
  "type": "assistant",
  "message": {...},
  "parent_tool_use_id": "toolu_parent",   // points to the parent's Task tool_use block
  "agent_id": "...",                       // 2.1.293+: the subagent's task_id (also on `user`)
  "session_id": "...",
  "uuid": "..."
}
```

### Teammate variant (patch `team-streaming-B` — retired)

```jsonc
{
  "type": "assistant",
  "message": {...},
  "teammate_id": "agent-name@team-name",
  "parentUuid": "...",                     // links to parent teammate message
  "session_id": "...",
  "uuid": "..."
}
```

### Field notes

- **`message.id`** is stable across partial updates. A single assistant reply emits ONE `assistant` line per content block: each carries a single-block `content`, all share `message.id`, and each arrives after that block's last `content_block_delta` but BEFORE its `content_block_stop`. The `tool_use` line already carries the fully parsed `input`. Consumer should upsert by id (replace in place) and place each line's block by index/type — see `05-stream-events.md` §5.9. Verified on 2.1.268, 2026-09-18, localhost SSE fixture.
- **`content` blocks** may include `text`, `thinking`, `tool_use`, `citations`. Thinking blocks only present when thinking is enabled.
- **`stop_reason`**:
  - `end_turn` — model ended the turn normally.
  - `tool_use` — model wants to call a tool (tool_use block present; wait for `user` tool_result).
  - `max_tokens` — hit output limit (may recover with continue).
  - `stop_sequence` — hit a configured stop sequence.
  - `tool_deferred` — hook deferred a tool; see `result` subtype.
  - `tool_deferred_unavailable` — MCP tool vanished.
- **Ordering** — parent `assistant` (with Task `tool_use`) arrives first; subagent messages interleave with `parent_tool_use_id`; parent's synthetic `user` tool_result arrives last for that Task. For teams, `system/task_notification` arrives when teammate completes.
- **`supersedes` (2.1.326 widening).** The uuids of earlier messages this one replaces. Before 2.1.326 it was sent only after a refusal fallback. It is now also sent after a response whose tool call could not be parsed, and it can name **user** messages (a refused attempt's tool results), not only assistant frames. The model is re-asked behind a synthetic user frame that carries `retracted_message_uuids` (§3.4), and the next assistant message names the same uuids again in `supersedes`. The emitter is the query loop's `malformed_tool_use_retry` branch (`mt.retractedWireUuids=` @21784956, telemetry `tengu_malformed_tool_use_response`). 2.1.321 already re-asked and tombstoned the response internally but put no retraction on the wire. ClaudeUI reads neither field (it evicts only on `system/model_refusal_fallback.retracted_message_uuids`, `claude-model-fallback.ts`), so a response dropped this way stays on screen, as it did on 2.1.321.
- **2.1.326 additions (`@internal`, not consumed):** `api_error_type` (the response body's `error.type` when it is an identifier, such as `rate_limit_error` or `overloaded_error`), and two new `api_error` values: `tls_cert_signature_failure` and `message_over_context_limit` (the turn's own text is over the model's largest context window; no request was sent).

---

## 3.4 `user`

Four distinct triggers, all top-level `user` messages.

### Trigger 1 — Synthetic `tool_result` (the common case)

After every tool execution finishes, cli.js synthesizes a `user` message whose `content` is an array containing one or more `tool_result` blocks. Yielded from `DB8` at char `~6310878`.

```jsonc
{
  "type": "user",
  "message": {
    "role": "user",
    "content": [
      {
        "type": "tool_result",
        "tool_use_id": "toolu_xxx",
        "content": "<tool output>" | [<content blocks>],
        "is_error": false
      }
    ]
  },
  "parent_tool_use_id": null,
  "session_id": "...",
  "uuid": "...",
  "timestamp": "2026-...",
  "isSynthetic": false,                  // true when from MCP meta-annotation
  "tool_use_result": <raw>,              // populated for tool_result containers
  "origin": "..."
}
```

### Trigger 2 — Replay of prior user messages

When `shouldQuery=false` or during session resume, cli.js re-yields past user messages (char `~12802210`, `~12803763`).

```jsonc
{
  "type": "user",
  "message": {...},
  "isReplay": true,                      // present only on replay paths
  "file_attachments": [...],             // may be present
  "session_id": "...",
  "uuid": "..."
}
```

### Trigger 3 — Echo of a user frame we sent (`--replay-user-messages` only)

With `--replay-user-messages`, an inbound `user` frame that carried a `uuid` is echoed back as
`{type:"user", message, uuid: <client uuid>, isReplay: true, …}` as soon as cli.js accepts it
into its command queue (2.1.280, `.cache/pristine-cli.js` @22833639). ClaudeUI does not pass the
flag; it learns what happened to a message from `command_lifecycle` (§3.21).

Shape same as Trigger 2.

### Trigger 4 — Duplicate message ACK

An inbound `user` frame whose `uuid` cli.js has already received in this process, or finds
already persisted in the session transcript, is skipped as a duplicate (`skipDuplicate` @22456715,
called from the stdin loop @22829853). With `--replay-user-messages` the skip is acknowledged by
an `isReplay: true` echo; a duplicate that was persisted but not received by this process also
gets a `command_lifecycle` `completed`. The one exception: a persisted message whose turn went
unanswered is re-run when nothing else is queued. A host must therefore never reuse a uuid.

2.1.334 changelog: a stream-json `user` frame whose `uuid` is `null` counts as having none. The fix site
was not located in the bundle and the input schemas (`uuid:Re().nullish()` and the like) are identical to
2.1.333's, with no stricter validation. ClaudeUI always sends a string `uuid`
(`claude-session.ts`), so it never reaches this path.

### Native peer messages (another Claude Code process, over cli.js's socket)

Without `--replay-user-messages` the peer's text never reaches stdout: the host sees `command_lifecycle`
`started` for a uuid it never sent, the turn's frames, and the user row on disk. A message cli.js parks
arrives as `system/peer_message_hold`. The wire shapes, the receive policy, the on-disk row and the
release levers are in 15 (§15.2, §15.3.6); how ClaudeUI reads them is 15 §15.6.

### Subagent variant (`parent_tool_use_id`)

```jsonc
{
  "type": "user",
  "message": {...},
  "parent_tool_use_id": "toolu_parent",
  "session_id": "...",
  "uuid": "..."
}
```

### Teammate variant (`teammate_id`)

Per patch `team-streaming-B` (retired) at char `8648903`:

```jsonc
{
  "type": "user",
  "message": {...},
  "teammate_id": "agent-name@team-name",
  "session_id": "...",
  "uuid": "..."
}
```

### Field notes

- **`isSynthetic`** — true when message was synthesized by cli.js (e.g., MCP `setVisibleInTranscriptOnly` annotations).
- **`tool_use_result`** — raw tool result payload (before wrapping in the tool_result block). For MCP tools, shape is `{content, ...mcpMeta}`.
- **`origin`** — carried through from upstream (remote control path). Also cli.js's authorship marker
  on user messages (2.1.241+): `{kind: 'task-notification', …}` on a delivered `<task-notification>`
  (the message converter `case"user"` → `…n.origin!==void 0&&{origin:n.origin}`, and the
  `queued_command` attachment converter `Sur` → `…n.origin&&{origin:n.origin}` on its `isReplay`
  frame), `{kind: 'human'}` on a typed prompt; other kinds include `auto-continuation`, `plugin`,
  `peer`. On disk verified (2.1.285 transcripts: the turn-starting `user` line and the
  `queued_command` attachment, with `commandMode: 'task-notification'`, both carry it).
  **On stdout the delivered `<task-notification>` user frame exists only with
  `--replay-user-messages`, and only for a MID-TURN absorption** (static reading of 2.1.285, S4d):
  the absorbed `queued_command` attachment reaches stdout through the converter `Sur` (the
  `isReplay` frame above), which runs only on the replay path; an IDLE-time completion's turn-starting
  user message is dropped from the SDK stream even with the flag (the stream filter `Gy` drops it via
  `Lae` — a user message whose text carries the `<task-notification>` tag — and `Sbo`, which treats
  `origin.kind: 'task-notification'` as not-external). ClaudeUI passes no `--replay-user-messages`,
  so it never sees this frame live; its live signal is `system/task_notification` (§4.4 of
  `04-system-subtypes.md`: `task_id`, `tool_use_id`, `status`, `output_file`, `summary`, `usage`,
  optional `skip_transcript` / `ambient`; no XML, no result text). Find the functions by the strings
  `function Sur(`, `function Lae(`, `function Sbo(` in `vendor/claude-cli/cli.js`. ClaudeSession
  builds the agent note from that system frame (a backgrounded run only; none for `skip_transcript`
  / `ambient`) and keeps the user-frame path as a fallback deduped per task run; it recognises a
  notification user frame by `origin.kind` first and by the XML only when `origin` is absent (S4,
  ADR-088 amendment). A foreground run also emits `system/task_notification` (its result returns
  through the tool_result), so the frame alone does not mean the model was notified.
- **`isReplay`** — present and `true` only on replay/ack/queued-command paths. Absent on live synthetic tool_result messages.
- **`retracted_message_uuids` (2.1.326, `@internal`, output only).** This field is set only on the synthetic user frame that re-asks the model after a response whose tool call could not be parsed. It holds the uuids of that response's messages, which cli.js has dropped from the conversation, and a host removes them on receipt. It is absent on subagent messages, over Remote Control, and when none of the response's messages was sent. The converter `case"user"` adds it from `retractedWireUuids` (@20595468). ClaudeUI's `handleUserMessage` ignores a string-content frame that is not a task notification, so the frame and the field are both dropped (§3.3 `supersedes`).
- **Input-only additions (2.1.326, `@internal`, ClaudeUI sends neither):** `keeps_request_id` names an unanswered permission card that the sender keeps up behind this message. `run_input` is new as well.
- **`parent_tool_use_id`** — null for top-level; non-null when the user message is inside a subagent's tool execution.

---

## 3.5 `stream_event`

Low-level Anthropic SSE events forwarded from the streaming layer. Raw building blocks of partial assistant updates.

**Anchors:** main path at char `~12805167`; `DB8` subagent progress at `6310167`; subagent patches E/G at `7816704`/`7656163`; teammate patch B at `8648236`.

**Gate:** `--include-partial-messages` (option `includePartialMessages: true`). Subagent/team variants need their ClaudeUI patches.

### Shape

```jsonc
{
  "type": "stream_event",
  "event": {
    "type": "message_start"|"content_block_start"|"content_block_delta"|"content_block_stop"|"message_delta"|"message_stop",
    ...
  },
  "parent_tool_use_id": null,
  "session_id": "...",
  "uuid": "...",
  "ttft_ms": 412                        // only on first stream_event of an assistant turn
}
```

Teammate variant has `teammate_id` instead of `parent_tool_use_id`.

### `event.type` values

See `05-stream-events.md` for complete delta shapes. Summary:

- `message_start` — skeleton with initial message id, role, model, empty content, input-token usage
- `content_block_start` — new content block starts (text, thinking, tool_use, citations)
- `content_block_delta` — incremental update to the current block
- `content_block_stop` — block finished
- `message_delta` — running output token count + cache hits
- `message_stop` — message finished

### Field notes

- **`ttft_ms`** — time-to-first-token. Present only on the first `stream_event` of an assistant turn. Useful for startup latency metrics.
- **`parent_tool_use_id`** non-null for subagent stream events (via patches).
- **`owed_rows` (2.1.326, `@internal`)** — rides with `user_message_uuid` on a turn's first main-thread `stream_event`. It lists the uuids of transcript rows that the turn wrote before its first model request and that change what Claude holds of a claude.ai Project. It is stripped where `user_message_uuid` is, and ClaudeUI ignores it.

---

## 3.6 `system`

Umbrella type with 14+ subtypes. See `04-system-subtypes.md` for each subtype's shape.

Every system message contains minimally:

```json
{
  "type": "system",
  "subtype": "...",
  "session_id": "...",
  "uuid": "..."
}
```

Notable: `session_id` and `uuid` are injected by `ZtH()` at flush time for vT-class subtypes (not always set at inner emit site); they're always present on main-generator subtypes.

---

## 3.7 `result`

Emitted exactly once per turn, last message of the turn.

**Anchors:** `12802423` (early shouldQuery=false exit), `12810124` (normal end), others by subtype — see table.

**Gate:** Always (one per turn).

### Shape (common)

```jsonc
{
  "type": "result",
  "subtype": "success"|"error_max_budget_usd"|"error_max_structured_output_retries"|"error_max_turns"|"error_during_execution",
  "is_error": false,
  "api_error_status": null,
  "duration_ms": 4567,
  "duration_api_ms": 2345,
  "num_turns": 3,
  "result": "<final assistant text>",
  "stop_reason": "end_turn"|"tool_use"|"max_tokens"|"stop_sequence"|"tool_deferred"|"tool_deferred_unavailable",
  "session_id": "...",
  "total_cost_usd": 0.0045,
  "usage": {...},
  "modelUsage": {...},
  "permission_denials": [...],
  "structured_output": {...},            // when --json-schema is used
  "terminal_reason": "...",              // from terminator (max-turns hook, cost gate, etc.)
  "stopped_by_permission_check": true,   // 2.1.319 @internal: auto mode ended the turn itself after a run of no-verdict responses
  "credential_expires_at": "ISO-8601",   // 2.1.319 @internal: end of a stored claude.ai login's refresh chain; absent for API-key / env-token / host-token spawns
  "process_turn_threads": {...},         // 2.1.319 @internal: CPU ms of the turn by thread, keyed by process_turn_states + between_turns
  "api_error_type": "...",               // 2.1.326 @internal: error.type of the API error that ended the turn (as on assistant, §3.3)
  "restored_rewind": {...},              // 2.1.326 @internal: {request_id, last_message_uuid} after a usage-limited rewind_conversation was restored
  "invalid_config_file": {...},          // 2.1.326, error results: {path, is_global, backup_searched, backup_path?} for a config file that is not valid JSON
  "policy_answer": "...",                // 2.1.326 @internal, error results: what the process holds of the org's policy limits (+ policy_answer_reason)
  "fast_mode_state": {...},
  "uuid": "...",
  "errors": ["..."],
  "deferred_tool_use": { "id", "name", "input" }   // on tool_deferred* stop_reasons
}
```

### The zero-turn pointer `result` of a hand-back (2.1.293, probed 2026-10-19)

"Emitted exactly once per turn" has one exception. When a `SubagentHandback` subagent finishes (auto
mode, §4.4), cli.js delivers its report to the parent as a prompt that starts the parent's turn, and
ALSO emits the subagent's `task_notification` as a "pointer" (`shouldQuery: false` — it never queries
the model). That pointer has no turn of its own, but cli.js still brackets it on the wire: `system/init`
then

```jsonc
{ "type": "result", "subtype": "success", "num_turns": 0, "result": "", "duration_api_ms": 0,
  "stop_reason": null, "total_cost_usd": <same cumulative figure as the previous result>,
  "origin": { "kind": "task-notification", "producer": "session-task", "runId": "..." } }
```

It lands between turns (observed: after the hand-back prompt's turn was queued, before the next
turn). It ends no turn, so ClaudeUI keeps the cost/`modelUsage` replace and nothing else: no
`session:result`, no idle flip, no queue flush, no attention or "Ready for input" (`claude-session.ts`
`handleResultMessage`, `isHandbackPointerResult`). A background Bash's notification carries the same
`origin` with `num_turns >= 1` and is a real turn.

### A hand-back that starts an extra turn behind the parent's `result` (2.1.293, probed 2026-10-19, n=1 per case)

cli.js drains its queue (where the hand-back prompt waits) only at the START of a main-agent model
round. So when the subagent's `task_notification` (`handback` `send` / `flagged`) arrives:

- BEFORE a round starts (`system/status` `requesting`, no `parent_tool_use_id`): the prompt is folded
  into that round. One turn, one `result`, nothing after it.
- AFTER the parent's last round began: the turn ends with the prompt still queued and cli.js starts
  an EXTRA turn about 17 ms after the `result` (`system/init`, `status requesting`, the reply, a second
  `result` with `origin.kind: "peer"`, `num_turns` 1), then the zero-turn pointer `result` above.

Nothing in the first `result` tells the two apart (same keys; `queued_turn_count` counts user sends only;
`post_turn_summary.status_detail` is model-written and misleading). Only frame order does. ClaudeUI sets
`pendingHandbackWake` on a hand-back notification of a MAIN-agent task (a nested child's, `task_started`
`parent_task_id` / `spawn_depth` > 1, reports to its parent subagent and never sets it), clears it on the
next `system/status` `requesting`, and carries `pendingWake: true` on the `session:result` it is still set
at. The renderer does not raise attention or "Ready for input" for that result; the extra turn's own result
does. A `message_start` / assistant frame cannot be the clear point: they trail the round's request by
seconds, and a notification landing in that gap would wrongly read as folded. The race between the
notification frame (about 10 ms behind the enqueue) and a round start is untested, so the renderer also
applies the normal gate 3 s after a `pendingWake` result if no turn has started
(`useClaudeEvents.ts` `PENDING_WAKE_GRACE_MS`); the core reports the session running at the extra turn's
`status requesting`, which cancels that timer.

That `requesting` is also the signal for ANY turn cli.js starts by itself behind an intermediate
`result` — a background task's notification continuing the work (`system/init`, `status requesting`, …),
with no pending hand-back at all: a main-level `requesting` (no `parent_tool_use_id` / `agent_id`) on an
idle session reports it running, so the sidebar dot does not read `idle` from the notification until the
turn's first assistant frame, seconds later. A subagent's rounds emit none; neither does the zero-turn
pointer `result`. A round that is cancelled or fails ends with its own `result` (or the process
ending), which sets idle as for any turn.

### Cumulative vs per-turn fields (probed 2026-07-15 against the pinned binary)

- **`total_cost_usd` and `modelUsage` are CUMULATIVE within one cli.js process** —
  turn 2's values include turn 1's. They reset to zero when a process is
  respawned with `--resume` (a resumed process reports only post-resume usage;
  no restore of the prior tracker). Consumers must REPLACE, never `+=`, per
  process, and fold across process boundaries (see claude-session.ts's
  `costBaseUsd`/`liveTotalCostUsd` split and cross-engine-dispatcher.ts's
  `lastReportedTotalCostUsd` delta baseline).
- **`usage`, `duration_ms`, `duration_api_ms` are PER-TURN.**
- `modelUsage` entry shape (per model id key):
  `{ inputTokens, outputTokens, cacheReadInputTokens, cacheCreationInputTokens,
webSearchRequests, costUSD, contextWindow, maxOutputTokens }` — `costUSD` is
  the authoritative per-model cost (cumulative, as above).
- **`result` records are NOT persisted to transcript JSONL** (verified across
  46 real transcripts) — cost/duration are not recoverable from a transcript;
  ClaudeUI reconstructs duration from line-timestamp turn spans and cost from
  per-message `model` + `usage` × pricing tables (session-history.ts).

### Subtype detail

| Subtype                                               | Trigger                                                    | Key fields                                                                                |
| ----------------------------------------------------- | ---------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `success`                                             | Normal turn completion                                     | `is_error:false`, `result` = last assistant text                                          |
| `success` + `stop_reason:"tool_deferred"`             | Hook deferred a tool                                       | `deferred_tool_use` populated                                                             |
| `success` + `stop_reason:"tool_deferred_unavailable"` | MCP tool vanished mid-turn                                 | `deferred_tool_use` populated                                                             |
| `error_max_budget_usd`                                | `--max-budget-usd` exceeded                                | `errors: ["Reached maximum budget ($N)"]`, `is_error:true`                                |
| `error_max_structured_output_retries`                 | JSON schema validation failed too many times               | `errors: ["Failed to provide valid structured output after N attempts"]`                  |
| `error_max_turns`                                     | `--max-turns` limit hit                                    | `errors: ["Reached maximum number of turns (N)"]`, `num_turns` = exact count              |
| `error_during_execution`                              | Stop-reason / content mismatch, or sandbox startup failure | `errors: ["[ede_diagnostic] result_type=... last_content_type=... stop_reason=...", ...]` |

A required sandbox that cannot run reaches ClaudeUI three ways at once: a zeroed `error_during_execution` result (`num_turns: 0`, `is_error: true`, the message in `errors`, `startup_failure_reason: "sandbox_required_unavailable"`), two lines on stderr, and exit code 1. Probed 2026-11-13 on cli.js 2.1.321 through the harness, without `CLAUDE_CODE_STARTUP_FAILURE_RESULTS` in the environment, in three spawn shapes: the user message written at spawn (an automation run), streaming input with no message yet, and the same with no settings source (a dispatch target). The result arrives first and the exit follows about a second after the spawn. The result schema's own text says a startup failure result is written for most reasons only when the host sets that variable, and on every stream-json run for `org_config_required_unavailable`, `org_config_refused` and `config_file_invalid`; a 2026-11-12 probe of the sandbox case recorded the stderr lines and no result. So a consumer treats a result that is not a success as a failure and also handles a bare exit: a session reports the result's `errors` with its stderr tail, a dispatch target fails the turn on the result once its own turn has started, else on the process exit, quoting the stderr tail, and an automation run fails on either (ADR-116).

2.1.326 adds the startup reason `managed_settings_not_delivered`. It is written when cli.js was started with `--managed-settings-in-initialize` (02 §2.14b) and cannot use the managed settings in the initialize request; `errors` says which case. ClaudeUI does not pass that flag, so this reason never reaches its spawns. A config-file failure's result now also carries `invalid_config_file` with the file's path, and ClaudeUI does not read it.

2.1.330 adds the startup reason `initialize_fields_not_delivered`, the same failure for `--initialize-fields` (02 §2.14b): the `settings` or `disallowedTools` named there were missing from the initialize request or could not be used. ClaudeUI passes neither flag.

### Ordering

The `result` is the LAST message of a turn. All other messages (stream_events, assistant, user, system) arrive before it. Consumer can treat `result` arrival as the turn-complete signal — but **turn-complete ≠ conversation-idle**, see below.

### `result` vs background tasks (probed 2026-08-26 against 2.1.241)

A `result` marks the end of the MAIN agent's turn only. It carries **no field** indicating that
background tasks are still running, and it fires even while they are:

- **Launch + end turn:** `assistant` (Agent tool_use) → `system/task_started` (`local_agent`) →
  synthetic tool_result ("Async agent launched successfully") → assistant text → `result`
  (`stop_reason: "end_turn"`), all while the subagent keeps streaming (its `assistant`/`stream_event`
  messages with `parent_tool_use_id` continue AFTER this `result`).
- **Idle-time completion** (task finishes while the main agent is between turns): cli.js
  auto-continues the conversation — `system/task_notification` → a **fresh `system/init`** →
  assistant message(s) → that turn's own `result` (`num_turns` restarts at 1). No user-role
  `<task-notification>` XML message was observed on the wire for `local_agent` completions in
  2.1.241 — the prompt injection is internal to cli.js (older versions re-emitted it; the
  claude-session.ts handler for that shape is kept for compatibility).
- **Mid-turn completion** (task finishes while the main turn is still running): the notification is
  absorbed into the CURRENT turn — `system/task_notification` arrives before the turn's single
  `result`, and no intermediate `result` exists.

Consequence for consumers: "the conversation is waiting for the user" must be derived by tracking
`task_started`/`task_notification` (§4.5/§4.4) and checking for active auto-continuing task types at
`result` time. Because mid-turn completions are absorbed, that tracked state is always accurate at
the moment a `result` is observed. cli.js's own interactive UI uses the same rule (busy predicate
`DCn`/`CF`, `cli.js@char6097665`/`@char6097331` in 2.1.293 — `S3e`/`rsi` in 2.1.241; the print loop's
own check is `nl`/`o_`/`e_` near `@char34396201`): active tasks of type `local_agent`, `remote_agent`
(unless `isLongRunning`), `in_process_teammate` (unless `isIdle`), or `local_workflow` ⇒ busy;
`local_bash` shows as idle-with-shell; monitor types never count as busy.

ClaudeUI deliberately counts MORE than that predicate. Probed live on 2.1.293 (2026-10-19): a
background Bash's terminal `task_notification` starts an auto-continued turn of its own, exactly like
an agent's, and `task_started` always precedes the `result` of the turn that launched the task. So the
emitter stamps `wakesParent` on every `session:task-started` record (`src/shared/waking-task-types.ts`:
the four agent-like types plus `local_bash`, `monitor_mcp`, `monitor_ws`, `mcp_task`; not `dream`,
`auto_mode_scan`, `local_memory_import` or an unknown type), and the `session:result` observer
(`useClaudeEvents.ts`) skips attention and "Ready for input" while any such record is live. Accepted
cost: a session that leaves a dev server or watcher running gets no turn-end yellow.

---

## 3.8 `tool_progress`

Periodic elapsed-time tick from a tool execution. Two variants.

**Anchors:** `6309812` (REPL), `6310593` (Bash/PowerShell).

### Bash/PowerShell variant

**Gate:** `CLAUDE_CODE_REMOTE=1` OR `CLAUDE_CODE_CONTAINER_ID` set. In stock local use, these do NOT fire. Rate-limited to ≤1 per `wV4` ms, LRU-bounded to `OV4` entries.

```jsonc
{
  "type": "tool_progress",
  "tool_use_id": "toolu_xxx",
  "tool_name": "Bash"|"PowerShell",
  "parent_tool_use_id": "...",
  "elapsed_time_seconds": 3.5,
  "task_id": "...",
  "session_id": "...",
  "uuid": "..."
}
```

### REPL variant

**Gate:** Code Mode only (2.1.319): `CLAUDE_CODE_EXPERIMENTAL_CODE_MODE` (`yM`, `cli.js@char1140276`)
turns it on, and the opt-in is refused for an entrypoint other than `cli` or a non-interactive
session, so a stream-json session (ClaudeUI) never gets it. The converter arm is
`le()&&e.data.type==="repl_tool_call"` (`@18999683`); 2.1.319 also adds an `inner_call`
member (`{tool_name, tool_input, tool_use_id, phase, input_withheld?}`, builder at `@35849642`) beside
`repl_call`, which stays.

```jsonc
{
  "type": "tool_progress",
  "tool_use_id": "...",
  "tool_name": "REPL",
  "parent_tool_use_id": "...",
  "elapsed_time_seconds": 0,
  "repl_call": {
    "inner_tool_name": "Read",
    "inner_tool_input": {...},
    "inner_tool_use_id": "...",
    "phase": "start"|"in_progress"|"complete"
  },
  "session_id": "...",
  "uuid": "..."
}
```

---

## 3.9 `tool_use_summary`

Summary of a tool-use sequence. Emitted when a `tool_use_summary` attachment flows through the main stream loop.

**Anchor:** `12806949`.

**Gate:** Always when the summary attachment is produced (typically after long tool sequences).

```jsonc
{
  "type": "tool_use_summary",
  "summary": "text",
  "preceding_tool_use_ids": ["toolu_...", "toolu_..."],
  "session_id": "...",
  "uuid": "..."
}
```

**Note:** Not currently typed in our `SDKMessage` union. May be dropped by the harness's type discriminator. Handle explicitly if needed.

---

## 3.10 `request_usage` (retired)

Emitted only by the deleted `request-usage` patch; no build since 2.1.280 writes it. The same per-request numbers arrive natively on `stream_event` `message_start` (`message.usage`) and `message_delta` (`usage`) — see `05-stream-events.md`.

---

## 3.11 `rate_limit_event`

Subscription rate-limit state, parsed from the `anthropic-ratelimit-unified-*` headers of the
inference responses. Native; the `rate-limit-relay` patch that used to add a
`header_utilization` field was deleted at 2.1.280.

**Anchor (2.1.280, `.cache/pristine-cli.js`):** `rate_limit_info` schema `nSr` @2128537; the
builder `bKe` (@22241254) fills `unifiedWindows` from the account state via `Xr`, and the print
loop enqueues the event (`let I=bKe(h);if(!I)return;if(Ee.enqueue(I),…` @22708343).

**Gate:** OAuth subscription sessions. `unifiedWindows` is absent until the first response
carrying the headers, and always absent for API-key, Bedrock and Vertex sessions.

```jsonc
// probes/rate-limit-relay/official.three-turn.jsonl:7 (official 2.1.280, Haiku 4.5)
{
  "type": "rate_limit_event",
  "rate_limit_info": {
    "status": "allowed", // "allowed" | "allowed_warning" | "rejected" — the LIMITING window
    "resetsAt": 1790209200, // epoch seconds, limiting window
    "rateLimitType": "five_hour", // which window is limiting
    "overageStatus": "rejected",
    "overageDisabledReason": "org_level_disabled_until",
    "isUsingOverage": false,
    "unifiedWindows": {
      "five_hour": { "utilization": 0.77, "resetsAt": 1790209200 },
      "seven_day": { "utilization": 0.29, "resetsAt": 1790398800 }
      // "seven_day_overage_included": {…} — per-model weekly bucket, only for accounts that have one
    }
  },
  "uuid": "...",
  "session_id": "..."
}
```

- `unifiedWindows.<window>.utilization` is a **fraction**, usually 0–1. The schema says values
  above 1 occur "when usage legitimately runs past a window's cap". `resetsAt` is epoch seconds.
  cli.js drops a window whose `resetsAt` has already passed (`va` @13719730).
- The top-level `status` / `resetsAt` / `rateLimitType` / `utilization` describe only the
  currently limiting window. `utilization` there is present only in some states.
  `unifiedWindows` tracks every window on every observation.

**When it fires.** The schema describes it as: "events are emitted when a window's rounded
percentage or reset time moves, not only on status transitions". Observed on the official binary
(`probes/rate-limit-relay/probe-change.out.txt`): four turns 45 s apart, five-hour utilization
0.78 → 0.79 → 0.79 → 0.80, produced three events. The turn that left every window at the same
rounded percentage produced none. So expect at most one event per turn, and none for most turns
of a long session.

**Consumer:** `ClaudeSession.handleRateLimitEvent` → `usageFetcher.updateFromRateLimitWindows`
(`five_hour` → `fiveHour`, `seven_day` → `sevenDay`, fraction × 100, epoch → ISO). The other
windows keep their values from the last `/api/oauth/usage` read.

---

## 3.12 `bash_output` (PATCHED, retired with ADR-127)

No binary ClaudeUI runs emits it since ADR-127: the `bash-output-streaming` patch went with the rebundling pipeline (01 §1.12). Kept for reference.

Live Bash output from patched `onProgress` callback. Rate-limited ≤1 per 200ms per tool.

**Anchor:** `9180620` (patched by `patch/bash-output-streaming/`).

**Gate:** Patch applied. Rate-limited.

```jsonc
{
  "type": "bash_output",
  "tool_use_id": "toolu_xxx",
  "output": "<larger window, last ~100 lines>", // larger window
  "full_output": "<smaller window, last ~5 lines>", // smaller window (naming is misleading)
  "total_lines": 42,
  "total_bytes": 1234
}
```

- Field names are misleading (inherited from `onProgress` arg positions).
- No `session_id` / `uuid`.
- Note: older patch README mentions `bash_output_init` — not present in current bundle; patch now uses `bash-early-poll` (calls `I3.startPolling()` directly).

---

## 3.13 `auth_status`

Authentication-status stream event.

**Anchors:** initial at `~12866602`; subscription updates at `~12824916`.

**Gate:** `--enable-auth-status` CLI flag (NOT the initialize payload field — see `02-cli-flags.md` and `09-initialize.md`).

```jsonc
{
  "type": "auth_status",
  "isAuthenticating": false,
  "output": "human-readable status",
  "error": null,
  "uuid": "...",
  "session_id": "..."
}
```

Fires once after initialize (if enabled) plus additional times when auth state changes.

---

## 3.14 `prompt_suggestion`

Prompt auto-suggest feature.

**Anchor:** `12838769`.

**Gate:** `promptSuggestions: true` in initialize payload + non-null suggestion from generator.

```jsonc
{
  "type": "prompt_suggestion",
  "suggestion": "text",
  "uuid": "...",
  "session_id": "..."
}
```

---

## 3.15 `transcript_mirror`

File-watching transcript mirror.

**Anchor:** `12823846`.

**Gate:** `sessionMirror: true` CLI flag (`--session-mirror`). **ClaudeUI does NOT use this** — documented here for completeness.

```jsonc
{
  "type": "transcript_mirror",
  "filePath": "/path/to/transcript.jsonl",
  "entries": [...]
}
```

---

## 3.16 `control_request`

cli.js initiating a request to us. Handled by `ControlChannel` — see `08-control-inbound.md`.

```jsonc
{
  "type": "control_request",
  "request_id": "<13-char random>",
  "request": { "subtype": "...", ... }
}
```

---

## 3.17 `control_response`

cli.js replying to a request WE initiated. Correlated by `request_id`. Consumed by `ControlChannel.handleResponse()`.

```jsonc
{
  "type": "control_response",
  "response": {
    "subtype": "success"|"error",
    "request_id": "<echoed>",
    "response": {...},                // on success
    "error": "...",                   // on error
    "pending_permission_requests": [...]  // side-channel on "Already initialized" error
  }
}
```

---

## 3.18 `control_cancel_request`

cli.js cancelling a pending request IT sent us. One-way, no response expected.

```jsonc
{
  "type": "control_cancel_request",
  "request_id": "<id>"
}
```

Handler fires the AbortController we registered via `beginInbound(request_id)`. See `11-cancellation.md`.

---

## 3.19 Per-turn ordering (stream-json + verbose mode)

Typical sequence within one user turn:

```
1.  system/init                         (first turn of session only)
2.  system/status (status:"requesting")       [gate: includePartialMessages]
3.  stream_event message_start                [gate: includePartialMessages]
4.  assistant                           (partial, shared id with stream_event)
5.  stream_event content_block_* (many)       [gate: includePartialMessages]
6.  assistant                           (partial, refined)
7.  stream_event message_delta (usage)        [gate: includePartialMessages]
8.  stream_event message_stop                 [gate: includePartialMessages]
9.  rate_limit_event                    [only when a window moved]
10. user (synthetic tool_result)        (per tool_use in assistant)
11. tool_progress (possibly many)       [gated]
12. bash_output (possibly many)         [PATCHED]
13. system/task_started, task_updated,  (if tools spawn tasks)
    task_progress
14. (loop to step 3 for additional API turns in multi-turn tool sequence)
15. system/task_notification            (when tasks complete)
16. system/compact_boundary             (if compaction triggered)
17. result                              (terminal; EXACTLY ONE per turn)
```

Subagent messages nest inside step 10 (each with `parent_tool_use_id`). Teammate messages use `teammate_id`.

A user frame that carried a `uuid` adds `command_lifecycle` frames (§3.21): `queued` + `started`
ahead of step 1 when it starts the turn, and `started` right after a step-10 tool_result when a
running turn folds it in.

Control-channel messages (`control_request`/`control_response`/`control_cancel_request`, `auth_status`, `prompt_suggestion`, `bridge_state`) interleave freely — no turn-boundary correlation.

---

## 3.20 Patches vs. unpatched

Since ADR-127 no inbound message exists only because of a ClaudeUI patch. Through 2.1.334 two did, and they are gone with their patches:

- `bash_output` — `bash-output-streaming`
- Subagent `stream_event` with `parent_tool_use_id` — `subagent-streaming` (filter 0 unblock)

(Teammate-tagged messages came from `team-streaming`, retired earlier — 01 §1.12.)

The app runs the same with or without ClaudeUI's one remaining patch: the cards render what arrives, subagent text and thinking come as complete messages through `--forward-subagent-text` (02 §2.1), and Bash output arrives with the final tool result. The only patch-dependent surface is outbound: the `dictate` control request (07 §7.3), which the app uses only when the spawned binary's `version.json` lists `dictate` (01 §1.12), else voice runs on-device.

---

## 3.21 `command_lifecycle`

What happened to one inbound `user` frame, named by the client `uuid` that frame carried. Native;
it replaced the `queue-control` patch's `system/queued_command_consumed` (04 §4.10) for ClaudeUI
on 2026-09-25. cli.js emits **nothing** for a frame sent without a `uuid` — which is why, on the
official binary, a uuid-less queued message sat QUEUED on the card past the point the model read
it. It also emits frames for commands it enqueues itself (cron triggers, teammate shutdown
prompts, deferred-turn resume): those mint a fresh uuid and emit `started` and a terminal state
without `queued`.

**Anchors (2.1.280, `.cache/pristine-cli.js`):** schema `Ev` @2234189 (described as "@internal
Fate of a queued command"); the stdout forwarder `mw` @22677075, which stamps the frame's own
`uuid` and `session_id`; mid-turn fold `started` @14791535; between-turns drain `startBatch`
@22454143.

**Gate:** the inbound `user` frame carries `uuid` (06 §6.2). The inbound schema types it as a plain
string (`ns` @2125908, `uuid: m().optional()` with `m = o()`), so nothing checks its format; it
must be unique (§3.4 Trigger 4).

```jsonc
{
  "type": "command_lifecycle",
  "command_uuid": "d6a3baa8-e2c7-4b64-89ae-87dd294bece0", // the uuid OUR user frame carried
  "state": "queued" | "started" | "completed" | "cancelled" | "discarded" | "refused",
  "uuid": "504cc05e-ef36-48fc-bf70-8f81b19fcc30",         // this frame's own id
  "session_id": "903d5166-8025-4343-b927-eddd67c69bfb"
}
```

| `state`     | Meaning (from the schema description)                                                                                                                                                                                                                                 |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `queued`    | The message entered the command queue.                                                                                                                                                                                                                                |
| `started`   | It drained into a turn: folded into the running turn at a tool boundary, or taken as the prompt of a fresh turn. **The consumption signal.**                                                                                                                          |
| `completed` | The turn that consumed it ended cleanly. For a fold, before that turn's `result`; for a message that started a turn, after it.                                                                                                                                        |
| `cancelled` | Removed by `cancel_async_message`, swept by an `interrupt` with `cancel_queued: true`, caught by a pending cancel just before dispatch (07, `cancel_async_message`), or consumed into a turn that was aborted or died on a hard failure — so it can FOLLOW `started`. |
| `discarded` | The session ended (`end_session`) with the message still queued.                                                                                                                                                                                                      |
| `refused`   | Declined by the session's receive-side policy before entering the queue. Never preceded by `queued`; it will not run.                                                                                                                                                 |

Not a strict pairing: a terminal state can arrive without a `started`, and a turn that fails by
throwing can leave `started` without a terminal state.

**Observed ordering** (official 2.1.280, Haiku, 2026-09-24; `probes/queue-control/official.uuid.jsonl`):

```
mid-turn — sent while a foreground Bash ran
t=5817   → user {uuid: d6a3…}
t=5818   command_lifecycle queued        (1 ms after the frame)
t=17199  user (tool_result of that Bash)
t=17204  command_lifecycle started       (the fold, 5 ms after the tool_result)
         … assistant, answering it
t=20052  command_lifecycle completed
t=20054  result

between turns — sent 1.5 s after the previous result
t=21554  → user {uuid: 8c3b…}
t=21555  command_lifecycle queued
t=21556  command_lifecycle started
t=21561  system/init
         … the turn
t=23615  result
t=23616  command_lifecycle completed
```

A message still queued when a turn ends — the turn reached no further tool boundary to fold it at —
is drained the same way immediately after that turn's `result`, so its `started` follows the
`result`.

**Consumer hazard.** The frames carry `session_id`, and `queued`/`started` precede the turn's
`system/init`. A bootstrap latch keyed on "the first message carrying a `session_id`" is tripped by
them (04 §4.2).

**Transcript.** A message drained as a fresh turn is persisted as the `user` line, with `uuid` = the
client uuid. A message folded mid-turn is persisted at the fold as
`{type:"attachment", attachment:{type:"queued_command", prompt, source_uuid: <client uuid>, commandMode:"prompt", …}}`,
where `prompt` is the frame's `message.content` (a string, or a block array when it carried images
or a PDF).

**ClaudeUI.** `ClaudeSession` sends a queued item under its `itemId` and every other prompt under a
fresh uuid. `handleCommandLifecycle`: `started` → `SessionQueue.consumeById(command_uuid)`, which
places the steer bubble at the true consumption point; `cancelled` → `recallById` (no-op for an
item already consumed); `discarded`/`refused` → `recallById` + `session:warning`; `queued` and
`completed` change nothing. A uuid the queue never saw — every ordinary send, every command cli.js
enqueues itself — is a no-op.
