# 08 — Control requests (inbound: cli.js → us)

Every `control_request` subtype cli.js emits to us. We MUST respond (or cli.js stalls). Handlers live in `src/core/sdk/query.ts::handleControlRequest()`.

Verified against cli.js 2.1.114. All outbound control requests originate from `MessageChannel.sendRequest` at char `~11929636`. Total of 6 subtypes.

---

## 8.1 Envelope

cli.js sends:

```json
{
  "type": "control_request",
  "request_id": "<uuid or id>",
  "request": { "subtype": "<name>", ...fields }
}
```

We respond with `control_response`:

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

Or error:

```json
{
  "type": "control_response",
  "response": {
    "subtype": "error",
    "request_id": "<echoed>",
    "error": "<message>"
  }
}
```

**Response shape is schema-validated by cli.js.** Mismatches cause Zod parse errors on cli.js's side. For `can_use_tool`, a ZodError becomes a deny decision with `message: "Tool permission request failed: <zodError>"` — the tool call returns as denied.

---

## 8.2 Retry / cancellation semantics (from cli.js side)

- **No retry.** If we never respond, the Promise in cli.js stays pending forever. `oauth_token_refresh` uses `AbortSignal.timeout(30000)` to self-abort.
- **Per-request cancellation:** cli.js sends `{type:"control_cancel_request", request_id}` in two cases:
  1. An AbortSignal tied to the request fires (e.g., turn interrupted, tool abandoned).
  2. Belt-and-suspenders cleanup after it receives our response — this is harmless and expected. Our harness's `cancelInbound` already handles "abort AC that's no longer in the map" silently.

Our side fires the AbortController we registered via `beginInbound(request_id)`. The `signal` threaded through callback contexts transitions to aborted — callbacks MUST check `signal.aborted` and bail.

---

## 8.3 `can_use_tool`

Permission prompt for a tool invocation. The most common inbound subtype. Races against a hook-based decision path (`pc1`/`dc1`) — whichever resolves first wins; the loser is cancelled.

**Anchor:** emission at `~11931856`. Request schema `eQ1` at `~11910500`. Response union `rA8` at `~11923650`.

**Gate:** always — any tool subject to permission checks.

### Request fields (from cli.js)

```jsonc
{
  "subtype": "can_use_tool",
  "tool_name": "Edit",                          // required
  "display_name": "Edit",                       // human label from F98(tool_name)
  "input": {                                    // required — full tool input
    "file_path": "...",
    ...
  },
  "permission_suggestions": [                   // optional — rule suggestions
    { "type": "addRules", "rules": [...], "behavior": "allow", "destination": "localSettings" }
  ],
  "blocked_path": "/abs/path",                  // optional — path that triggered denial
  "decision_reason": "...",                     // optional — stringified reason
  "decision_reason_type": "classifier",         // optional — 'classifier' | 'rule' | 'mode' | … (2.1.293)
  "decision_reason_code": "...",                // optional — the 04 §4.25 reason code (2.1.293)
  "title": "...",                               // from MCP _meta['anthropic/permissionDisplay'].title
  "description": "...",                         // from MCP _meta or synthetic
  "tool_use_id": "toolu_xxx",                   // REQUIRED (2.1.114)
  "agent_id": "..."                             // optional — set when invoked from a subagent
}
```

### Response (success) — discriminated union

**Allow branch:**

```jsonc
{
  "behavior": "allow",
  "updatedInput": {...},                        // required on allow. Empty {} = use original.
  "updatedPermissions": [                       // optional
    { "type": "addRules", "rules": [...], "behavior": "allow", "destination": "localSettings" }
  ],
  "toolUseID": "toolu_xxx",                     // optional, but STRONGLY recommend echoing request.tool_use_id
  "decisionClassification": "user_temporary"    // optional — telemetry only
                                                // "user_temporary"|"user_permanent"|"user_reject"|null
}
```

**Deny branch:**

```jsonc
{
  "behavior": "deny",
  "message": "Reason for denial", // REQUIRED. Empty string passes Zod but bad UX.
  "interrupt": false, // optional. true → aborts the whole turn.
  "toolUseID": "toolu_xxx", // optional
  "decisionClassification": "user_reject" // optional
}
```

