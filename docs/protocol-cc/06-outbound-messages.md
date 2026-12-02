# 06 — Outbound messages (us → cli.js)

Every stream-json line we can write to cli.js's stdin. Verified against cli.js 2.1.114 by reading `processLine` at char `11928193`.

Every line is `{JSON}\n`. `JSON.parse` runs inside a `try` — malformed lines are logged to cli.js's stderr (`"Error parsing streaming input line: ..."`) and silently skipped; they do NOT kill the process.

Unknown top-level `type` values are also tolerated — logged as `"Ignoring unknown message type: X"` and dropped. You cannot use an unknown type as a protocol-version sniff.

---

## 6.1 Catalog

cli.js branches on seven top-level `type` values. Anything else is ignored.

| `type`                         | Schema (cli.js)           | Purpose                                                | Response                                             |
| ------------------------------ | ------------------------- | ------------------------------------------------------ | ---------------------------------------------------- |
| `user`                         | `BGK` at `4974365`        | User prompt or tool_result reply                       | Turn generates `assistant` messages + final `result` |
| `control_request`              | `PW$`                     | Host-initiated RPC to cli.js                           | `control_response` correlated by `request_id`        |
| `control_response`             | `T87` at `11921367`       | Host's reply to an inbound control_request from cli.js | None (one-way)                                       |
| `control_cancel_request`       | (direct parse)            | Cancel a pending inbound control_request               | None                                                 |
| `keep_alive`                   | `v87` at `11921898`       | No-op heartbeat                                        | None                                                 |
| `update_environment_variables` | `yc1`                     | Mutate cli.js's `process.env` (allowlisted keys)       | `control_response` when it carries a `request_id`    |
| `assistant`                    | `E.unknown()` (see `mj4`) | Inject assistant message into transcript               | None (buffered)                                      |
| `system`                       | `E.unknown()` (see `pj4`) | Inject system message into transcript                  | None (buffered)                                      |

---

## 6.2 `user` — user prompt or tool_result reply

The only type that triggers an actual agent turn. All others are control/bookkeeping.

### Shape

```jsonc
{
  "type": "user",
  "message": {                             // required — cli.js checks message.role === "user"
    "role": "user",
    "content": "string" | [<ContentBlock>, ...]
  },
  "parent_tool_use_id": null | "string",   // REQUIRED (nullable). Downstream parsers throw
                                           // if omitted even though processLine's top-level
                                           // check does not enforce it.
  "isSynthetic": false,                    // optional
  "tool_use_result": unknown,              // optional — out-of-band payload
  "priority": "now" | "next" | "later",    // optional — queue priority
  "origin": { ... },                       // optional — Uj4 shape: "human" | team-lead | channel
  "shouldQuery": true,                     // optional — false = transcript-only, no API call
  "timestamp": "2026-01-01T00:00:00.000Z", // optional — defaults to receive time
  "uuid": "uuid-string",                   // optional
  "session_id": "string"                   // optional
}
```

### Field notes

- **`message`** is typed as `E.unknown()` — cli.js does NOT schema-validate the Anthropic-shaped payload. Only `role === 'user'` is enforced at the top level.
- **`message.content`** — accepted as:
  - `string` — treated as prompt text verbatim.
  - `array` of content blocks — cli.js's text extractor `fx()` at char `9291447` concatenates `.text` from `type:'text'` blocks with `\n`. Non-text blocks (images, tool_result, document) pass through untouched into the transcript.
- **`parent_tool_use_id`** — null for a normal user turn. Populated when the message is a tool_result in a subagent context. Despite being checked later (not by `processLine`), leaving it out triggers downstream Zod errors.
- **`shouldQuery: false`** appends the message to the transcript without triggering a model API call. Used for transcript replay / warmup.
- **`priority`** — `"now"` jumps the queue, `"next"` is the default, `"later"` waits until idle. cli.js keeps one in-memory queue and takes the lowest-ranked item first (`now` < `next` < `later`), first-in first-out within a rank. An item still queued at the next tool boundary of a running turn is folded into that turn as a meta user message that begins `The user sent a new message while you were working:` and ends with a sentence saying it arrived mid-turn and must be addressed as the turn continues (the wrapper text is cli.js's and changes between versions); otherwise it is drained as the prompt of a fresh turn right after the turn's `result`. The fate of each item is reported by `command_lifecycle` (03 §3.21).
- **`uuid`** — the host's name for this message. cli.js reports the message's fate under it (`command_lifecycle`, 03 §3.21), takes it back by it (`cancel_async_message`, 07), persists it as the transcript line's `uuid` (or a mid-turn fold's `source_uuid`), and skips a frame whose uuid it has already received or persisted as a duplicate (03 §3.4 Trigger 4). Without one, none of that happens. The schema types it as a plain string. ClaudeUI sends one on every frame: a queued item's `itemId`, otherwise a fresh v4 uuid.

### Tool_result content block (inside `content` array)

```jsonc
{
  "type": "tool_result",
  "tool_use_id": "toolu_xxx",              // must match an unresolved tool_use in prior assistant
  "content": "string" | [{type:"text"|"image"|..., ...}],
  "is_error": false
}
```

