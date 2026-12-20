# 07 — Control requests (outbound: us → cli.js)

Every `control_request` subtype cli.js accepts from us, grouped by category. Each entry: request fields, response shape, cli.js-side side effects, timing, code anchor.

Verified against cli.js 2.1.114. Main dispatcher at char `~12843876`. Unknown-subtype fallback at `~12860550` emits `"Unsupported control request subtype: <name>"` as an error response and keeps the message loop alive.

---

## 7.1 Envelope

```json
{
  "type": "control_request",
  "request_id": "<13-char random>",
  "request": {
    "subtype": "<name>",
    ...fields
  }
}
```

Response envelope (success):

```json
{
  "type": "control_response",
  "response": {
    "subtype": "success",
    "request_id": "<echoed>",
    "response": { ...subtype-specific shape }
  }
}
```

Error:

```json
{
  "type": "control_response",
  "response": {
    "subtype": "error",
    "request_id": "<echoed>",
    "error": "<message>",
    "pending_permission_requests": [...]?  // only on "Already initialized" (see 09-initialize.md)
  }
}
```

---

## 7.2 Two dispatchers, a bridge, and a gotcha

cli.js has **three** dispatchers. Most subtypes only work on the main one.

| Dispatcher                | Anchor      | Handles                                                                                                                                                                                                                                |
| ------------------------- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Main (stdio message loop) | `~12843876` | 30+ subtypes — the canonical list below                                                                                                                                                                                                |
| REPL bridge (`Pl_`)       | `~11352269` | **Remote-control peer traffic only.** `initialize`, `set_model`, `set_max_thinking_tokens`, `set_permission_mode`, `rename_session`, `file_suggestions`, `interrupt`. Everything else is rejected with "REPL session only supports..." |
| RemoteSessionManager      | `~11747217` | WebSocket bridge side (cli.js hosting remote control peers). Only `can_use_tool` forwarding.                                                                                                                                           |

**Gotcha**: `file_suggestions` and `rename_session` have Zod schemas in the canonical `kc1` union but are ONLY handled in the REPL bridge dispatcher. Sending them on the main stdio channel returns `"Unsupported control request subtype"`. If we want them on stdio, we need an upstream fix or a patch.

---

## 7.3 Session control subtypes

### `initialize`

See `09-initialize.md` for full details. One-shot handshake, sent exactly once per session.

2.1.326 adds three optional request fields (schema, not probed; 09 is not yet updated):

- `mcpServers`: the serializable MCP server entries, read only at launch under `--await-initialize`, as the stdin form of `--mcp-config`. It keeps server credentials off the command line, and the response's `mcp_servers_applied` says whether it was used.
- `managedSettings` (`@internal`): read only under `--await-initialize --managed-settings-in-initialize` (02 §2.14b).
- `resumeOnly` (`@internal`, helper reconnect).

The `sdkMcpServers` settings map also names `dataFlowServer` and `onPersonsMachine` as register-time keys, and a plugin entry can carry `requiredByOrganization` (`@internal`). ClaudeUI sends none of these.

2.1.330 adds six optional request fields and three response fields (schema @2898491, read from the 2.1.330 darwin-arm64 concat, not probed; 09 is not yet updated). ClaudeUI sends none of the request fields, and its initialize handling reads none of the response fields, so nothing changes for it:

- `settings` and `disallowedTools`: read only at launch under `--await-initialize --initialize-fields=settings,disallowedTools` (02 §2.14b), as the stdin form of `--settings` / `--disallowedTools`. The response's `settings_applied` / `disallowed_tools_applied` (`@internal`) say whether the process took them. A host that sent them must send no prompt until they read true.
- `offersBypassSwitchBack` and `keepsBypassHeld` (`@internal`, VS Code extension only, first initialize, from the process that owns stdin): with them a launch in `bypassPermissions` may be started in `auto` instead, or `bypassPermissions` held, and the response carries `bypass_auto_switch: {pause_days, offers_setup, introduces_setup, has_switched, asks_reason}`. `bypassPermissions` is then refused until a `set_permission_mode` with `answers_bypass_switch_back` (below). The switch function returns early unless one of the two fields is true (`AE()` @35708652), so a host that sends neither, as ClaudeUI does, keeps the mode it launched with.
- `cloudEchoBeforeInit` and `cloudStatusBeforeInit` (`@internal`, cloud-hosted sessions only): write the host message's echo, or `system/cloud_session_delta` frames, before the first `init`.

---

### `set_has_subscribers` (2.1.319, `@internal`, not sent by ClaudeUI)

`{subtype: "set_has_subscribers", has_subscribers: boolean | null}` (`cli.js@char3180182`): tells the
CLI whether anybody watches the stream-json output the host passes on (`false` nobody, `true`
somebody, `null` unknown, counts as `true`). It matters only in a CLI started with
`CLAUDE_CODE_STREAM_EVENT_HOLD_MS`, which holds most `content_block_delta` and `thinking_tokens` lines to join
them. ClaudeUI sets none of that, so it never sends it.

---

### `set_message_waiting` (2.1.326, `@internal`, available, not sent by ClaudeUI)

```json
{ "subtype": "set_message_waiting", "waiting": true }
```