### Schema strictness

cli.js parses via `rA8` (discriminated union over `behavior`). Malformed shapes fail Zod parse → cli.js synthesizes a deny with `message: "Tool permission request failed: <zodError>"`. The legacy `{permitted: boolean, ...}` shape from old SDKs is FULLY REMOVED in 2.1.114 — sending it deny-fails the tool.

`updatedPermissions` entries that fail individual schema parse are silently logged and dropped — the rest succeed.

### Side effects after cli.js receives response

- **Allow:** tool executes with `updatedInput` (or original `input` if `updatedInput={}`). `updatedPermissions` persisted via `uC(...)` + app-state update + config refresh.
- **Deny:** tool call aborts; error message surfaces as synthetic `tool_result`.
- **Deny + `interrupt:true`:** entire turn is aborted (`K.abortController.abort()`).

### Pseudo-tool: `SandboxNetworkAccess`

When the sandbox denies a network connection, cli.js sends a `can_use_tool` with:

```jsonc
{
  "tool_name": "SandboxNetworkAccess",
  "input": { "host": "example.com" },
  "description": "Allow network connection to example.com?",
  "permission_suggestions": [{ "type": "addRules", ... }]
}
```

Not a real tool — just a permission prompt for network egress. Handle it the same way as any other.

### Cancellation

cli.js sends `control_cancel_request` when:

- The turn's abort signal fires (user pressed interrupt, etc.)
- The tool is abandoned before the user decides

Our `canUseTool(name, input, {signal})` context's `signal.aborted` fires. The UI should dismiss the dialog.

### Hook race

If a `PermissionRequest` hook returns a decision BEFORE we respond, cli.js uses the hook's decision and aborts our request. Race fairness is wall-clock: fast host = host wins; slow host = hook wins.

### Our harness implementation

See `src/core/sdk/query.ts::handleCanUseTool()`. Pass-through plus:

- Coerces missing `message` on deny to `"Denied"` (avoids ZodError).
- Echoes `tool_use_id` as `toolUseID` in response.

**2.1.330 request additions** (`@internal`, optional, schema @2957355; none read by ClaudeUI, and the response union is unchanged):