cli.js passes these through to the Anthropic API verbatim. The API enforces tool_use_id matching — mismatches surface as a 400 error (`"unresolved tool_use_ids"`), visible near char `692021` in cli.js's error handling.

### When we send this

Once per user prompt, as `{type:'user', session_id, message:{role:'user', content}, parent_tool_use_id:null, uuid}` built by `ClaudeSession.run` and written by `src/core/sdk/query.ts`'s prompt-forwarding loop. Tool_result replies typically arrive by a DIFFERENT path — see Section 6.4 — but the wire shape when they come through stdin is the same as above.

---

## 6.3 `control_request` — outbound RPC to cli.js

### Shape

```json
{
  "type": "control_request",
  "request_id": "<13-char random>",
  "request": {
    "subtype": "<subtype>",
    ...subtype-specific fields
  }
}
```

### Field notes

- **`request_id`** — locally unique. Our harness uses `randomUUID().slice(0, 13)` — uniqueness is only required within one cli.js process lifetime. cli.js echoes it in its response envelope.
- **`request`** — must contain a valid `subtype`. See `07-control-outbound.md` for every subtype + its field schema.

### Response

cli.js replies with a `control_response` (see Section 6.4), correlated by `request_id`. Default timeout on our side is 30 s; individual subtypes override (`initialize: 60s`, long-lived OAuth: `0/disabled`).

---

## 6.4 `control_response` — our reply to an inbound control_request

Sent when cli.js initiated a request. See `08-control-inbound.md` for the inbound subtypes.

### Shape (success)

```json
{
  "type": "control_response",
  "response": {
    "subtype": "success",
    "request_id": "<echoed>",
    "response": { ...subtype-specific }
  }
}
```

### Shape (error)

```json
{
  "type": "control_response",
  "response": {
    "subtype": "error",
    "request_id": "<echoed>",
    "error": "<error message>"
  }
}
```

**`pending_permission_requests`** — this field is sent from cli.js TO us on error responses for some control_request subtypes (notably `set_permission_mode`). We never emit it.

---

## 6.5 `control_cancel_request` — cancel a pending inbound control_request

Sent from us to cli.js when we want to cancel a request **cli.js sent us**. The symmetric of what cli.js sends to cancel one of ours.

### Shape

```json
{
  "type": "control_cancel_request",
  "request_id": "<id of the inbound request to cancel>"
}
```

### When we send this

Currently — NEVER. Our harness does not cancel inbound requests; we always respond (including with `{behavior: 'cancelled'}` for unhandled dialogs). Future reason we might: a UI component unmounts mid-dialog and we want to silently drop the pending response instead of answering.

---

## 6.6 `keep_alive` — heartbeat

### Shape

```json
{ "type": "keep_alive" }
```

### Behavior

cli.js's `processLine` returns immediately. Not yielded to any loop. No response.

**Gotcha:** keep_alive does NOT flush anything — it's a pure no-op. Don't use it to synchronize state.

We currently don't send keep_alive. It's documented here for completeness.

---

## 6.7 `update_environment_variables` — mutate cli.js's process.env

**Sent by our harness** to hand a live process a rotated OAuth token (multi-account). Anchors are `.cache/pristine-cli.js` (2.1.280) offsets: the branch in `processLine` @22072957, the allowlist `le` @22061980.

**2.1.326 re-check** (pristine darwin-arm64 concat, read from the bundle, not probed): the branch `if(n.type==="update_environment_variables")` is @43761665, and the allowlist `se=new Set(["CLAUDE_CODE_SESSION_ACCESS_TOKEN","CLAUDE_CODE_OAUTH_TOKEN","CLAUDE_CODE_SESSIONS_OAUTH_TOKEN"])` is @43741573. It already held three keys at 2.1.321. The behaviour below holds, with two changes: the success answer now carries the applied keys (step 5), and one more key can be applied, `takesHostCredential` (step 3).

**2.1.330 re-check** (pristine darwin-arm64 concat, read from the bundle, not probed): the branch is @34668945, the allowlist `re=new Set(["CLAUDE_CODE_SESSION_ACCESS_TOKEN","CLAUDE_CODE_OAUTH_TOKEN","CLAUDE_CODE_SESSIONS_OAUTH_TOKEN"])` @34647972 (same three keys) and the `response:{applied:…}` answer @34671312. The branch body is structurally identical to 2.1.326's (only minified names differ), so the behaviour below is unchanged.

**2.1.333 re-check** (pristine darwin-arm64 concat, read from the bundle, not probed): the branch is @43274891 (a second `.type==="update_environment_variables"` test @44955744 is the print loop in `chunk-707wpy3m.js`, which skips the frame with `continue`), the allowlist @43250834 (same three keys) and the `response:{applied:…}` answer @43277256. A token diff of the handler with minified names masked shows no change, so the behaviour below is unchanged.

### Shape

```json
{
  "type": "update_environment_variables",
  "variables": { "CLAUDE_CODE_OAUTH_TOKEN": "<token>" },
  "request_id": "<id>"
}
```