Schema `Ano` @3275943, handler @45065706 (2.1.326 darwin-arm64 concat). It tells the CLI that the host
holds a person's message until the running turn's `result` (`true`), or no longer does (`false`). A
`waiting` that is not a boolean answers `error` ("Invalid set_message_waiting: waiting must be true or
false"). The handler calls `sessionState.setHostHoldsMessage(waiting)` and answers an empty success.
The schema text gives the effect: while `true`, **in a Claude Desktop Code session only** (elsewhere
it changes nothing), the turn's end does not wait for the model call behind its `post_turn_summary`.
The `result` then comes sooner, and the summary is written without the model. The turn's end, or the
next user message the host sends, resets it to `false`. An older CLI answers unknown-subtype, and a
CLI that drives a cloud-hosted session rejects it. ClaudeUI spawns with `CLAUDE_CODE_ENTRYPOINT=claude-desktop`,
so it could use this to shorten the gap before a queued message is sent. Whether ClaudeUI's spawns
count as a "Desktop Code session" for this gate was not traced. Not adopted; backlog issue #269.

---

### `prompt_draft_activity` (2.1.326, `@internal`, available, not sent by ClaudeUI)

```json
{ "subtype": "prompt_draft_activity" }
```

Schema `ul` @3277677, handler @45065941. It says that the person is typing a prompt for this session
in the host's composer, and it carries none of the text. Send it at the first key and about every
10 s while typing goes on. The handler acknowledges at once, and when no turn is running it starts
the CLI's between-turns preparation (`if(!Pe.running)nD(Ht)`; the schema text says "the CLI may use
the time to get the next request ready"). During a turn it does nothing. An older CLI answers
unknown-subtype, and a cloud-hosted session rejects it. Not adopted; backlog issue #269.

---

### 2.1.330 host → CLI additions (`@internal`, not sent by ClaudeUI)

The union the schema describes as "Control requests a client sends to drive the loop" goes from 83 to
88 members, all five new ones `@internal`. A sixth request, `update_queued_message`, is handled by the
print loop without a schema in that union. Anchors are 2.1.330 darwin-arm64 concat offsets, read from
the bundle, not probed. Each is rejected in a cloud-hosted session, and an older CLI answers
unknown-subtype.

- **`dictate`** `{op: "start" | "audio" | "stop" | "cancel", language?, pcm?}` (schema `Oa` @3001506,
  handler @36374509). Turns speech the host recorded into text with the service and sign-in of `/voice`.
  `pcm` (with `audio`) is base64 16 kHz mono signed 16-bit little-endian, two seconds at most. A reply is
  `{status: "ok", text, interim, done}` or `{status: "unavailable", reason, text}`; the reply to `stop`
  holds all the words. A dictation ends after two minutes of audio and is dropped after 15 s with no
  request. It is behind the server flag `tengu_virtual_pancake` (`qP()` @5825847; off → the
  unsupported-subtype fallback) and answered only on a host-owned local stdin that does not persist
  frames. The schema text says that a public build answers it only for the VS Code extension. ClaudeUI
  sends it since ADR-127, on a binary its installer patched: the full entry is `dictate`, below.
- **`update_queued_message`** `{message_uuid, priority?: "now" | "next" | "later", before_message_uuid?}`
  (handler @36378821, `P9n()` @34383951). Moves a queued user message: a new priority, or ahead of
  another queued message. A frame that carries `content` or no change is malformed. It answers
  `{outcome: "applied" | "already" | "too_late" | "unsupported"}`, and an error with
  `error_code: "unsupported_request"` when the server flag `tengu_patient_drawbridge` is off (`KIe()`
  @20338647); `system/init.capabilities` lists `update_queued_message_v1` when it is on. ClaudeUI
  withdraws a queued message with `cancel_async_message` instead.
- **`reload_connectors`** `{}` (schema `ii` @3117851, handler @36401371): read the account's claude.ai
  connectors again, then read `mcp_status`. Only for the program that started the process, after
  something a person did.
- **`log_host_events`** (schema `za` @2999871) and **`update_cloud_session`** (schema `Ca` @2998134):
  the host's own telemetry events sent with the CLI's sign-in, and one change to a cloud session
  (rename, archive, delete, pin, ping, …). Both join the `list_cloud_sessions` family (the 2.1.308 bounded
  schema audit, below) and are refused where it is.
- **`comparison_fork`** (schema `Qa` @3098208): from claude.ai's server to a cloud worker that advertises
  `comparison_fork: true` in `system/turn_handoff_available`; a dry run that compares a rebuilt first
  request of a turn with the one it sent.

### 2.1.333 host → CLI additions (`@internal`, not sent by ClaudeUI)

Three more `@internal` requests (schema, 2.1.333 darwin-arm64 concat, read from the bundle, not probed;
they join the "Control requests a client sends to drive the loop" union). An older CLI answers
unknown-subtype. `decide_held_peer_message` and `set_peer_delivery` are accepted only on stdin from the host
that started the process and refused over a remote transport. ClaudeUI sends none of them.

- **`set_host_prompt_open`** `{open: boolean}` (schema `Coi` @3404425): the session waits on a prompt that
  the host draws by itself, such as an approval inside one of the host's own tools (`true`), or no longer
  does (`false`). While `true` and Remote Control is on, the session is reported as waiting, with nothing
  to answer remotely. `true` lasts 90 s, so the host repeats it while the prompt stays open.
  Acknowledged with an empty success.
- **`decide_held_peer_message`** `{hold_id, decision: "deliver" | "drop", always?: {scope: "mine" | "anyone", made_in: "prompting" | "bypass"}}`
  (schema `Toi` @3405166): a person's answer to a held message from another session; `hold_id` comes from
  the `peer_message_hold` frame (04, 15 §15.2.3). `always` goes only with `deliver`. Result
  `{outcome: "delivered" | "waiting" | "denied" | "refused" | "dropped" | "not-decidable" | "gone", always_deliver}`.
- **`set_peer_delivery`** `{shows_held_messages?, session?: {scope, made_in, session_id} | null, account?}`
  (schema `voi` @3406272): what the host knows about delivering messages from other sessions. With
  `shows_held_messages: true`, held frames carry a preview and a hold on mismatched permission modes lasts
  until answered (unless `dialogExpiry` is set). `session` and `account` carry the person's "always
  deliver" choice for one conversation or for their own sessions; a field left out stays as it was.
  Result `{always_deliver}`.

The CLI → host side gained `ui_view` (08 §8.10).

### 2.1.334 host → CLI addition (`@internal`, not sent by ClaudeUI)

One more request (schema @39361418, 2.1.334 darwin-arm64 concat, read from the bundle, not probed):
**`remove_directory`** `{mount_path: string}`, the counterpart of `add_directory`. An older CLI answers
unknown-subtype. ClaudeUI sends neither of the pair.

---

### `interrupt`

Abort the current turn. Instant.

**Anchor:** `~12843876`. Schema `tQ1`.

**Request:**

```json
{ "subtype": "interrupt" }
```

**Response (success):** empty `{}`.

**Side effects:**

- Aborts the turn abort-controller (`k.abort()`).
- Aborts the input abort-controller (`y.abortController?.abort()`).
- Clears `y.lastEmitted`, `y.pendingSuggestion`.

**Timing:** instant. Any in-flight API call and tool execution are cancelled.

**QueryHandle:** `q.interrupt()`.

---

### `end_session`

Graceful shutdown — cli.js flushes output, breaks the main read loop, exits.

**Anchor:** `~12843970`. **No Zod schema** — shape is unvalidated.

**Request:**

```json
{
  "subtype": "end_session",
  "reason": "..." // optional; logged; defaults to "unspecified"
}
```

**Response (success):** empty `{}`.

**Side effects:**

- Logs `[print.ts] end_session received, reason=<reason>`.
- Aborts current turn (same as `interrupt`).
- Calls `oH(mH)` — sends success.
- **Breaks out of the message loop.** Subprocess exits shortly after.

**Timing:** fast; then subprocess exits.

**QueryHandle:** `q.endSession()` (timeout 5 s).

**Warning:** Use this for graceful shutdown. SIGTERM is cruder. Never call this twice — the second call races with subprocess exit.

---

### `set_permission_mode`

**Anchor:** `~12844680`. Schema `Hc1`.

**Request:**

```json
{
  "subtype": "set_permission_mode",
  "mode": "default"|"acceptEdits"|"plan"|"bypassPermissions"|"auto"|"dontAsk",
  "ultraplan": false                // optional, @internal CCR ultraplan marker
}
```

**Response (success):** empty (no explicit `oH` call — success implied by absence of error).

**Side effects:**

- Updates `toolPermissionContext` in app state via `ks1(req, request_id, prev, h)`.
- Optionally flips `isUltraplanMode`.

**Timing:** instant (synchronous state mutation).

**QueryHandle:** `q.setPermissionMode(mode)`.

**Note:** `"ask"` is a legacy mode name — cli.js may accept it but `"default"` is preferred.

**`auto` (2.1.285, re-verified 2026-10-01):** the mode is normalised by `Kg(e.request.mode)`, and `auto` is rejected only when the auto-mode gate is off (`T==="auto"&&!vw()` → `"set_permission_mode:auto rejected — gate not enabled"`), `bypassPermissions` only when disabled by settings. A rejection comes back as a control_response error, which `q.setPermissionMode` throws (the dispatcher's Claude targets fall back to `default`, ADR-088). The full enum is in `14-auto-mode-classifier.md` §1.

**2.1.330:** optional `answers_bypass_switch_back: "bypass_now" | "bypass_always"` (`@internal`, schema @2971755): the person chose `bypassPermissions` when the host asked the question that the initialize response's `bypass_auto_switch` calls for (§7.3 `initialize`). It gives a held `bypassPermissions` back first and saves the answer for this host's later launches. Honoured only from the process that owns stdin, and absent it refuses a held `bypassPermissions`. Nothing is held unless the host sent `offersBypassSwitchBack` / `keepsBypassHeld`, which ClaudeUI never does, so its `setPermissionMode` is unaffected.

---

### `set_model`

**Anchor:** `~12844820`. Schema `$c1`.

**Request:**

```json
{
  "subtype": "set_model",
  "model": "claude-opus-4-7" | "default" | ...
}
```

**Response (success):** empty `{}`.

**Side effects:**

- Resolves `"default"` → user default via `UW()`.
- Mutates active model `i`.
- Persists via `l2(model)`.
- Emits `sessionState.notifyMetadataChanged({model})` and `HH(old, new)`.

**Timing:** instant.

**QueryHandle:** `q.setModel(model)`.

---

### `set_max_thinking_tokens`

**Anchor:** `~12844910`. Schema `qc1`.

**Request:**

```json
{
  "subtype": "set_max_thinking_tokens",
  "max_thinking_tokens": 24000 // or null to clear
}
```

**Response (success):** empty `{}`.

**Side effects:** Computes new thinking config via `y17(max_thinking_tokens, default)`, assigns to `fH`.

**Timing:** instant.

**QueryHandle:** `q.setMaxThinkingTokens(n | null)`.

---

### `apply_flag_settings`

Merge arbitrary settings into the `flagSettings` layer. `null` values delete keys.

**Anchor:** `~12853700`. Schema `Zc1`.

**Request:**

```json
{
  "subtype": "apply_flag_settings",
  "settings": {
    "model": "claude-sonnet-4-6",
    "effort": "high",
    "theme": null // null deletes
  }
}
```

**Response (success):** empty `{}`.

**Side effects:**

- Merges `{...prev, ...settings}`, deletes null-valued keys. **Probed 2026-12-14 on 2.1.346** (`get_settings` and a live
  Bash call): the merge is deep and arrays are UNIONED, so `permissions: { allow: [] }` and `permissions: { allow: null }`
  both leave an earlier `allow` entry in force; sending `allow: ["B"]` over `["A"]` gives both. Rules can be added
  live but not removed. An `ask: ["Bash", "Edit", …]` added this way outranks an `allow` already there (the call asks),
  which is how a Claude dispatch target keeps plan's precedence over edit/command allows (`dispatch.md`).
- Persists via `O76(merged)`.
- `model` key special-cased — updates `l2()`.
- Notifies `LE.notifyChange('flagSettings')`. In 2.1.317 (`wI`) the notify is skipped only when all four of these hold:
  the merge deep-equals the previous flag layer, the entrypoint is `remote_cowork` (`Vm()`), managed-only rules are
  off, and the fast-mode re-check (`ng`) finds nothing to refresh. So ClaudeUI's empty `apply_flag_settings({})` (entrypoint `claude-desktop`)
  always notifies. The notify invalidates the whole settings cache (`invalidateAll`) and fans out to the headless
  subscriber, which rebuilds the permission context from disk. See 02-cli-flags §2.6, "Settings edits while running".

**Timing:** fast (disk write).

**QueryHandle:** `q.applyFlagSettings(obj)`.

---

### `get_settings`

Full settings dump — effective + per-source + applied + errors.

**Anchor:** `~12854100`. Schema `Gc1`. Response schema `N3Y`.

**Request:**

```json
{ "subtype": "get_settings" }
```

**Response (success):**

```json
{
  "effective": { /* merged settings */ },
  "sources": [
    { "source": "userSettings",    "settings": {...} },
    { "source": "projectSettings", "settings": {...} },
    { "source": "localSettings",   "settings": {...} },
    { "source": "flagSettings",    "settings": {...} },
    { "source": "policySettings",  "settings": {...} }
  ],
  "applied": {
    "model": "claude-sonnet-4-6",
    "effort": "high" | null
  },
  "errors": [                                  // optional, only when some file failed to parse
    { "file": "...", "path": "...", "message": "..." }
  ]
}
```

**Timing:** instant (all in-memory).

**QueryHandle:** `q.getSettings()`.

---

### `get_context_usage`

Context-window breakdown. With the default `detail: "full"` it calls the token-count API per category
(hundreds of ms); `"summary"` answers in milliseconds (see "`detail` and timing" below).

**Anchor:** `~12845190`. Schema `Ac1`. Response schema `G3Y`.

**Request:**

```json
{ "subtype": "get_context_usage", "detail": "summary" }
```

`detail` is optional (`"summary" | "full"`, default `"full"`).

**Response (success):** `G3Y` shape (exact fields at cli.js char `~11912470`):

```jsonc
{
  "categories": [...],              // per-category token counts
  "totalTokens": 123456,
  "maxTokens": 200000,
  "rawMaxTokens": 210000,
  "percentage": 61.7,
  "gridRows": [...],                // UI display rows
  "model": "claude-opus-4-7",
  "memoryFiles": [...],             // CLAUDE.md + other memory
  "mcpTools": [...],
  "deferredBuiltinTools": [...],
  "systemTools": [...],
  "systemPromptSections": [...],
  "agents": [...],
  "slashCommands": [...],
  "skills": [...],
  "autoCompactThreshold": 167000,   // an absolute token count (maxTokens − 33000), not a fraction; 15 §15.5
  "isAutoCompactEnabled": true,
  "messageBreakdown": [...],
  "apiUsage": {...}
}
```

**2.1.334 fields (probed live 2026-12-03, `claude-desktop` entrypoint, haiku; `autoWindowAnnouncement` read from the schema @3352015 only):**

- `maxTokens` and `rawMaxTokens` follow the auto-compact window (13 §13.6): 1,000,000 before the
  session's first request, 400,000 after it once enrolled.
- `autoCompactThreshold` is absent when auto-compact is off (`isAutoCompactEnabled: false`); with it on,
  967,000 before enrolment and 367,000 after.
- `autocompactSource`: `"model-default"` | `"experiment"` | `"auto"`; `"experiment"` after enrolment.
- `autoWindow` (400,000 once enrolled; absent when auto-compact is off) and `autoWindowAnnouncement`
  (the notice that goes with the window, 04 §4.27 `auto_compact_window`).
- `percentage` is relative to `maxTokens`, so it jumps when the window shrinks.

**`detail` and timing** (request field `detail: "summary" | "full"`, in 2.1.333 and 2.1.334; default
`"full"`). `"full"` counts each category with the token-count API: measured on 2.1.334 at about 1.1 s for
the first call and about 300 ms after that, and about 1.8 s when the API is unreachable (it falls back to
local estimates). `"summary"` answers from the last response's usage and local estimates, with no
token-count calls: about 5 to 70 ms, online or not. The window fields above (`maxTokens`,
`autoCompactThreshold`, `isAutoCompactEnabled`, `autoWindow`) are built the same way for both (compared
live); the counts (`totalTokens`, `percentage`, the categories) may differ, since `"summary"` estimates
them locally. ClaudeUI sends `"summary"`.

**QueryHandle:** `q.getContextUsage()`.

---

### `rewind_files`

Rewind files to their state at a given user message, or preview the diff.

**Anchor:** `~12845420`. Schema `Yc1`. Response schema `T3Y`.

**Request:**

```json
{
  "subtype": "rewind_files",
  "user_message_id": "<uuid>",
  "dry_run": false // optional; default false
}
```

**Response (success):**

```json
{
  "canRewind": true,
  "error": "...", // only when canRewind=false
  "filesChanged": ["src/foo.ts", "src/bar.ts"],
  "insertions": 42,
  "deletions": 12
}
```

Dry run always responds with the diff. Real run responds with error if `canRewind=false`.

**Side effects (real run):** Files on disk are reverted.

**Timing:** slow for large diffs.

**QueryHandle:** `q.rewindFiles(userMessageId, { dryRun })`.

---

### `cancel_async_message`

Take a queued user message back, by the `uuid` its `user` frame carried. Native; ClaudeUI's
take-back since 2026-09-25, replacing the `queue-control` patch's text-matched `dequeue_message`
(below), which the official binary rejects.

**Anchor (2.1.280, `.cache/pristine-cli.js`):** request schema `_o` @2322818 ("Drops a pending
async user message from the command queue by uuid. No-op if already dequeued for execution"),
response schema `Qv` right after it; headless handler @22780459, which calls
`Cu({targetUuid, sender:"host", messageQueue, …})` @22534471.

**Request:**

```json
{
  "subtype": "cancel_async_message",
  "message_uuid": "<the uuid the user frame carried>"
}
```

**Response (success):**

```json
{ "cancelled": true }
```

2.1.326 adds an optional `message_uuid` to the response: the uuid of the message dropped, when
`cancelled` is true and no turn can have read it ("Use this, not the request, to tell which message
went: a client can reuse a request id"). ClaudeUI correlates by its own request and ignores it.

`{ "cancelled": false }` is also a SUCCESS: cli.js does not hold that uuid. Three reasons, from
`Cu`:

- it already left the queue — folded into a turn or drained as a turn's prompt;
- it is being folded right now (`isFoldInFlight`): nothing is removed and its `started` follows;
- cli.js has not received it (yet). For the host sender `Cu` then calls
  `markCancelPending(uuid)`, which records the uuid in a bounded set; if a message with that uuid
  later reaches the **between-turns** dispatch, the dispatch drops it and emits `cancelled`
  instead of `started`. The mid-turn fold does not consult that set: in the probe a mid-turn
  message sent under a uuid cancelled beforehand ran normally.

**Side effects:** on `true`, the message is removed from the command queue and a
`command_lifecycle` `cancelled` frame (03 §3.21) is emitted for it — **before** the response:

```
official.cancel.jsonl (2.1.280, Haiku, 2026-09-24)
L99   → control_request cancel_async_message {message_uuid: 3f13…}   (300 ms after the frame)
L100  command_lifecycle {command_uuid: 3f13…, state: "cancelled"}
L101  control_response {cancelled: true}
L103  → control_request cancel_async_message {message_uuid: 3f13…}   (again)
L104  control_response {cancelled: false}                           (no second frame)
```

The model provably never saw the cancelled message: asked at the end to quote every user message
it had received, it listed the others and not that one. A cancel sent after the message was
consumed (L372) answers `{cancelled: false}`.

**Timing:** instant (≤1 ms in the probe).

**QueryHandle:** `q.cancelAsyncMessage(uuid)` → `{ cancelled: boolean }`; only an explicit `true`
reads as cancelled.

**ClaudeUI:** `ClaudeSession.tryRecallQueuedItem` sends it with the item's `itemId` — the uuid the
item's frame carried (06 §6.2). `true` → the item is recalled; `false`, or a failed request → it
stays queued, reported as not recalled, and its `started` settles it. An item already consumed
while an earlier item of the same recall was in flight is not asked about. The `cancelled` frame
that precedes the response recalls the item first; `SessionQueue.recallById` makes the second
transition a no-op.

---

### `seed_read_state`

Pre-populate cli.js's Read-tool cache so a subsequent Edit can pass validation without re-Reading.

**Anchor:** `~12845660`. Schema `wc1`.

**Request:**

```json
{
  "subtype": "seed_read_state",
  "path": "/abs/path/to/file",
  "mtime": 1712345678901 // ms since epoch
}
```

**Response (success):** empty `{}`.

**Side effects:** If `mtime(file) <= request.mtime`, loads file content (BOM strip + CRLF normalize) into `g` (readFileState cache). All errors swallowed.

**Timing:** fast.

**QueryHandle:** `q.seedReadState(path, mtime)`.

---

### `stop_task`

Kill a running task by ID.

**Anchor:** `~12854720`. Schema `Jc1`.

**Request:**

```json
{
  "subtype": "stop_task",
  "task_id": "<id>"
}
```

**Response (success):** empty `{}`.

**Side effects (2.1.293):** the handler (`Tt`, `cli.js@char34307421`) goes through the shared stop path
used by the model-side `TaskStop` tool (`fSe`, `@char16445532`), which calls the task type's `kill`
(`qC`, `@char12454656` for agents): abort the task's controller, mark the record killed, and notify its
owner ("was stopped by …"). On the wire: `task_updated` (status `killed`) then `task_notification`
(status `stopped`).

- `local_bash` task → the shell process is terminated.
- `local_agent` task → its abort controller fires.

**Timing:** fast.

**QueryHandle:** `q.stopTask(taskId)`.

---

### `generate_session_title`

Generate a session title from a description, optionally persist it.

**Anchor:** `~12854900`. **No Zod schema.** Async IIFE.

**Request:**

```json
{
  "subtype": "generate_session_title",
  "description": "what the session is about",
  "persist": true // when true, writes to session file + sets custom-title flag
}
```

**Response (success):**

```json
{ "title": "Fix the payment flow" } // may be null on soft failure
```

**Side effects:**

- Persists via `A86(sessionId, title)` when `persist:true`.
- Sets `w8 = true` (custom-title flag — suppresses auto-generation).

**Timing:** slow (LLM call, 1–3 s).

**QueryHandle:** `q.generateSessionTitle(description, { persist })`.

---

### `side_question`

Ask a side question that doesn't modify session history and can't use tools.

**Anchor:** `~12855319`. **No Zod schema.** Async IIFE.

**Request:**

```json
{
  "subtype": "side_question",
  "question": "..."
}
```

**Response (success):**

```json
{
  "response": "...",
  "synthetic": false // true if fabricated without a model call
}
```

**Timing:** slow (LLM call).

**QueryHandle:** `q.askSideQuestion(question)` (returns `response.response`, the answer text — `null` when cli.js produces no usable answer).

---

### `ultrareview_launch`

Launch the ultrareview slash command programmatically.

**Anchor:** `~12855922`. **No Zod schema.** Async IIFE.

**Request:**

```json
{
  "subtype": "ultrareview_launch",
  "args": "", // optional; defaults to ""
  "confirm": false // optional; defaults to false
}
```

**Response (success):** result shape varies by review flow.

**Timing:** long (launches a full review turn).

**QueryHandle:** `q.launchUltrareview(args, { confirm })`.

---

### `remote_control`

Enable/disable remote-control bridging (peer-to-peer mirror).

**Anchor:** `~12856154`. **No Zod schema.**

**Request (enable):**

```json
{
  "subtype": "remote_control",
  "enabled": true,
  "name": "my-session" // optional — session name, ignored if already active
}
```

**Response (success, enable):**

```json
{
  "session_url": "...",
  "connect_url": "...",
  "environment_id": "..."
}
```

**Request (disable):**

```json
{ "subtype": "remote_control", "enabled": false }
```

**Response:** empty `{}`.

**Side effects:**

- On enable: wires `setOnControlRequestSent` + `setOnControlRequestResolved` so `can_use_tool` prompts mirror to peers.
- On state change: emits `system/bridge_state` message.

**Timing:** slow on enable (bridge handshake, cloud endpoint registration).

**Gate:** `allow_remote_control` policy must permit it (`Xx1` gate at `~11371936`).

**QueryHandle:** `q.enableRemoteControl(enabled, { name })`.

---

### `dequeue_message` (RETIRED 2026-09-25)

Removed a queued command by TEXT match, answering `{removed: N}`. It existed only in the
`queue-control` patch, deleted at 2.1.280; the official binary answers it with
`Unsupported control request subtype: dequeue_message` (`official.cancel.jsonl` L93–L94), so
take-back silently failed there. Replaced by `cancel_async_message` (above), which names the
message by the `uuid` its frame carried. `QueryHandle.dequeueMessage` is gone. The app-level
`session:dequeue-message` IPC channel survives as a deprecated shim over `session:recall-queued`
for cached `/remote` bundles, so it now reaches cli.js as `cancel_async_message` too.

---

### `background_tasks`

Move running foreground tasks to the background. Native, with a Zod schema; the 2.1.280 schema
describes it as "the control-request equivalent of pressing Ctrl+B in the terminal". It
replaced the `background-task` patch, whose `background_task` (singular) subtype the official
binary rejects as `Unsupported control request subtype`. The patch was also broken: after it
backgrounded a task, cli.js never saw the task finish.

**Anchor (2.1.280, `.cache/pristine-cli.js`):** schema `xo` @2367750, success schema `bM`
@2368682; headless handler `St` @22374077, registered in the routed handler table as
`background_tasks:St`.

**Request:**

```json
{ "subtype": "background_tasks", "tool_use_id": "toolu_xxx" }
```

`tool_use_id` is optional. Without it, every foreground task is backgrounded (Ctrl+B) and the
answer is `{}`. ClaudeUI always sends one.

**Response (success):**

```json
{ "backgrounded": true }
```

`backgrounded` is `gBe(toolUseId, registry)` (@10908614). It looks for the task whose
`toolUseId` equals the request's and answers `false`, still as a **success**, when there is no
such task or it cannot be backgrounded (the eligibility predicate `v$e`: a Bash needs a live
shell command and must not already be in the background; an agent must be running, not in the
background, and not a fork worker). In practice `false` means one of three things:

- **not registered yet**: a foreground Bash registers only after it has run for 2 s (04 §4.5),
  and a request before then answers `false` (observed at +0 s and +1.5 s after the assistant's tool_use frame; the `task_started` came at +4.5 s);
- **already in the background**: a second request for the same id answers `false`;
- **finished.**

`tool_use_id` is matched against the task's CURRENT run. For a resumed agent that is the
`SendMessage` call's id, not the origin Agent call's (04 §4.5, ADR-073), and
`ClaudeSession.backgroundTask` maps a card's origin id to the current run's id before sending.

**Errors:** `background_tasks: tool_use_id must be a string`; `Background tasks are disabled in
this session.` (when `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS` or the `backgroundTasksDisabled`
setting is on).

**Side effects:** the task's record gets `isBackgrounded: true`, which cli.js reports as
`system/task_updated {patch:{is_backgrounded:true}}` before it answers (04 §4.6). The blocked
tool call returns about a second later with a "Command was manually backgrounded by user with
ID: …" tool_result (an agent's returns immediately), the turn continues, and the task ends with
a normal `task_notification`.

That tool_result is not the command's result. ClaudeUI's Bash card treats the call as a
background command from the flip on (`ToolCallBlock.tsx`): the `activeTasks` record says so
while the task runs, and once the terminal event has dropped the record, the tool_result's
wording plus that event do, so the card completes (or fails) on the notification. The text is
`Command was manually backgrounded by user with ID: <id>. Output is being written to: <path>.`,
ending in the sentence's period; for `run_in_background`, guidance for the model follows on the
same line. `src/shared/claude-background-bash.ts` reads the id and the path, which ends at
`<id>.output`, in all four phrasings cli.js builds (`mEn`, `.cache/pristine-cli.js` @8213182:
run_in_background, manual, a timeout, a message that arrived), so the card can tail the file.

**Timing:** instant.

**QueryHandle:** `q.backgroundTask(toolUseId)` → `{ backgrounded: boolean }`.
`ClaudeSession.backgroundTask` turns `false` into
`{ success: false, error: 'Task is not registered yet — try again in a moment' }` and posts a
session warning.

---

### `get_task_output` (native as of v2.1.289)

Read the tail of one background shell or Monitor task without starting a model
turn. The `task_id` comes from `task_started` or `background_tasks_changed`.

```json
{ "subtype": "get_task_output", "task_id": "…" }
```

Success returns:

```json
{ "output": "…", "total_bytes": 12345, "truncated": true }
```

`output` is UTF-8 plain text including any escape sequences, empty when nothing
has been written, and capped to the last 8 KiB. `truncated` says whether earlier
bytes were omitted. cli.js refuses ids that are not shell/Monitor tasks from this
session and lanes that redact persisted output; an ended task whose output file
has disappeared reads as empty. The 2.1.289 SDK wrapper is
`getTaskOutput(taskId)`. ClaudeUI does not call it: its background Bash cards
already follow the output path from the tool result, so this additive subtype is
not an integration break.

2.1.330 adds `liveReply`, `follow`, `after` and `before` (`@internal`, schema @3126745): with an
agent's `task_id`, on a Remote Control session whose `init` lists `agent_messages_v1`, the agent's
messages are sent as unstored replies under the request's id instead of the output tail.

---

### `get_usage` (native as of v2.1.177)

Expose cli.js's `/usage` data. Originally added by the `usage-relay` patch (a
patch-injected `else if` branch returning the raw `/api/oauth/usage` body).

**As of cli.js v2.1.177 this is a _native_ control** with its own Zod schema
(subtype `get_usage`, described "Requests the structured /usage data… the
response shape may change"). The native handler ran ahead of the patch's
injected branch, so the patch was dead code; it was deleted at 2.1.280. The
response is **no longer the flat API body**; it is a structured envelope.

**Request:**

```json
{ "subtype": "get_usage", "skip_behaviors": true }
```

`skip_behaviors` (optional boolean; anything else is rejected with
`get_usage: skip_behaviors must be a boolean`) skips the scan of local
transcripts that fills `behaviors`, which is then `null`. The 2.1.280 schema
describes it as "For callers that need only the plan rate limits, such as a
usage meter; the scan reads every transcript touched in the last seven days",
and the handler passes `includeBehaviors: !redacted && skip_behaviors !== true`
(`.cache/pristine-cli.js` @2296291 schema, @22348815 handler). Measured at
2.1.280: ~600 ms with the scan, ~1 ms without. `q.getUsage()` always sends
it: its only consumer, `parseUsageResponse` (`claude-usage-api.ts`), never
reads `behaviors`.

2.1.330 adds optional `detached: true` (`@internal`, schema @2982678, advertised as
`get_usage_detached_v1` in `system/init.capabilities`): with `skip_behaviors`, later
messages (a prompt, an interrupt) no longer wait for this answer, which can then arrive
after theirs. Its session totals are read when the answer is sent. ClaudeUI does not send
it. A usage poll could, so that it never delays a prompt; that is optional.

**Response (success):** structured envelope (NOT the raw API body):

```json
{
  "session": { "total_cost_usd": 0, "model_usage": {}, "...": "session totals" },
  "subscription_type": "pro | max | team | enterprise | null",
  "rate_limits_available": true,           // false for API-key / Bedrock / Vertex
  "rate_limits": {                          // null when rate_limits_available is false
    "five_hour":        { "utilization": 0, "resets_at": "ISO" },  // 0-100 percent
    "seven_day":        { "utilization": 0, "resets_at": "ISO" },
    "seven_day_opus":   { "...": "or null" },
    "seven_day_sonnet": { "...": "or null" },
    "seven_day_oauth_apps": null,
    "extra_usage":      { "is_enabled": true, "monthly_limit": 0, "used_credits": 0, "utilization": null }
  },
  "behaviors": { "day": {...}, "week": {...} }  // local-transcript scan; null for non-subscribers
}
```

Per-window `utilization` is 0–100 (percentage), same scale as the direct
`/api/oauth/usage` body. `UsageFetcher.parseResponse()` reads windows from
`rate_limits` for this shape and from the top level for the direct-HTTP shape.

Empty `{}` when the user isn't OAuth-authenticated.

#### The `limits[]` array (read from 2.1.268, 2026-09-21)

`limits` sits beside the named windows in the same object, and it is where a
weekly PER-MODEL bucket lives — an account that has one reports
`seven_day_opus` / `seven_day_sonnet` as null and describes the bucket here
instead. cli.js's own Zod schema for the block it caches
(`grep -a -o 'limits:Tn(Je({kind.\{0,460\}'` on the pinned binary) types the
whole utilization object as:

```js
// window = { utilization: number|null, resets_at: string|null } (passthrough)
{
  five_hour: window|null, seven_day: window|null, seven_day_oauth_apps: window|null,
  seven_day_opus: window|null, seven_day_sonnet: window|null, cinder_cove: window|null,
  extra_usage: { is_enabled: boolean, monthly_limit: number|null, used_credits: number|null,
                 utilization: number|null, currency?: string|null, disabled_reason?: string|null },
  limits: Array<{
    kind: string,                 // "weekly_scoped" is the only value observed
    group: string,                // "weekly" for a weekly_scoped entry
    percent: number,              // 0-100, NOT a fraction (see below)
    resets_at: string|null,
    scope?: {                     // passthrough, nullish
      model?:   { display_name: string }|null,
      surface?: { display_name: string }|null
    }|null
  }>|null
}
```

Every object is `passthrough()`, so unknown keys survive; the recognised
top-level window keys are enumerated in the binary as `["five_hour",
"seven_day", "seven_day_oauth_apps", "seven_day_opus", "seven_day_sonnet",
"cinder_cove", "extra_usage", "limits"]` (`cinder_cove` is a one-time credit,
shown as "Claude Code and Cowork credit").

Which entries cli.js consumes, and how:

- `aFn(e)` is the predicate: the entry's `kind` must be `"weekly_scoped"` and
  `scope.model.display_name` must be a string. An entry failing either half is
  ignored, and `scope.surface` is never read.
- `zoe(limits, modelNames)` filters by `aFn`, then keeps the entries whose
  `scope.model.display_name` case-insensitively matches one of the names the
  caller passes (`GB()`, the session's models), and maps each to a row whose
  title is `Current week (<display_name>)` and whose limit is
  `{ utilization: o.percent, resets_at: o.resets_at }`. So `percent` IS the
  0–100 utilization: cli.js assigns it straight into the field it renders as a
  percentage, and the builder that SYNTHESISES an entry from response headers
  writes `percent: e.utilization * 100` from the header's fraction.
- `group` is carried but nothing branches on it.

There is no model ID anywhere in an entry — the server's `display_name` is the
only handle — which is why `weeklyScopedKind()` slugs that name for the window
kind (`7d:fable`) rather than keying on a model id (ADR-071 §6).

**Timing:** slow (HTTPS, 5 s timeout).

**QueryHandle:** `q.getUsage()`.

---

### `dictate` (2.1.330+, `@internal`; sent by ClaudeUI since ADR-127)

cli.js's own cloud dictation, with the service and sign-in of `/voice`: the host records the audio and
cli.js returns text. Nothing is pushed: every transcript is the answer to a request, so the host polls by
sending audio. Answered only on a host-owned local stdin that does not persist frames, and refused in a
cloud-hosted session.

**Gate, by version.** The dispatch's `dictate` case opens with a check that sends the unsupported-subtype
error when it fails.

- **2.1.330:** the server flag `tengu_virtual_pancake` (`qP()` @5825847).
- **2.1.334** (the last JS build, and ClaudeUI's floor): `if(!BE()){…fw(ee,"dictate");continue}` with
  `BE(){return _s()&&S("tengu_binary_reef",!1)}`, i.e. the `claude-vscode` entrypoint **and** the
  `tengu_binary_reef` flag. External builds compile out flag overrides, so no environment variable opens it.
- **2.1.339, 2.1.341 and 2.1.346 (AOT):** the gate is inlined into the case: a call (the flag lookup), a compare with a constant
  cell, an `=== "off"` string test, then a call returning a boolean, all branching to one reject block.
- **2.1.353 (AOT):** the first call returns the boolean directly. Zero branches to the rejection; the
  handler follows the test immediately. Later branches in the handler are unrelated to this check.

Anthropic's binary answers ClaudeUI (entrypoint `claude-desktop`) with an error whose message is
`Unsupported control request subtype: dictate` and whose `error_code` is `unsupported_request`. ClaudeUI's
install-time patch replaces the gate's opening call with a branch past it (01 §1.12, ADR-127); the patched
copy's `version.json` lists `dictate`. A 2.1.334 or System install stays unpatched.

**Request** (one `op` per request):

```jsonc
{ "subtype": "dictate", "op": "start", "language": "en", "max_seconds": 600 }
// language?: the dictation language. max_seconds?: at most 600; default 120.
{ "subtype": "dictate", "op": "audio", "pcm": "<base64>" }
// pcm: 16 kHz mono signed 16-bit little-endian, at most 64,000 bytes decoded (two seconds).
{ "subtype": "dictate", "op": "stop" }
{ "subtype": "dictate", "op": "cancel" }
```

**Response (success), to every op:**

```jsonc
{
  "status": "ok" | "unavailable",
  "reason": "not_signed_in", // with "unavailable"
  "text": "…",               // the finalized transcript so far; the reply to `stop` holds all the words
  "interim": "…",            // the words still forming
  "done": true               // the capture ended: stop, cancel, or the max_seconds limit
}
```

`unavailable` reasons: `provider`, `nonessential_traffic`, `not_available_here`, `policy` (`allow_voice_mode`
off, or `voice.enabled: false`), `launcher_started`, `not_signed_in`, `started_by_session`, `not_started`,
`connection_failed`.

**Offline answers** (probed on the patched 2.1.346, no sign-in, the API base URL a closed local port):

- `audio` or `stop` before `start`: `status: "unavailable"`, `reason: "not_started"`;
- `start`: `status: "unavailable"`, `reason: "not_signed_in"`;
- `cancel`: `{status: "ok", text: "", interim: "", done: true}`.

**Lifecycle and timing.** `start` opens the voice_stream connection, with up to 6 s to prepare and 4 s to
open. One capture at a time per process. A capture ends at `max_seconds` of audio, and one with no request
for 15 s is cancelled. `cancel` answers without the network.

**ClaudeUI.** `QueryHandle.dictate(request, timeoutMs)`; a refused request rejects with a
`ControlRequestError` whose `code` is the reply's `error_code` (`src/core/sdk/control.ts`).
`DictateVoiceClient` (`src/core/services/dictate-voice-client.ts`) drives a capture: `start` with
`max_seconds: 600` (15 s timeout); one `audio` request in flight, frames that arrive meanwhile sent together
in requests of at most 64,000 bytes (10 s timeout each; a timeout ends the capture with the text so far);
`stop` with the socket client's finalize budget (8 s plus a quarter of the audio's length); `cancel`,
best effort, when the capture's owner goes or the session ends. `unsupported_request`, or `unavailable` for
`provider`, `nonessential_traffic`, `not_available_here` or `not_signed_in` (an API-key login), moves the capture to the on-device worker
(ADR-101) through the relay (`src/core/services/voice-relay.ts`) with the audio buffered so far.
`ClaudeSession` offers this transport only when the binary it spawned lists `dictate` (01 §1.12). The wire
log keeps neither the audio nor the words (01 §1.8).

**QueryHandle:** `q.dictate(request, timeoutMs)`.

---

### `voice_server_start` / `voice_server_stop` (retired with ADR-127)

ClaudeUI's own subtypes, added by its `voice-server` JS patch through 2.1.334; Anthropic's binary never had
them. `voice_server_start` answered `{port}` of a TCP server on `127.0.0.1` speaking newline-delimited JSON
(`voice_start`, `audio`, `voice_stop` in; `ready`, `transcript`, `error`, `closed` out), and
`voice_server_stop` answered `{stopped: true}`. The patch went with the rebundling pipeline; `dictate`
replaces it. ClaudeUI's on-device voice worker (ADR-101) still speaks that TCP protocol.

---

## 7.4 MCP subtypes

### `mcp_status`

List all MCP servers with status. Native and unpatched since the `mcp-status` patch was deleted
at 2.1.280: the headless handler (`Ie` in the routed handler table, `.cache/pristine-cli.js`
@22347465) answers `{mcpServers: JMt(mcpConnections())}`, a snapshot of the current
connections. A server still connecting reads `pending`; nothing waits.

The patch existed because the MCP servers of plugins enabled in settings never showed up (on
the official 2.1.280 binary they were still absent after 12 s, warm or cold). `--mcp-config`
servers are fine. The fix is now the `reload_plugins` that `query()` sends after initialize
(below).

**Request:**

```json
{ "subtype": "mcp_status" }
```

**Response (success):**

```json
{
  "mcpServers": [
    {
      "name": "filesystem",
      "status": "connected"|"pending"|"failed"|"disabled"|"needs-auth",
      "tools": [...],
      "commands": [...],
      "resources": [...],
      "error": "..."                 // when status=failed
    }
  ]
}
```

**Timing:** instant.

**QueryHandle:** `q.mcpServerStatus()`.

---

### `mcp_toggle`

Enable/disable an MCP server. **Does** propagate to the model's tool list: since 2.1.114 the turn loop calls `options.refreshTools()` before each API call (`if(so.options.refreshTools){let j=so.options.refreshTools();…` at 2.1.280), which retired the `mcp-tool-refresh` patch.

**Anchor:** `~12848500`. Schema `Lc1`.

**Request:**

```json
{
  "subtype": "mcp_toggle",
  "serverName": "filesystem",
  "enabled": true
}
```

**Response (success):** empty `{}`.

**Errors:** `"Server not found: <name>"`, connection failure string on enable.

**Side effects:**

- Persists via `MIH(name, enabled)`.
- Disable: marks `{type:"disabled", config}`, removes tools/commands/resources from app state.
- Enable: `DF(name, config)` connect + merge.

**Timing:** slow (enable = MCP handshake).

**QueryHandle:** `q.toggleMcpServer(name, enabled)`.

---

### `mcp_reconnect`

**Anchor:** `~12846950`. Schema `Xc1`.

**Request:**

```json
{
  "subtype": "mcp_reconnect",
  "serverName": "filesystem"
}
```

**Response (success):** empty `{}`.

**Errors:** `"Server not found: <name>"`, connection error.

**Timing:** slow.

**QueryHandle:** `q.reconnectMcpServer(name)`.

---

### `mcp_set_servers`

Replace the entire dynamic MCP server set.

**Anchor:** `~12845880`. Schema `Pc1`. Response schema `V3Y`.

**Request:**

```json
{
  "subtype": "mcp_set_servers",
  "servers": {
    "foo": { "type": "stdio", "command": "npx", "args": [...] },
    "bar": { "type": "http", "url": "..." }
  },
  "sdkMcpServers": ["claude-ui"]    // NAMES only — our harness appends this
}
```

**2.1.333:** optional `connect_in_background: true` (`@internal`, schema @3380640, handler @36375358).
The answer does not wait for the servers to connect: it names them under `pending`, and `mcp_status` tells
how each one ends. The next turn waits for them until 5 s after the last such answer, once per process.
The answer still waits for every server of the request when a blocking hook or the permission prompt tool
runs on a server the request names, or when the request names more stdio servers than are started at once,
or a server whose tool names could be those of another server the session has. ClaudeUI does not set it
(its `setMcpServers` waits for the connections).

**Response (success):**

```json
{
  "added": ["foo"],
  "removed": ["old-server"],
  "errors": { "bar": "connection refused" }
}
```

**Timing:** slow (spawn/kill subprocesses).

**QueryHandle:** `q.setMcpServers(map)`.

---

### `channel_enable`

Subscribe to a plugin-sourced MCP channel. cli.js forwards `notifications/claude/channel` into the command queue as injected prompts.

**Anchor:** call at `~12850046`, handler `Ns1` at `12868063`.

**Request:**

```json
{
  "subtype": "channel_enable",
  "serverName": "<plugin-sourced server>"
}
```

**Response (success):** empty `{}`.

**Errors:**

- `"server <name> is not connected"`
- `"server <name> is not plugin-sourced; channel_enable requires a marketplace plugin"`
- Reason from `i48(...)` when server lacks notification capabilities.

**Timing:** fast.

**QueryHandle:** `q.enableChannel(serverName)`.

---

### `mcp_authenticate`

Start an MCP OAuth flow. Long-lived — resolves once the URL is known, but the full flow spans multiple control requests.

**Anchor:** `~12849940`. **No Zod schema.**

**Request:**

```json
{
  "subtype": "mcp_authenticate",
  "serverName": "<sse or http server>"
}
```

**Response (success):**

```json
{ "authUrl": "https://...", "requiresUserAction": true }
```

OR (auto-completed via existing session):

```json
{ "requiresUserAction": false }
```

**Errors:** `"Server not found"`, `Server type "<type>" does not support OAuth authentication`.

**Timing:** response is fast, but flow lives on until `mcp_oauth_callback_url`.

**QueryHandle:** `q.mcpAuthenticate(serverName)` (timeout disabled).

**Gate:** only `sse` and `http` server types.

---

### `mcp_oauth_callback_url`

Submit OAuth callback URL back to cli.js. Completes a pending `mcp_authenticate`.

**Anchor:** `~12851477`.

**Request:**

```json
{
  "subtype": "mcp_oauth_callback_url",
  "serverName": "...",
  "callbackUrl": "https://.../cb?code=xyz"
}
```

**Response (success):** empty `{}`.

**Errors:** `"Invalid callback URL: missing authorization code..."`, `"No active OAuth flow for server: <name>"`.

**Timing:** slow (completes token exchange + reconnect).

**QueryHandle:** `q.mcpSubmitOAuthCallbackUrl(serverName, callbackUrl)`.

---

### `mcp_clear_auth`

Clear stored OAuth credentials for an MCP server; reconnects unauthenticated.

**Anchor:** `~12853376`. **No Zod schema.**

**Request:**

```json
{
  "subtype": "mcp_clear_auth",
  "serverName": "..."
}
```

**Response (success):** empty `{}`.

**Errors:** `"Server not found"`, `Cannot clear auth for server type "<type>"`.

**Timing:** slow (reconnect).

**QueryHandle:** `q.mcpClearAuth(serverName)`.

---

### `reload_plugins`

Reload plugins + commands + agents + MCP from disk.

**Anchor:** `~12846070`. Schema `Wc1`. Response schema `k3Y`.

**Request:**

```json
{ "subtype": "reload_plugins" }
```

**Response (success):**

```json
{
  "commands": [...],                 // shape matches initialize.commands
  "agents":   [...],                 // matches initialize.agents
  "plugins":  [...],                 // NOT in initialize response — only here
  "mcpServers": [...],
  "error_count": 0
}
```

**Timing:** fast on the wire. Observed 30 ms from request to response on the official 2.1.280
binary (`probes/mcp-status/official.plugin-B-reload_plugins.jsonl` lines 6→9). The plugin MCP
servers connect afterwards: `pending` in `mcpServers`, then `connected` about 2 s later.

**QueryHandle:** `q.reloadPlugins()`.

**Note:** This is the ONLY source of `plugins` (and the authoritative refresh source for `skills` which aren't in initialize response either).

**`hold_on_cache_impact: true`** (optional): when the reload would add or remove MCP servers or
change LSP tools, and so invalidate the prompt cache, cli.js answers `held: true` plus
`cache_impact: {mcp_servers_added, mcp_servers_removed, lsp_tool_change}` and applies nothing.
ClaudeUI does not send it.

**`refuse_if_busy: true`** (optional, 2.1.326, schema @3256422): when the session is busy, the
request reloads nothing and answers an error with `error_code: "reload_plugins_busy"`. Busy means a
turn is running or ending, a message is queued for one, a taken-over permission prompt is unanswered,
background work holds the session at running, or an in-process teammate is at work. A pending
background shell command alone does not count. It is advertised as `reload_plugins_refuse_if_busy_v1`
in `system/init.capabilities`, and only `claude -p` reads it. The default (`false`) still serves a
reload mid-turn. ClaudeUI's one post-initialize reload omits it, so nothing changes.

#### ClaudeUI sends it once after initialize

`query()` sends `{subtype:"reload_plugins"}` once the initialize response arrives, unless
`strictMcpConfig` is set or the caller passes `reloadPlugins: false`. It is fire-and-forget: the
first prompt was already written at spawn, and a failure is only logged (`console.warn` plus the
`stderr` callback). Without it, the MCP servers of settings-enabled plugins never connect in a
headless session (§7.4 `mcp_status`).

`reloadPlugins: false` is for a process that never runs a turn that could use a plugin's tools.
Three callers pass it, each in `src/core/ipc/session.ipc.ts` and again in its remote twin
`remote-handlers.ts`: the model-list probe (`fetchModels` / `claudeSupportedModels`), killed
right after the initialize response; title generation (a `generate_session_title` control
request, then abort); and the tool-less commit-message one-shot. `ServiceSession` passes it too:
it serves `get_usage` and the OAuth control requests and never runs a turn. Chat sessions
(`ClaudeSession`), automation runs and cross-engine dispatch targets keep the default. Before
the option existed, the boot-time `fetchModels` probe sent the reload as well, and it failed with
"cli.js exited" when the probe was torn down.

The headless handler (`.cache/pristine-cli.js` @22790141,
`else if(y.request.subtype==="reload_plugins")`) runs these steps. None of them reaches the
network for a local ClaudeUI spawn, except to fetch an enabled plugin missing from the cache:

1. **Marketplace install pass** (`_y` @22669351): returns `{ran:false, reason:"not_admitted"}`
   unless `pluginForwardingAdmission.admitted`, before it reads its feature flag or installs
   anything. Admission (`Bon` @22114644, computed @22683672) requires `--sdk-url` and
   `CLAUDE_CODE_REMOTE_SESSION_ID` without `CLAUDE_CODE_ENVIRONMENT_KIND`, i.e. a managed cloud
   worker. ClaudeUI sets none of them.
2. **Plugin sync** (`t7n`): runs only when `z_n(e)` (@7533509), i.e.
   `(CLAUDE_CODE_SYNC_PLUGINS || CLAUDE_CODE_SYNC_SESSION_REFS…) && !pluginsSyncVetoed`.
   ClaudeUI sets neither variable.
3. **Reload definitions** (`ZI`, refreshActivePlugins @18666782) → `lb` → the non-cache-only
   loader `JFe({cacheOnly:false})`. It walks only the plugins enabled in settings and the
   marketplaces they name. Per plugin (`i2t` @10756873): a plugin whose versioned cache dir
   exists loads from disk, and so does a marketplace-relative plugin (copied from the local
   marketplace clone). Only a plugin with no cache dir is downloaded. With no plugin enabled
   there is nothing to walk.
4. **MCP diff** (`ri(Zd(),"reload_plugins")`) connects the plugins' MCP servers: a stdio
   server spawns a process, an http/sse server is contacted. That connection is the point of
   the call. **Plugin list** (`Gi`) is cache-only unless `CLAUDE_CODE_SYNC_PLUGIN_INSTALL`.

So the call is unconditional. With every enabled plugin installed, or none enabled, it fetches
nothing, and a gate on `enabledPlugins` would not prevent the one fetch it can make.

Caveat for other `query()` callers: the reload re-reads agent definitions from disk and plugins
and installs them (`Hd(ue.agentDefinitions.allAgents)`). Whether agents passed in initialize
survive that was not checked. ClaudeUI passes none.

---

## 7.5 Claude OAuth subtypes

All three are long-lived (user-driven). Always pass `timeoutMs: 0` to disable the 30 s default.

**Single-account only.** Multi-account sign-in (ADR-015) no longer drives these: the app runs
the same claude.ai OAuth flow itself (`src/core/auth/claude-oauth.ts`, chosen per flow by
`src/main/services/claude-login-backend.ts`) and writes the active account dir's
`.credentials.json`. See [architecture/engines.md](../architecture/engines.md) → "In-app
Claude sign-in".

### `claude_authenticate`

**Anchor:** `~12851790`. **No Zod schema.**

**Request:**

```json
{
  "subtype": "claude_authenticate",
  "loginWithClaudeAi": true // optional, default true
}
```

**Response (success):**

```json
{
  "manualUrl": "https://...",
  "automaticUrl": "https://..."
}
```

**Errors:** OAuth flow exceptions wrapped via `uH()`.

**Side effects:** Creates `Nt` OAuth service, stores flow in `d8` global. Concurrent calls replace the previous flow (cleanup).

**Timing:** fast to produce URLs.

**QueryHandle:** `q.claudeAuthenticate(loginWithClaudeAi)`.

---

### `claude_oauth_callback`

**Anchor:** `~12852869`.

**Request:**

```json
{
  "subtype": "claude_oauth_callback",
  "authorizationCode": "<code>",
  "state": "<state>"
}
```

**Response (success):**

```json
{
  "account": {
    "email": "...",
    "organization": "...",
    "subscriptionType": "...",
    "tokenSource": "...",
    "apiKeySource": "...",
    "apiProvider": "firstParty"|"bedrock"|"vertex"|"foundry"|"anthropicAws"|"mantle"
  }
}
```

**Errors:** `"No active claude_authenticate flow"`, OAuth flow exception.

**Timing:** slow (token exchange).

**QueryHandle:** `q.claudeOAuthCallback(code, state)`.

---

### `claude_oauth_wait_for_completion`

Wait for browser-based OAuth flow to auto-complete via local loopback. No code required.

**Anchor:** `~12852984`.

**Request:**

```json
{ "subtype": "claude_oauth_wait_for_completion" }
```

**Response:** same as `claude_oauth_callback`.

**Timing:** long (awaits user in browser).

**QueryHandle:** `q.claudeOAuthWaitForCompletion()`.

---

## 7.6 Other

### `rename_session` (REPL bridge only)

**Anchor:** REPL dispatcher `Pl_` at `~11352269`. Schema `Kc1`.

Only works on the REPL bridge. Sending to the main dispatcher → `"Unsupported control request subtype"`.

**Request:**

```json
{
  "subtype": "rename_session",
  "title": "New session title"
}
```

Our harness does NOT expose this — it's not usable on the main stdio channel without an upstream fix.

---

### `file_suggestions` (REPL bridge only)

**Anchor:** REPL dispatcher. Schema `fc1`.

Same caveat as `rename_session` — not usable on stdio.

---

## 7.7 Unknown subtypes — behavior

Any subtype not matched by the else-if chain → error response:

```json
{
  "subtype": "error",
  "request_id": "<echoed>",
  "error": "Unsupported control request subtype: <subtype>"
}
```

The message loop continues. Unknown subtypes never terminate the session.

2.1.326: the error answer's `error_code` (an `@internal` closed set, read from the handler's state)
documents `unsupported_request` for any subtype this end does not serve: an unknown subtype, or one
not served in this kind of session or with a switch off. It comes only with the words "Unsupported
control request subtype", "does not handle control_request subtype" or "is not supported in this
context", which `error` keeps for older clients. ClaudeUI's source matches none of these words and does not read `error_code` here.

---

## 7.8 Stall detection

cli.js arms a 5-minute (`Fc1 = 300000` ms) timer per non-result message. If fired while in `"running"` state, emits telemetry `tengu_sdk_stall` with:

- last message type
- `pending_control_requests` count

**No automatic recovery.** The host is expected to observe and intervene.

---

## 7.9 QueryHandle → subtype quick reference

| Method                                      | Subtype                               |
| ------------------------------------------- | ------------------------------------- |
| `interrupt()`                               | `interrupt`                           |
| `endSession()`                              | `end_session`                         |
| `setPermissionMode(mode)`                   | `set_permission_mode`                 |
| `setModel(model?)`                          | `set_model`                           |
| `setMaxThinkingTokens(n\|null)`             | `set_max_thinking_tokens`             |
| `applyFlagSettings(obj)`                    | `apply_flag_settings`                 |
| `getSettings()`                             | `get_settings`                        |
| `getContextUsage({detail})`                 | `get_context_usage`                   |
| `rewindFiles(uuid, {dryRun})`               | `rewind_files`                        |
| `cancelAsyncMessage(uuid)`                  | `cancel_async_message`                |
| `seedReadState(path, mtime)`                | `seed_read_state`                     |
| `enableRemoteControl(enabled, {name})`      | `remote_control`                      |
| `generateSessionTitle(desc, {persist})`     | `generate_session_title`              |
| `askSideQuestion(q)`                        | `side_question`                       |
| `launchUltrareview(args, {confirm})`        | `ultrareview_launch`                  |
| `stopTask(id)`                              | `stop_task`                           |
| `backgroundTask(toolUseId)`                 | `background_tasks`                    |
| `dictate(request, timeoutMs)`               | `dictate`                             |
| `getUsage()`                                | `get_usage`                           |
| `mcpServerStatus()`                         | `mcp_status`                          |
| `toggleMcpServer(n, enabled)`               | `mcp_toggle`                          |
| `reconnectMcpServer(n)`                     | `mcp_reconnect`                       |
| `setMcpServers(map)`                        | `mcp_set_servers`                     |
| `enableChannel(n)`                          | `channel_enable`                      |
| `mcpAuthenticate(n)`                        | `mcp_authenticate`                    |
| `mcpClearAuth(n)`                           | `mcp_clear_auth`                      |
| `mcpSubmitOAuthCallbackUrl(n, url)`         | `mcp_oauth_callback_url`              |
| `claudeAuthenticate(flag)`                  | `claude_authenticate`                 |
| `claudeOAuthCallback(code, state)`          | `claude_oauth_callback`               |
| `claudeOAuthWaitForCompletion()`            | `claude_oauth_wait_for_completion`    |
| `reloadPlugins()`                           | `reload_plugins`                      |
| `initializationResult()`                    | (reads cached initialize response)    |
| `supportedModels() / Commands() / Agents()` | (reads cached initialize response)    |
| (no method)                                 | `rename_session` — REPL bridge only   |
| (no method)                                 | `file_suggestions` — REPL bridge only |

## 2.1.308 bounded schema audit

The bundle adds internal outbound queries `list_cloud_sessions` (optional `user_initiated`), `get_cloud_session` (`session_id`), and `get_cloud_session_transcript` (`session_id`, optional `cursor`). They read cloud sessions using the CLI's sign-in and have host/entrypoint restrictions. ClaudeUI does not issue them; their runtime availability was not tested. This is a schema audit, not a new host capability.

**2.1.317 re-check:** the three queries are byte-identical (same subtype strings, same field sets and `.describe()` text), still `@internal`, and are still the only ones of their family — no cloud query was added or removed at 2.1.317. Their runtime availability remains untested.

**2.1.330:** `list_cloud_sessions` gains `only_runs`, `only_archived` and `cursor`, `get_cloud_session_transcript` gains `agent_id`, and the family gains `update_cloud_session` and `log_host_events` (§7.3, 2.1.330 additions). All remain `@internal` and unused by ClaudeUI.