- `decision_reason_code` gains `denial_limit_host_reset`: the prompt raised after three or more blocks in a row (by auto mode, or by the Chrome tools' check outside it). It is sent only when the spawn env sets `CLAUDE_CODE_HOST_ALLOW_RESETS_DENIAL_STREAK`, which ClaudeUI does not set.
- `auto_modes_check_raised: true`: the ask reached a person after the auto-mode classifier's block or flag, or over a transcript too long for it, where `decision_reason_type` / `decision_reason_code` do not say so.
- `rule_usually_offered` (display only, beside `suppress_always_allow_rule`) and `mcp_skill` (beside `tool_kind`).

ClaudeUI keys `decision_reason_code` only on `classifier_transcript_too_long`, so its handler needs no change. A card could read `auto_modes_check_raised` to say that auto mode raised the ask; that is optional.

**2.1.333 request additions** (`@internal`, optional, schema @3225146 to @3232497; none read by ClaudeUI, and the response union is unchanged except `byEscape` below). Read from the 2.1.333 darwin-arm64 concat, not probed:

- `hook_asked: true` and `hook_ask_reason`: a PreToolUse hook asked about the call and a rule or a pipeline check asked as well, so that `decision_reason_type` names the other one (where the type is `hook`, it says so and these are not sent). `hook_ask_reason` is the hook's own words: treat it like `decision_reason` and lift no prompt because of it. They only add a prompt; never answer or hide one because they are absent.
- `plan_floor_ask_only` and `ask_only_false_cause` (`"managed_hook" | "unsettled" | "plugin_hook" | "own_hook" | "other"`): sent only to the program that started the process on the same computer, for a tool of that program's own MCP server (`mcp_server.source` `"sdk"`), when plan mode holds the call. `true` means `server_policy_ask_only` would be true but for plan mode (main conversation, plan not entered from auto or `dontAsk` mode as far as the CLI can see); `false` means something else asked. A host may answer a `true` with no person only where the person agreed that their grant for this tool also holds in plan mode. `ask_only_false_cause` says why `server_policy_ask_only` or `plan_floor_ask_only` is false; never allow a call because of it, and read an unknown or absent value as `"other"`.
- `managed_rules_only: true`: `allowManagedPermissionRulesOnly` was on as the request was sent, so offer none of the `permission_suggestions`. Only on an ask whose suggestions hold an `addRules` entry, only to the program that reads stdout, never `false`; absent does not mean the setting is off. It grants nothing.
- `held_by_session_service: true`: Claude Code's own ask after the cloud session service held or refused a call that no person had approved. For card text and options only, never to answer the ask. Absent from older versions and from Claude in Chrome's questions.
- `decision_reason_code` gains `plan_ask_no_auto_mode_verdict` (plan mode's own ask, because the auto-mode check that plan mode started by itself gave no verdict on the call; no autoMode block rule was applied; it replaces any other code), `wide_removal` (a Bash or Monitor command removes the filesystem root, the home folder or a top-level path other than `/tmp`, on Windows also a drive root, or could do so if a leading variable were empty; `decision_reason_type` is `safetyCheck` or `subcommandResults`) and `workflow_first_run` (Claude Desktop's one-time prompt before the first Workflow tool call; sent with type `hook`, only for the SDK host's own hook). The bundle's gate for the first is a main-thread call in a stdio session with no `--sdk-url`, the mode `plan` entered from `default` or `acceptEdits`, and no classifier for the session or the call (@15576236); the 2.1.331 to 2.1.333 changelog places it on the claude-desktop entrypoint. Before, plan mode refused such a call; now a person is asked, so ClaudeUI shows an ordinary approval card. 04 §4.25 lists the codes.

**2.1.334 request additions** (`@internal`, optional, schema @37119296; none read by ClaudeUI, and the response union is unchanged). Read from the 2.1.334 darwin-arm64 concat, not probed:

- `protected_file`, `command_reason` (`"caution" | "note"`) and `ask_rule_source`: display data for the card. All three are behind `z5e(){return _s()||lt().vscodeClient!==null}`, so only a VS Code client gets them; claude-desktop (ClaudeUI's entrypoint) does not.
- `decision_reason_code` gains `call_got_no_result` (list `hps` @683883): the Claude app on the person's device did not answer for the call. It replaces that free-text reason (04 §4.25).

**A user ask rule on an MCP tool** (probed on 2.1.346 with a stdio server and an `sdk` server, isolated config, a
local `/v1/messages` stand-in): the request carries `decision_reason_type: "rule"`, `decision_reason_rule_source`
(the settings layer, e.g. `"userSettings"`, `"flagSettings"`) and `server_policy_ask_only: false`, in `default`,
`bypassPermissions` and `auto` alike (in `auto` the classifier is not called). The same call with no rule carries no
`decision_reason_type`, an allow-rule `permission_suggestions` entry and `server_policy_ask_only: true`, and in
`bypassPermissions` no request at all. ClaudeUI's session-tools gate reads `"rule"` so that it never answers over the
user's ask rule.

**2.1.333 `deny` answer:** the deny branch takes an optional `byEscape: boolean` (`.catch(void 0)`, schema `hn` @42883658): the person dismissed the card with Escape. cli.js reads it only on the interrupt path (`cancelAndAbort(…, {byEscape})` @39557793, which calls `t_r(ctx, "user")` before aborting). ClaudeUI sends none, so an Escape-dismissed card is an ordinary deny.

---

## 8.4 `mcp_message`

JSON-RPC message destined for an in-process SDK MCP server.

**Anchor:** emission at `~11934105`. Schema `jc1`.

**Gate:** only fires for servers registered via `initialize.sdkMcpServers[]` (type `"sdk"`).

### Request fields

```json
{
  "subtype": "mcp_message",
  "server_name": "claude-ui",
  "message": { "jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {} }
}
```

`message` is `E.unknown()` — cli.js does not inspect it.

### Response (MUST be wrapped)

```json
{ "mcp_response": { "jsonrpc": "2.0", "id": 1, "result": { "tools": [...] } } }
```

Validated by `E.object({mcp_response: E.any()})`. Missing `mcp_response` wrapper → Zod error on cli.js side → MCP client layer receives nothing → stall.

### Notifications (no id)

For JSON-RPC notifications (no `id`), we synthesize:

```json
{ "mcp_response": { "jsonrpc": "2.0", "result": {}, "id": 0 } }
```

Gives cli.js a well-formed reply; MCP client layer doesn't need the result.

### Bidirectional

cli.js's `mcp_message` handler on the inbound side (char `~12845809`) also accepts us SENDING this subtype (e.g., `notifications/tools/list_changed`). See `06-outbound-messages.md` and `10-mcp-hosting.md` for the pattern.

### Timing

Medium — depends on our in-process MCP server. Long-running tool calls (`tools/call` taking minutes) block cli.js's MCP client request queue for that specific server only.

### Our harness implementation

`McpHost.dispatch(server_name, message)` routes through `PairedTransport`. See `10-mcp-hosting.md`.

---

## 8.5 `hook_callback`

A matcher-registered hook fires.

**Anchor:** emission at `~11932710`. Schema `Dc1`.

**Gate:** fires when a hook matcher registered via `initialize.hooks` triggers. Each hook's `hookCallbackIds` entry is an individual callback.

### Request fields

```jsonc
{
  "subtype": "hook_callback",
  "callback_id": "hook_0",                      // id from initialize.hooks.X[*].hookCallbackIds
  "input": {...},                               // hook-event-specific payload
  "tool_use_id": "toolu_xxx"                    // optional, for tool-related events
}
```

The `input` shape is a discriminated union keyed on hook event type (schema `CGK`). Variants for PreToolUse, PostToolUse, Notification, Stop, SubagentStop, UserPromptSubmit, SessionStart, SessionEnd, PreCompact. See cli.js for exact fields per variant.

### Response shape

Generic `Record<string, unknown>` (schema `XmH` is permissive). cli.js reads these fields:

```jsonc
{
  "continue": true,                             // false → terminates current operation
  "stopReason": "...",                          // optional — paired with continue:false
  "decision": "approve"|"block",                // for PermissionRequest etc.
  "reason": "...",                              // paired with decision
  "systemMessage": "...",                       // injected as system-level note visible to model
  "hookSpecificOutput": {                       // shape varies per event
    "additionalContext": "..."                  // UserPromptSubmit — adds context to the prompt
  }
}
```

### Error behavior

On catch, cli.js logs `Error in hook callback <id>:` and returns `{}` (no-op decision). Host-side errors do NOT propagate as tool failures — the hook just becomes a noop.

### Per-hook timeout

Respected from `initialize.hooks.X[*].timeout`. cli.js aborts the request when it fires. Our `signal.aborted` flips.

### Our harness implementation

`hookCallbacks.get(callback_id)` looked up, invoked with `(input, tool_use_id, {signal})`.

---

## 8.6 `elicitation`

MCP server is asking the user for input.

**Anchor:** emission at `~11932934`. Schema `Tc1`. Response schema `J87`.

**Gate:** fires when an MCP server emits `elicitation/create` request AND the host has advertised elicitation support.

### Request fields

```jsonc
{
  "subtype": "elicitation",
  "mcp_server_name": "filesystem",
  "message": "Please provide X",                // prompt text from MCP server
  "mode": "form"|"url",                         // optional — form=inline structured, url=external
  "url": "https://...",                         // when mode=url
  "elicitation_id": "<id>",                     // identifier for this elicitation round
  "requested_schema": { /* JSON Schema */ },    // optional — expected response shape
  "title": "...",                               // from MCP _meta
  "display_name": "...",                        // from MCP _meta
  "description": "..."                          // from MCP _meta
}
```

### Response

```jsonc
{
  "action": "accept"|"decline"|"cancel",
  "content": { /* shape from requested_schema */ }  // only on accept
}
```

- **`accept`**: `content` is forwarded to the MCP server as the elicitation response.
- **`decline`**: MCP server receives decline; its tool typically fails.
- **`cancel`**: same flow as decline, treated as user cancellation.

### Error handling

On our catch, cli.js internally defaults to `{action: "cancel"}` — the MCP server sees a cancelled elicitation.

### Our harness implementation

Dispatches to `options.onElicitation(params, {signal})`. Default when no handler: `{action: 'decline'}`.

### Timing

Long-lived (awaits user).

---

## 8.7 `oauth_token_refresh`

cli.js asks the host for a fresh OAuth access token after a 401, when it holds no refresh token of its own. **Live for us in multi-account mode**, where every spawn runs on a host-owned token (`CLAUDE_CODE_OAUTH_TOKEN`, 02 §2.14 "Host-owned OAuth token").

Anchors are `.cache/pristine-cli.js` (2.1.280) offsets. Request schema `Wo` @2384656, response schema `aSr` @2384846, reason enum `jr` @2259660, sender `requestOAuthTokenRefresh()` @22091034.

**2.1.326 anchors** (pristine darwin-arm64 concat; read from the bundle, not probed): request schema `Cl` @3306594, response schema `Qir` @3309557 (`{accessToken: string|null, reason?}`, unchanged), reason enum `aSi=["signed_out","identity_changed","transient","refresh_failed"]` @2445708 (unchanged), sender `async requestOAuthTokenRefresh(e,n)` @43793463, gate `eze()` @4212303 over the entrypoint set `iil=new Set(["claude-desktop","local-agent","claude-vscode"])` @4210176 (unchanged), headless registration `if(eze()){if(ZIn((pt,vn)=>ye.requestOAuthTokenRefresh(pt,vn))…` (two sites, the first @~44883186), 401 handler `Cq` @4259456.

**2.1.330 anchors** (pristine darwin-arm64 concat; read from the bundle, not probed; every item below is structurally identical to 2.1.326's, only minified names moved): request schema `vi` @3160189, response schema `pOr` @3163152 (same fields and `.catch`), reason enum `rYi=["signed_out","identity_changed","transient","refresh_failed"]` @2227851, sender `async requestOAuthTokenRefresh(e,r)` @34701941, gate `U7e()` @3998295 over the entrypoint set `G4l=new Set(["claude-desktop","local-agent","claude-vscode"])` @3996148, headless registration `if(U7e()){if(S3n((Tt,Vn)=>Ee.requestOAuthTokenRefresh…` (two sites, the first @36213702), 401 handler `Rj` @4046557 with both log lines ("…the same expired token…" @4047589, "…as it may to this ask, so this is not a fault" @4047436). The env credential is still `{accessToken, refreshToken: null, expiresAt: null, …}` (`sm()` @4038476, 02 §2.14). No handler change is needed.

**Gate:** `Mnt()` @3069074 — BOTH:

- `CLAUDE_CODE_SDK_HAS_OAUTH_REFRESH` is truthy
- `CLAUDE_CODE_ENTRYPOINT` is in `Avo` @3069008: `claude-desktop`, `local-agent`, `claude-vscode`

When it holds, the headless startup registers the refresh callback (`if(Mnt())Cst(()=>oe.requestOAuthTokenRefresh())` @22684417). `buildEnv()` sets the flag on every multi-account spawn that carries a host token, and `CLAUDE_CODE_ENTRYPOINT=claude-desktop` on every spawn, so the gate is open exactly for host-token spawns. Single-account spawns and endpoint-profile spawns never see the flag and never send this.

### When it fires

The 401 handler `NM()` @3100109 calls it only when the stored credential has no `refreshToken`, which is always the case for an env token (`PM()` @3094847 builds `{accessToken: CLAUDE_CODE_OAUTH_TOKEN, refreshToken: null, expiresAt: null, …}`). A returned token that differs from the one that failed is written to cli.js's own `process.env.CLAUDE_CODE_OAUTH_TOKEN` and the request is retried; `null`, or the SAME token back, counts as no refresh ("SDK getOAuthToken callback returned the same expired token; treating as no refresh"). cli.js never persists the token to a file.

**2.1.326 changes to the 401 path (`Cq`):**

1. When the stored credential's token already differs from the one that failed, the handler counts it as recovered **without asking**. This covers a token pushed with `update_environment_variables` (06 §6.7) that landed first.
2. A same-token answer to a `not_refused` ask, or to a `refused` ask with `refused_call` `connector` / `other`, is "not a fault" ("SDK getOAuthToken callback returned the same token, as it may to this ask, so this is not a fault"). The handler returns without recovery and without the error-level log.
3. A same-token answer to a `model` (or unlabelled) refused ask is still "the same expired token; treating as no refresh".

It fires more than once per failure: the orchestrator's live probe (official 2.1.280, Haiku, Windows) saw an invalid token at spawn draw **four** requests (parallel startup calls plus one retry) before the turn succeeded. The answer must be single-flight.

### Request fields

```jsonc
{
  "subtype": "oauth_token_refresh",
  "token_state": "refused" | "not_refused",      // 2.1.326: on every ask without `kind`
  "refused_call": "model" | "connector" | "other" // 2.1.326: only with token_state "refused", and only where the call site sets one
}
```

Up to 2.1.321 the sign-in ask carried no payload. 2.1.326 adds:

- **`token_state`.** `refused` means the ask follows a 401, or a 403 for a revoked token, on a request that carried the sign-in token. `not_refused` covers a Remote Control close code that asked for a fresh credential, a request that went with no credential, or a CLI that holds no token yet. The token may then still be good, "and the host may answer with it again". The sender maps the internal `"stale"` cause to `not_refused` and anything else to `refused`.
- **`refused_call`.** `model` is a model call, which fails at once if the host answers with the same token or none, so the host should renew. `connector` is a claude.ai connector request. `other` is a call site whose failure on an unchanged token ends no turn. For `connector` / `other` the host may first check whether the token it holds is still good and answer with it. That check must fit well inside the CLI's 30 s limit. Absent on a `refused` ask: renew, as before.
- A caller does not settle for a "no new token" answer to an ask that wanted less than its own. The order is `not_refused`, then `connector` / `other`, then no `refused_call`, then `model`. The caller asks again, and the host judges each ask on its own.

Both enums carry `.catch(void 0)`, so a host that ignores them loses nothing. The second bearer kind (`kind: "sessions"`, answered only by a host that sets `CLAUDE_CODE_SDK_HAS_SESSIONS_OAUTH_REFRESH`) existed at 2.1.321. At 2.1.326 it also carries `refused_bearer_sha256`, the SHA-256 digests of up to 16 refused sessions bearers. ClaudeUI sets no such variable and never sees that kind.

### Response

```json
{ "accessToken": "<token>" }
{ "accessToken": null, "reason": "signed_out" | "identity_changed" | "transient" | "refresh_failed" }
```

`reason` is optional and only read when `accessToken` is null; an unknown value degrades to undefined (`.catch(void 0)` in `aSr`). cli.js records a declined reason (`puo`) for its bridge's host-state mapping: `signed_out` → `host_signed_out`, `identity_changed` → `host_account_changed`, the other two map to nothing.

### Timing

`AbortSignal.timeout(Te)` with `Te = 30000`. An unanswered request throws inside cli.js and the turn fails with "Failed to authenticate. API Error: 401 OAuth access token is invalid."

### Our harness implementation

`query()` routes the request to `options.getOAuthToken({signal})`, which may return a string, null, or `{accessToken, reason?}` (`OAuthTokenAnswer`); with no callback it answers an error. For a host-token spawn `query()` installs the token keeper's answer by default (`src/core/services/claude-host-token.ts`, `answerRefresh`), single-flighted per process:

| Situation                                                                                                 | Answer                                            |
| --------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| The process was spawned for an account that is no longer the active one                                   | `{accessToken: null, reason: "identity_changed"}` |
| The account's credentials file is gone                                                                    | `{accessToken: null, reason: "signed_out"}`       |
| The file holds a different unexpired token than the process holds (someone rotated it)                    | that token, no refresh                            |
| The file's token is the process's, written by this app less than 60 s ago (a straggler)                   | that token, no refresh                            |
| Otherwise: refresh through `refreshClaudeToken` (single-flight per file)                                  | the new token                                     |
| The refresh was refused (a non-retryable status), or was refused before on this file version (ADR-071 §6) | `{accessToken: null, reason: "refresh_failed"}`   |
| Network error, timeout, 408, 429 or 5xx                                                                   | `{accessToken: null, reason: "transient"}`        |

The token handed over is recorded as the one the process holds. The response's `accessToken` is masked in the wire log (§1.8).

**2.1.326: no handler change needed.** `query.ts` routes the request to `getOAuthToken({signal})` without reading `token_state` / `refused_call`, and the answer shape is unchanged. Two consequences follow, and both behave as on 2.1.321. First, a `not_refused` ask, or a `connector` / `other` ask, that finds the file's token equal to the process's and older than 60 s still spends a refresh grant, where the CLI would accept the same token back. Reading `token_state` in `computeAnswer` would save that grant. Second, the "straggler" row's same-token answer to a `model` ask is still logged by cli.js as the same expired token.

---

## 8.8 `request_user_dialog`

Generic user dialog — dormant in 2.1.114 but reserved for future flows (iTerm2 setup, computer-use approval).

**Anchor:** method at `~11933210`. Schema `vc1`. Response schema `Z87`.

**Gate:** **currently never fires** in 2.1.114. Zero call sites in cli.js. Reserved for future use by tools that previously rendered Ink JSX via `setToolJSX`.

### Request fields (when it will fire)

```jsonc
{
  "subtype": "request_user_dialog",
  "dialog_kind": "it2_setup"|"computer_use_approval"|<string>,  // open union
  "payload": { /* dialog-specific */ },         // opaque to the protocol
  "tool_use_id": "..."                          // optional
}
```

Known reserved `dialog_kind` values (not yet active): `"it2_setup"` (iTerm2 setup flow, macOS-specific), `"computer_use_approval"`.

### Response

```jsonc
{
  "behavior": "completed"|"cancelled",
  "result": { /* dialog-specific */ }           // only on completed
}
```

### Error handling

On our catch, cli.js internally defaults to `{behavior: "cancelled"}`.

### Our harness implementation

If `options.onUserDialog` is set, dispatches to it. Otherwise auto-responds `{behavior: "cancelled"}` immediately — prevents stall when the handler is unwired.

---

## 8.9 `control_cancel_request` (one-way from cli.js)

Not a request — a one-way cancel signal. Documented here because it comes through the same channel.

```json
{ "type": "control_cancel_request", "request_id": "<id of the request to cancel>" }
```

**When cli.js sends it:**

1. The AbortSignal attached to a pending outbound request from cli.js fires.
2. As belt-and-suspenders cleanup after cli.js receives our success response — this is harmless and expected; our `cancelInbound()` already treats "no matching AC" as a silent no-op.

2.1.334: the frame gains `answered: "rule" | "mode"` (schema @3598244): the request was settled without the host, by a permission rule or by a permission mode change. ClaudeUI's `query.ts` cancels the matching inbound request on any `control_cancel_request` and reads no other field, so it behaves the same whatever `answered` says.

**Our response:** NONE. This is fire-and-forget.

**What we do:** `ControlChannel.cancelInbound(request_id)` fires the AbortController we registered for that request_id. Any callback with `{signal}` observes `signal.aborted`.

---

> **2.1.319:** `set_has_subscribers` is a host-to-CLI request (07 §7.3), not an inbound one; no inbound
> subtype was added or changed.
>
> **2.1.326:** the union of loop→client requests (the schema described as "Control requests the agent
> loop originates and needs a reply to") holds the same 18 subtypes as 2.1.321: `can_use_tool`,
> `elicitation`, `hook_callback`, `host_auth_token_refresh`, `mcp_message`, `oauth_token_refresh`,
> `remote_control_work_secret`, `remote_plumbing_call`, `remote_tool_call`, `remote_tools_probe`,
> `remote_tools_reannounce`, `request_user_dialog`, `ui_copy`, `ui_prompt_fill`, `ui_prompt_paint`,
> `ui_prompt_read`, `ui_prompt_suggest`, `ui_read_selection`. Field changes: `oauth_token_refresh`
> (§8.7), `host_auth_token_refresh.status` (`401` | `403`, Cowork 3P only), `ui_copy.answers_press`,
> and wording on `can_use_tool` (`decision_reason_code` `org_ask_ceiling` now also covers a connector
> limit; `server_policy_ask_only` is also sent on default Write/Edit and outside-the-working-directory
> prompts). ClaudeUI keys `decision_reason_code` only on `classifier_transcript_too_long`
> (`claude-permission-decision.ts`) and does not read `server_policy_ask_only`, so its handlers need
> no change.
>
> **2.1.330:** the same 18 subtypes (schema diff against 2.1.326, darwin-arm64). Field changes:
> `can_use_tool` (§8.3, 2.1.330 additions) and `host_auth_token_refresh.token_state` (`["not_refused"]`,
> with `.catch(void 0)`; Cowork 3P only). `oauth_token_refresh` is unchanged (§8.7). No handler change is needed.
>
> **2.1.333:** one more CLI → host subtype, `ui_view` (§8.10), and the additive `can_use_tool` fields and `deny.byEscape` (§8.3). No handler change is needed.
>
> **2.1.334:** the CLI → host subtype set is unchanged. Additive `can_use_tool` fields and one new `decision_reason_code` (§8.3), and `answered` on `control_cancel_request` (§8.9). No handler change is needed.

## 8.10 Unknown inbound subtypes

Our harness at `src/core/sdk/query.ts::handleControlRequest()` falls back to:

```ts
if (process.env.DEBUG_SDK) {
  console.error(`[sdk] unknown inbound control subtype: ${subtype}`)
}
ctx.control.respondSuccess(request_id, {})
```

Benign `{subtype:'success', response:{}}` response — cli.js doesn't stall. If a new subtype appears in an upstream bump, we see it in DEBUG_SDK and add an explicit handler.

**`ui_view` (2.1.333, `@internal`)** is such a subtype: `{subtype:"ui_view", surface, client_id, plugin, agent_id?, answers_press?}` (schema `Au` @3504974). A plugin's `$.ui.view` reached the bottom of the `ui.view` chain in a headless session; the app should show that agent's transcript (`agent_id` is the `task_id` a `task_started` carried; absent means back to the main conversation) and answer `{shown}`. It is sent only to the client whose `client_id` the press carried, when its `ui_attach` named `ui_view` under `answers`. Unanswered within 5 s, or unparsable, resolves the plugin `{deny}`. ClaudeUI attaches no UI client, so it is never sent one; the fallback above would answer `{}` regardless.

---

## 8.11 Callback signatures (harness-facing)

```ts
// Permission prompt
canUseTool: (
  toolName: string,
  input: Record<string, unknown>,
  ctx: {
    signal: AbortSignal,
    suggestions?: PermissionUpdate[],
    blockedPath?: string,
    decisionReason?: string,
    title?: string, displayName?: string, description?: string,
    toolUseId?: string, agentId?: string,
  }
) => Promise<{ behavior: 'allow', updatedInput?, updatedPermissions?, ... } |
              { behavior: 'deny', message: string, interrupt?, ... }>

// Hook callback (registered per-id via initialize.hooks)
hookCallback: (
  input: Record<string, unknown>,
  toolUseId: string | undefined,
  ctx: { signal: AbortSignal }
) => Promise<Record<string, unknown>>

// MCP elicitation
onElicitation: (
  params: { serverName, message, mode?, url?, elicitationId?, requestedSchema?, ... },
  ctx: { signal: AbortSignal }
) => Promise<{ action: 'accept'|'decline'|'cancel', content?: Record<string, unknown> }>

// OAuth token refresh
getOAuthToken: (ctx: { signal: AbortSignal }) => Promise<string | null>

// User dialog (currently dormant)
onUserDialog: (
  req: { dialogKind?, payload?, toolUseId? },
  ctx: { signal: AbortSignal }
) => Promise<{ behavior: 'completed'|'cancelled', result?: unknown }>
```

---

## 8.12 `pending_permission_requests` re-dispatch

Cross-reference: `09-initialize.md`. cli.js bundles in-flight `can_use_tool` requests onto the `"Already initialized"` error response. Our harness's `ControlChannel.onPendingPermissionRequests` hook re-feeds each bundled envelope through `handleControlRequest` exactly as if cli.js had sent it fresh.

**Only emission site:** `Vs1` initialize handler, "Already initialized" branch. No other subtype bundles this field.