This is the frame Claude Desktop 2.9939.2 writes when it rotates a session's token. `request_id` is optional on the wire; we always send one.

### Behavior

1. `acceptsInboundEnvUpdates()` must hold. It is `!0` for the stdio transport (@22080337); the remote-worker transport refuses when hosted. A refused frame is logged and dropped with NO response.
2. `variables` must be an object of string values, else cli.js answers `control_response` `error` ("variables must be an object of string values") when a `request_id` was given.
3. Only allowlisted keys are applied: `le = new Set(["CLAUDE_CODE_SESSION_ACCESS_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"])`. Any other key is logged ("refused update_environment_variables for non-allowlisted keys") and skipped; the frame still succeeds. (2.1.326: the set also holds `CLAUDE_CODE_SESSIONS_OAUTH_TOKEN`, which is handled apart. It also takes the variable that `CLAUDE_CODE_HOST_AUTH_ENV_VAR` names, but only under `CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST` on the `claude-desktop-3p` entrypoint. ClaudeUI meets neither condition.)
4. Applied keys are set on cli.js's `process.env`. A new `CLAUDE_CODE_OAUTH_TOKEN` also runs `Gk()` (@3096708), the same credential-cache reset the 401 handler runs after adopting a host token (08 §8.7).
5. With a `request_id`, cli.js answers `{"type":"control_response","response":{"subtype":"success","request_id":"<id>"}}`, with no `response` payload, through 2.1.321. **2.1.326** adds `"response":{"applied":[<keys applied>]}` (@43764032). A key that was refused, or a `CLAUDE_CODE_OAUTH_TOKEN` offered to a launcher-login judge ("offered … to the session's judge, not applied yet"), is not in the list. ClaudeUI's `ControlChannel.updateEnvironmentVariables` resolves on the success and ignores the payload. That still works, but the handle reports `true` even when the token was not in `applied`.

### Gotchas

- **Does NOT propagate to already-spawned child processes.** PTYs, Bash tool invocations already running inherited the old env at spawn time. cli.js keeps `CLAUDE_CODE_OAUTH_TOKEN` out of its children's env in any case (02 §2.14, "Host-owned OAuth token").
- **Not a `control_request`.** It is its own top-level type, correlated by the same `request_id` space as control responses.

### Our harness implementation

`QueryHandle.updateEnvironmentVariables(variables)` → `ControlChannel.updateEnvironmentVariables`, which registers the `request_id`, writes the frame and settles on the matching `control_response` (30 s timeout). The handle method resolves `true`/`false` and never rejects; a failure is logged by key name only. The token keeper (`src/core/services/claude-host-token.ts`) calls it on every rotation of the active account's token, for each live process still on an older token (08 §8.7). The frame's values are masked in the wire log (01 §1.8).

---

## 6.8 `assistant` — inject assistant message into transcript

### Shape

```jsonc
{
  "type": "assistant",
  "message": <Anthropic-shaped assistant message>
}
```

### Behavior

cli.js appends to the in-memory transcript via `se8([mH])`. If `replayUserMessages` is on (an SDK-session flag), cli.js also echoes it back on stdout.

### When would we use this?

Transcript replay — pre-seeding a session with prior conversation state. Our harness does NOT currently do this; resume-from-JSONL goes through the `--resume <id>` CLI path instead. Documented for completeness.

---

## 6.9 `system` — inject system message into transcript

### Shape

```jsonc
{
  "type": "system",
  ...system-shaped
}
```

Same treatment as `assistant` stdin type — folded into transcript via `se8`. No rebroadcast.

### When would we use this?

Pre-seeding session context. Not used by our harness.

---

## 6.10 Validation behavior summary

| Case                                                     | cli.js response                                                         |
| -------------------------------------------------------- | ----------------------------------------------------------------------- |
| Valid known type                                         | Processed per type                                                      |
| Unknown `type` string                                    | Logged, dropped                                                         |
| Missing `type`                                           | Logged, dropped                                                         |
| Malformed JSON (parse error)                             | Logged, dropped; process continues                                      |
| `user` without `message`                                 | Thrown error inside parser; dropped                                     |
| `user` with `message.role !== 'user'`                    | Thrown error; dropped                                                   |
| `control_request` without `request`                      | Error control_response emitted                                          |
| `control_request` with unknown `subtype`                 | Error control_response emitted (cli.js validates against `kc1` union)   |
| `control_response` without matching pending `request_id` | Calls `unexpectedResponseCallback` (if set); otherwise silently dropped |

---

## 6.11 Quick reference

Outbound writer API (ours):

```ts
import { NdjsonWriter } from 'src/core/sdk/protocol'

writer.write({ type: 'user', message: { role: 'user', content: 'hello' } })
writer.write({ type: 'control_request', request_id, request: {...} })
writer.write({ type: 'control_response', response: { subtype: 'success', request_id, response: {} } })
writer.write({ type: 'control_cancel_request', request_id })  // never used today
writer.write({ type: 'keep_alive' })                           // never used today
writer.write({ type: 'update_environment_variables', variables: {...}, request_id })  // token rotation (§6.7)
```
