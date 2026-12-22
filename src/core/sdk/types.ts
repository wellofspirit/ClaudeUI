/**
 * Public types for our local SDK layer. Designed as a drop-in for the subset
 * of `@anthropic-ai/claude-agent-sdk` that ClaudeUI actually uses.
 *
 * Messages are typed as `Record<string, unknown>` to match how the rest of
 * the codebase treats them — we never trust a Zod schema at this boundary.
 */

/**
 * Stream-json messages emitted by cli.js, discriminated on `type`. This is
 * a tagged union with a permissive index signature:
 *
 *   - The `type` field enables narrowing in consumer switches so the
 *     compiler knows `msg.event` exists on a `stream_event` branch but not
 *     on `result`.
 *   - `[k: string]: unknown` keeps the union forward-compatible: cli.js may
 *     add new top-level fields at any version bump, and the consumer can
 *     still read them with a cast (same semantics as the old
 *     `Record<string, unknown>` shape).
 *
 * Variants cover what ClaudeUI actually reads. If a cli.js message has a
 * `type` we haven't listed, `UnknownSDKMessage` absorbs it.
 */
export type SDKMessage =
  | AssistantMessage
  | UserMessage
  | StreamEventMessage
  | SystemMessage
  | ResultMessage
  | ToolProgressMessage
  | RateLimitEventMessage
  | BashOutputMessage
  | AuthStatusMessage
  | CommandLifecycleMessage
  | ControlRequestMessage
  | ControlResponseMessage
  | ControlCancelRequestMessage

/** Fields every stream-json message may carry. `session_id` lands on the
 *  first message; `slug` flows with session-scoped messages. */
interface BaseSDKMessage {
  session_id?: string
  slug?: string
  [k: string]: unknown
}

export interface AssistantMessage extends BaseSDKMessage {
  type: 'assistant'
  /** The Anthropic-API `message` block. `id` is shared across partial
   *  updates so consumers can upsert by it. */
  message?: {
    id?: string
    role?: string
    content?: unknown
    usage?: Record<string, unknown>
    [k: string]: unknown
  }
  parent_tool_use_id?: string | null
  /** Present on the JSONL transcript (not the SDK stdout frame) when this
   *  "assistant" frame is a surfaced API error. Prefer `error` for live
   *  detection. */
  isApiErrorMessage?: boolean
  /** Top-level error code on a surfaced API-error frame — the reliable live
   *  signal on the SDK stdout stream (e.g. "authentication_failed"). Absent on
   *  normal/benign synthetic assistant frames. */
  error?: string
}

export interface UserMessage extends BaseSDKMessage {
  type: 'user'
  message?: {
    role?: string
    content?: unknown
    [k: string]: unknown
  }
  parent_tool_use_id?: string | null
}

export interface StreamEventMessage extends BaseSDKMessage {
  type: 'stream_event'
  event?: {
    type?: string
    message?: { id?: string; content?: unknown; [k: string]: unknown }
    index?: number
    content_block?: Record<string, unknown>
    delta?: {
      type?: string
      text?: string
      thinking?: string
      [k: string]: unknown
    }
    [k: string]: unknown
  }
  parent_tool_use_id?: string | null
  /** The sub-agent that produced the event (Patch E, background runs). Present
   *  even when `parent_tool_use_id` is not — an idle self-resume has no
   *  tool_use id on its context. */
  agent_id?: string
}

export interface SystemMessage extends BaseSDKMessage {
  type: 'system'
  subtype?:
    | 'init'
    | 'status'
    | 'task_started'
    | 'task_updated'
    | 'task_notification'
    | 'task_progress'
    | 'compact_boundary'
    | 'model_refusal_fallback'
    | 'model_fallback'
    | 'permission_denied'
    | string
  permissionMode?: string
  /** init-only fields */
  /** Resolved canonical model id (e.g. "claude-opus-4-8") — what the `default`
   *  alias and other server-resolved aliases actually map to this session. */
  model?: string
  slash_commands?: string[]
  skills?: string[]
  mcp_servers?: Array<{ name: string; status: string }>
  /** task_started / task_updated / task_notification shared fields */
  task_id?: string
  tool_use_id?: string
  description?: string
  task_type?: string
  /**
   * task_started-only: whether the task started in the background. `false` for
   * a foreground Bash or subagent (the only kind `background_tasks` can move);
   * absent for task types without the notion (docs/protocol-cc/
   * 04-system-subtypes.md §4.5).
   */
  is_backgrounded?: boolean
  /** task_started-only: the `task_id` of the SUBAGENT that launched this task; absent when the main thread did. */
  parent_task_id?: string
  /** task_started-only, `local_agent`: 1 for an agent the main thread launched, 2+ for one a subagent launched. */
  spawn_depth?: number
  /** task_updated patch — the fields of the task's record that changed */
  patch?: {
    status?: string
    end_time?: number
    /** Set when the task moved to the background (`background_tasks`, Ctrl+B). */
    is_backgrounded?: boolean
    [k: string]: unknown
  }
  /** task_progress-only: the tool the task ran most recently (§4.7). */
  last_tool_name?: string
  /**
   * `permission_denied` — a tool call refused before any prompt was raised
   * (docs/protocol-cc/04-system-subtypes.md §4.25). `tool_use_id` above binds
   * the decision to its call.
   */
  tool_name?: string
  /** Subagent id when the decision was made INSIDE a subagent. */
  agent_id?: string
  /** cli.js's `PermissionDecisionReason` discriminator — `classifier`, `rule`, … */
  decision_reason_type?: string
  /**
   * Human-readable reason, present only for the sources cli.js's `Noe` renders
   * one for (`classifier`, `hook`, `safetyCheck`, `workingDir`, …). UNTRUSTED.
   */
  decision_reason?: string
  /** The rejection text handed to the model — already the tool_result's body. */
  message?: string
  /** task_notification-only fields */
  output_file?: string
  status?: string
  summary?: string
  usage?: {
    total_tokens?: number
    tool_uses?: number
    duration_ms?: number
  } | null
  /**
   * task_notification: the run is not recorded in the transcript (cli.js's
   * internal forks — dreams, scans, fork workers). Its model never sees it.
   */
  skip_transcript?: boolean
  /**
   * task_started / task_notification: an ambient (housekeeping) task the model
   * never sees: a `skip_transcript` task, or an ambient `monitor_ws` (an
   * artifact's comment watcher). cli.js's busy predicates all skip it.
   */
  ambient?: boolean
  /**
   * task_notification of an Agent-tool subagent that reports through its
   * `SubagentHandback` tool (auto mode, cli.js 2.1.293+): how its report
   * reached the parent. Under it `summary` is a pointer sentence, not the
   * report (docs/protocol-cc/04-system-subtypes.md §4.4).
   */
  handback?: 'send' | 'flagged' | 'withheld' | string
  /** The report a `send` / `flagged` hand-back delivered, with the auto-mode warning on a flagged one. Absent for `withheld`. */
  handback_report?: { text?: string; warning?: string }
  /** model_refusal_fallback / model_fallback fields (docs/protocol-cc/04-system-subtypes.md §4.20–4.21) */
  trigger?: string
  direction?: 'retry' | 'revert' | 'sticky'
  original_model?: string
  fallback_model?: string
  content?: string
  retracted_message_uuids?: string[]
}

/**
 * Per-model entry inside a `result` message's `modelUsage` map (Slice B — verified
 * against the real bun-claude binary). `modelUsage` and `total_cost_usd` are
 * CUMULATIVE within one cli.js process (turn 2's values include turn 1's), and
 * reset to zero on `--resume` (a resumed process reports only post-resume
 * usage) — see claude-session.ts's costBaseUsd/liveTotalCostUsd split.
 * `costUSD` is the authoritative per-model cost.
 */
export interface ModelUsageEntry {
  inputTokens?: number
  outputTokens?: number
  cacheReadInputTokens?: number
  cacheCreationInputTokens?: number
  webSearchRequests?: number
  costUSD?: number
  contextWindow?: number
  maxOutputTokens?: number
}

export interface ResultMessage extends BaseSDKMessage {
  type: 'result'
  subtype?: string
  total_cost_usd?: number
  duration_ms?: number
  duration_api_ms?: number
  result?: string
  errors?: string[]
  /** Model rounds the result covers; `0` on the pointer result of a hand-back (see `isHandbackPointerResult`). */
  num_turns?: number
  /** What started the turn this result ends: `{kind: 'task-notification', producer, runId}` for a notification-driven one. */
  origin?: { kind?: string; [k: string]: unknown }
  /** Per-turn token usage — `{input_tokens, output_tokens, cache_creation_input_tokens,
   *  cache_read_input_tokens, ...}` (docs/protocol-cc/03-inbound-messages.md §3.7). */
  usage?: Record<string, unknown>
  /** Per-model usage breakdown when the turn spanned multiple models (fallback, etc.). */
  modelUsage?: Record<string, ModelUsageEntry>
}

export interface ToolProgressMessage extends BaseSDKMessage {
  type: 'tool_progress'
  tool_use_id?: string
  tool_name?: string
  parent_tool_use_id?: string | null
  elapsed_time_seconds?: number
}

/**
 * One subscription rate-limit window as `rate_limit_event` reports it:
 * `utilization` is a FRACTION (usually 0–1; above 1 when usage runs past the
 * cap), `resetsAt` is unix epoch seconds.
 */
export interface RateLimitWindowInfo {
  utilization: number
  resetsAt: number
}

/** Native `rate_limit_event` (docs/protocol-cc/03-inbound-messages.md §3.11). */
export interface RateLimitEventMessage extends BaseSDKMessage {
  type: 'rate_limit_event'
  rate_limit_info?: {
    /** The currently limiting window's state: `allowed` | `allowed_warning` | `rejected`. */
    status?: string
    resetsAt?: number
    rateLimitType?: string
    utilization?: number
    /**
     * Every window the account has, keyed `five_hour` / `seven_day` /
     * `seven_day_overage_included`, whichever is limiting. Absent for API-key,
     * Bedrock and Vertex sessions.
     */
    unifiedWindows?: Record<string, RateLimitWindowInfo>
    [k: string]: unknown
  }
}

export interface BashOutputMessage extends BaseSDKMessage {
  type: 'bash_output'
  tool_use_id?: string
  output?: string
  total_lines?: number
  total_bytes?: number
}

export interface AuthStatusMessage extends BaseSDKMessage {
  type: 'auth_status'
  isAuthenticating?: boolean
  output?: string
  error?: string
  uuid?: string
}

/**
 * The fate of one inbound user message that carried a client `uuid`
 * (docs/protocol-cc/03-inbound-messages.md §3.21). cli.js emits nothing for a
 * message sent without one.
 *
 * `started` is the consumption signal: the message was folded into the running
 * turn at a tool boundary, or drained as the prompt of a fresh turn. Every other
 * state is either informational (`queued`, `completed`) or means the message
 * will not run (`cancelled`, `discarded`, `refused`). A terminal state can
 * arrive without a preceding `started`, and `cancelled` can FOLLOW `started`
 * (a turn that consumed it was aborted).
 */
export interface CommandLifecycleMessage extends BaseSDKMessage {
  type: 'command_lifecycle'
  /** The client uuid of the user frame this is about. */
  command_uuid?: string
  state?: 'queued' | 'started' | 'completed' | 'cancelled' | 'discarded' | 'refused' | string
  /** The frame's own uuid — unrelated to `command_uuid`. */
  uuid?: string
}

/** Raised by cli.js; handled internally by ControlChannel — never reaches
 *  consumer iterators today, but typed here so the union is closed on
 *  the actual wire set. */
export interface ControlRequestMessage extends BaseSDKMessage {
  type: 'control_request'
  request_id?: string
  request?: { subtype?: string; [k: string]: unknown }
}

export interface ControlResponseMessage extends BaseSDKMessage {
  type: 'control_response'
  response?: {
    subtype?: 'success' | 'error' | string
    request_id?: string
    response?: unknown
    error?: unknown
    pending_permission_requests?: unknown[]
  }
}

export interface ControlCancelRequestMessage extends BaseSDKMessage {
  type: 'control_cancel_request'
  request_id?: string
}

/** Helper for cli.js messages whose `type` is outside the union we've
 *  codified. Not part of `SDKMessage` itself — keeping it out of the union
 *  lets consumer `switch (msg.type)` narrow exhaustively to known
 *  variants. Use this shape when you're parsing raw stream-json output
 *  (wire log, tests) where any top-level type could legitimately appear. */
export interface UnknownSDKMessage extends BaseSDKMessage {
  type: string
}

/** Direction of a wire-log entry — 'in' = cli.js → us; 'out' = us → cli.js. */
export type WireDirection = 'in' | 'out'

/** One captured stream-json line. See sdk/wire-log.ts. */
export interface WireEntry {
  seq: number
  t: number
  dir: WireDirection
  line: Record<string, unknown>
}

export type PermissionMode =
  'default' | 'acceptEdits' | 'bypassPermissions' | 'auto' | 'dontAsk' | 'plan'

export interface CanUseToolResult {
  behavior: 'allow' | 'deny'
  updatedInput?: Record<string, unknown>
  message?: string
  updatedPermissions?: PermissionUpdate[]
  interrupt?: boolean
}

export interface CanUseToolContext {
  signal: AbortSignal
  suggestions?: PermissionUpdate[]
  blockedPath?: string
  decisionReason?: string
  /** cli.js's `decision_reason_type` for the ask (`classifier`, `rule`, `mode`, …). */
  decisionReasonType?: string
  /** cli.js's `decision_reason_code` (`classifier_transcript_too_long`, …), when it sends one. */
  decisionReasonCode?: string
  title?: string
  displayName?: string
  description?: string
  toolUseId?: string
  agentId?: string
}

export type CanUseTool = (
  toolName: string,
  input: Record<string, unknown>,
  context: CanUseToolContext
) => Promise<CanUseToolResult>

export interface ThinkingConfig {
  type: 'disabled' | 'enabled' | 'adaptive' | string
  budgetTokens?: number
  /**
   * Streaming display hint for thinking blocks. Forwarded as
   * --thinking-display; ignored when type is 'disabled'.
   */
  display?: 'streaming' | 'summarized' | string
}

export interface SystemPromptPreset {
  type: 'preset'
  preset: 'claude_code' | string
  append?: string
}

export type SystemPrompt = string | string[] | SystemPromptPreset

/**
 * Hook event callback. Fires when cli.js dispatches a hook_callback
 * control_request for a matcher-group this callback is registered under.
 */
export type HookCallback = (
  input: Record<string, unknown>,
  toolUseId: string | undefined,
  context: { signal: AbortSignal }
) => Promise<unknown> | unknown

export interface HookMatcher {
  matcher?: string
  hooks: HookCallback[]
  timeout?: number
}

/**
 * Keys are hook event names: 'PreToolUse', 'PostToolUse', 'Notification',
 * 'UserPromptSubmit', 'SessionStart', 'SessionEnd', 'Stop', 'SubagentStop',
 * 'PreCompact', 'PostCompact', ...
 */
export type HooksConfig = Record<string, HookMatcher[]>

/** MCP elicitation request — user-input prompt initiated by an MCP server. */
export interface ElicitationContext {
  serverName: string
  message?: unknown
  mode?: string
  url?: string
  elicitationId?: string
  requestedSchema?: unknown
  title?: string
  displayName?: string
  description?: string
}

export type ElicitationCallback = (
  params: ElicitationContext,
  opts: { signal: AbortSignal }
) => Promise<unknown>

/**
 * Why the host returned no token to cli.js's `oauth_token_refresh` — cli.js
 * 2.1.280's reason enum `jr` (`.cache/pristine-cli.js` @2259664), carried in
 * the response schema `aSr` beside `accessToken: null`.
 */
export type OAuthRefreshDeclineReason =
  'signed_out' | 'identity_changed' | 'transient' | 'refresh_failed'

/** A token for cli.js, or none and (optionally) why. */
export interface OAuthTokenAnswer {
  accessToken: string | null
  /** Only meaningful when `accessToken` is null. */
  reason?: OAuthRefreshDeclineReason
}

/**
 * Answers cli.js's `oauth_token_refresh` (docs/protocol-cc/08 §8.7). A bare
 * string or null is the original contract and still accepted; an
 * {@link OAuthTokenAnswer} can also say why there is no token.
 */
export type GetOAuthTokenCallback = (opts: {
  signal: AbortSignal
}) => Promise<string | null | OAuthTokenAnswer>

/**
 * Generic user-dialog prompt initiated by cli.js
 * (`control_request { subtype: 'request_user_dialog' }`).
 *
 * Fields come straight from cli.js's `requestUserDialog` bridge method
 * (see vendor/claude-cli/cli.js ~char 11933210). `dialog_kind` discriminates
 * the UX (for example: a choice between candidate tool uses). When no
 * handler is registered we default to `{ behavior: 'cancelled' }` so cli.js
 * stops waiting — blocking on an unhandled dialog stalls the feature that
 * opened it.
 */
export interface UserDialogRequest {
  dialogKind?: string
  payload?: unknown
  toolUseId?: string
}

export interface UserDialogResult {
  behavior?: 'cancelled' | 'accepted' | string
  [k: string]: unknown
}

export type UserDialogCallback = (
  request: UserDialogRequest,
  opts: { signal: AbortSignal }
) => Promise<UserDialogResult>

export type SpawnClaudeCodeProcess = (opts: {
  command: string
  args: string[]
  cwd?: string
  env?: NodeJS.ProcessEnv
  signal?: AbortSignal
}) => import('node:child_process').ChildProcess

/** Stdio MCP server (`type: 'stdio'`) — child process with JSON-RPC over stdio. */
export interface McpServerStdio {
  type?: 'stdio'
  command: string
  args?: string[]
  env?: Record<string, string>
}

/** HTTP MCP server — remote JSON-RPC. */
export interface McpServerHttp {
  type: 'http'
  url: string
  headers?: Record<string, string>
}

/** SSE MCP server. */
export interface McpServerSse {
  type: 'sse'
  url: string
  headers?: Record<string, string>
}

/**
 * In-process "SDK" MCP server produced by `createSdkMcpServer()`. Lives
 * inside our process; its tools are called via JSON-RPC over the CLI's
 * control channel (subtype: `mcp_message`).
 *
 * `instance` is a `McpServer` from `@modelcontextprotocol/sdk`. We keep
 * the tool list as plain descriptors alongside so initialize payloads
 * and introspection don't have to walk the McpServer internals.
 */
export interface SdkMcpServer {
  type: 'sdk'
  name: string
  version?: string
  tools: SdkMcpTool[]
  /** Underlying MCP SDK server instance (wired to a Transport by McpHost). */
  instance?: import('@modelcontextprotocol/sdk/server/mcp.js').McpServer
}

export type McpServerConfig = McpServerStdio | McpServerHttp | McpServerSse | SdkMcpServer

/**
 * Extra context passed alongside a tool call's parsed input — mirrors the
 * MCP SDK's `RequestHandlerExtra` but trimmed to what our tool handlers
 * need. `signal` fires when the caller (cli.js control channel or an MCP
 * client) cancels the in-flight call; `sendNotification` lets a long-running
 * handler emit progress (see `sendProgress()` in create-sdk-mcp.ts).
 */
export interface SdkToolExtra {
  signal: AbortSignal
  progressToken?: string | number
  sendNotification: (notification: {
    method: string
    params?: Record<string, unknown>
  }) => Promise<void>
  /**
   * Raw `_meta` bag from the MCP request (`RequestHandlerExtra._meta`), when
   * present. cli.js stamps `_meta["claudecode/toolUseId"]` on EVERY MCP
   * `tools/call` it issues — this is the Claude-side source of the dispatching
   * tool_use id (ADR-033 M3), read via `extra.meta?.['claudecode/toolUseId']`.
   */
  meta?: Record<string, unknown>
}

/**
 * A tool registered on an in-process SDK MCP server. The schema is a record
 * of Zod validators (or any runtime with `.parse()`), matching the upstream
 * `tool()` helper's signature. `extra` is optional so existing one-arg
 * handlers (mermaid, mockup) keep compiling unchanged.
 */
export interface SdkMcpTool {
  name: string
  description: string
  inputSchema: Record<string, ZodLike>
  handler: (input: Record<string, unknown>, extra?: SdkToolExtra) => Promise<ToolResultContent>
  /**
   * Keep this tool in the model's prompt from the first turn instead of letting
   * Claude Code defer it behind its tool search (`_meta["anthropic/alwaysLoad"]`
   * on the `tools/list` entry). Left unset, cli.js decides.
   */
  alwaysLoad?: boolean
  /**
   * Let the handler see input keys the `inputSchema` does not declare. By default the shape is
   * validated as a stripping object, so an undeclared key never reaches the handler; the tool's
   * `tools/list` schema lists only the declared keys either way. For a handler that must answer
   * a removed parameter without advertising it.
   */
  passthrough?: boolean
}

/** Minimal Zod-shaped interface — we only need parsing and JSON schema conversion. */
export interface ZodLike {
  parse(input: unknown): unknown
  // Internal Zod def used for schema introspection
  _def?: unknown
  // Zod v4 exposes .isOptional()
  isOptional?(): boolean
  optional?(): ZodLike
  describe?(text: string): ZodLike
}

export interface ToolResultContent {
  content: Array<
    | { type: 'text'; text: string }
    | { type: 'image'; data: string; mimeType: string }
    | { type: string; [k: string]: unknown }
  >
  isError?: boolean
}

export type SettingSource = 'user' | 'project' | 'local'

/**
 * Permission rule update. Mirrors the upstream SDK's PermissionUpdate
 * discriminated union — kept verbatim so existing callers that cast to it
 * don't need rewrites.
 */
export type PermissionRuleValue = { toolName: string; ruleContent?: string }
export type PermissionBehavior = 'allow' | 'deny' | 'ask'
export type PermissionUpdateDestination =
  'userSettings' | 'projectSettings' | 'localSettings' | 'session' | 'cliArg'
export type PermissionUpdate =
  | {
      type: 'addRules'
      rules: PermissionRuleValue[]
      behavior: PermissionBehavior
      destination: PermissionUpdateDestination
    }
  | {
      type: 'replaceRules'
      rules: PermissionRuleValue[]
      behavior: PermissionBehavior
      destination: PermissionUpdateDestination
    }
  | {
      type: 'removeRules'
      rules: PermissionRuleValue[]
      behavior: PermissionBehavior
      destination: PermissionUpdateDestination
    }
  | { type: 'setMode'; mode: PermissionMode; destination: PermissionUpdateDestination }
  | {
      type: 'addDirectories'
      directories: string[]
      destination: PermissionUpdateDestination
    }
  | {
      type: 'removeDirectories'
      directories: string[]
      destination: PermissionUpdateDestination
    }

export interface QueryOptions {
  cwd?: string
  model?: string
  permissionMode?: PermissionMode
  systemPrompt?: SystemPrompt
  maxTurns?: number
  /** Tool-allowlist shape: array (possibly empty) or `'default'`. undefined = omit. */
  tools?: string[] | 'default'
  allowedTools?: string[]
  disallowedTools?: string[]
  thinking?: ThinkingConfig
  persistSession?: boolean
  abortController?: AbortController
  mcpServers?: Record<string, McpServerConfig>
  /**
   * Pass the non-sdk `mcpServers` to cli.js as a private file
   * (`--mcp-config <path>`, `mcp-config-file.ts`) instead of inline JSON on
   * argv, where a server's `env` / `headers` secrets would be readable by other
   * local users. The file is unlinked once cli.js answers `initialize`; its private directory
   * goes with the process.
   */
  mcpConfigFile?: boolean
  canUseTool?: CanUseTool
  /**
   * Called synchronously with every stream frame the child writes (assistant,
   * stream_event, user, system, …), in wire order, before it is queued for the
   * consumer — so a control request that follows a frame on the wire (an MCP
   * `tools/call` after the assistant frame that announced it) finds the frame
   * already seen. Must not throw; a throw is swallowed.
   */
  onInboundFrame?: (frame: Record<string, unknown>) => void
  settingSources?: SettingSource[]
  includePartialMessages?: boolean
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | string
  resume?: string
  stderr?: (chunk: Buffer) => void
  /**
   * Executable overrides. Default spawn target is the resolved Claude Code
   * binary (`locateBunClaude()`, ADR-082 §2). Callers can swap
   * in a different executable for tests or alternative runtimes.
   */
  pathToClaudeCodeExecutable?: string
  executable?: string
  executableArgs?: string[]
  /**
   * When true, `pathToClaudeCodeExecutable` is NOT injected as an argv entry
   * before `buildArgs(options)` — the executable is already self-contained
   * (Anthropic's native binary). When false/unset,
   * legacy Node-spawn behavior: `[executable, cliPath, ...buildArgs()]`.
   */
  standaloneExecutable?: boolean
  /**
   * Env overlay merged on top of process.env for the CLI child.
   * Historically used for `{ ELECTRON_RUN_AS_NODE: '1' }` under the old
   * Node-spawn pipeline; unnecessary with the standalone Bun binary.
   */
  env?: Record<string, string | undefined>
  /**
   * Extra CLI args as a flag-bag. Keys become `--<key>`; value `null` means
   * boolean flag, string means `--<key> <value>`. SDK-compatible shape.
   */
  extraArgs?: Record<string, string | null>
  /**
   * Sandbox config blob — merged into the `--settings` JSON at spawn time.
   * Shape is app-defined; cli.js reads it from the settings.sandbox key.
   */
  sandbox?: Record<string, unknown>
  /** Emit hook_event control requests to this handler. */
  includeHookEvents?: boolean
  /** Single agent name — forwarded as --agent. */
  agent?: string
  /** When true, skip permission prompts entirely (maps to --allow-dangerously-skip-permissions). */
  allowDangerouslySkipPermissions?: boolean
  /** Initial permission settings baked into the session (forwarded via initialize). */
  settings?: Record<string, unknown>
  /** Ring-buffer capacity for the wire log accessible via queryHandle.wireLog().
   *  Default 1000 entries. Each entry is tiny (sequence + timestamp + line
   *  reference), but stream_event deltas can arrive at 100+ per turn, so
   *  bump this only when a debug dump actually needs the history. */
  wireLogCapacity?: number
  /**
   * Send `reload_plugins` after the initialize response (default true). It is
   * what connects the MCP servers of settings-enabled plugins in a headless
   * session. False for a process that never runs a turn that could use them:
   * an init-only probe (model list, title), a control-only service process, a
   * tool-less one-shot. Otherwise it would connect those servers, or download
   * an enabled plugin missing from its cache, for nothing — in a probe, while
   * the process is being shut down.
   */
  reloadPlugins?: boolean

  // --- Initialize-payload fields (not CLI flags) --------------------------
  /** Hook callbacks, registered at initialize and fired via hook_callback. */
  hooks?: HooksConfig
  /** JSON schema for structured outputs. Forwarded via initialize. */
  jsonSchema?: unknown
  /** Appended to the subagent system prompt (not CLI flag). */
  appendSubagentSystemPrompt?: string
  /** Strip dynamic (per-user) sections from the system prompt. */
  excludeDynamicSections?: boolean
  /** Custom agent definitions for this session. */
  agents?: Record<string, unknown>
  /** Enable prompt suggestions. */
  promptSuggestions?: boolean
  /** Enable agent-progress summaries. */
  agentProgressSummaries?: boolean

  // --- Callbacks ---------------------------------------------------------
  /** MCP elicitation prompt handler. */
  onElicitation?: ElicitationCallback
  /** OAuth token refresh provider. */
  getOAuthToken?: GetOAuthTokenCallback
  /**
   * Handler for cli.js's generic `request_user_dialog` control_request.
   * When omitted we auto-respond `{ behavior: 'cancelled' }` so cli.js
   * doesn't hang on dialogs no consumer has wired up.
   */
  onUserDialog?: UserDialogCallback
  /**
   * Opt into cli.js's `auth_status` stream events. When true, the child
   * emits `{ type: 'auth_status', ... }` lines on auth-state changes
   * (authenticate start/finish, errors). Off by default — existing
   * consumers don't expect the extra line type.
   */
  enableAuthStatus?: boolean
  /**
   * Declare cli.js's `perTaskStopAffordance` initialize capability: this
   * consumer renders a per-task Stop wired to the `stop_task` control request,
   * so an `interrupt` on this (open-input) session ends only the turn and
   * spares running background agents and workflows. Absent, cli.js fails
   * closed: an interrupt also kills them. Bound for the process's life
   * (first-attached-client-wins); docs/protocol-cc/11-cancellation.md.
   */
  perTaskStopAffordance?: boolean
  /** Override the default child_process.spawn with a custom launcher. */
  spawnClaudeCodeProcess?: SpawnClaudeCodeProcess

  // --- Additional pass-through flags mirroring the upstream SDK ---
  additionalDirectories?: string[]
  assistant?: boolean
  betas?: string[]
  channels?: string[]
  continueConversation?: boolean
  debug?: boolean
  debugFile?: string
  fallbackModel?: string
  forkSession?: boolean
  maxBudgetUsd?: number
  permissionPromptToolName?: string
  plugins?: Array<{ type: 'local'; path: string }>
  resumeSessionAt?: string
  sessionId?: string
  sessionMirror?: boolean
  strictMcpConfig?: boolean
  taskBudget?: { total: number }
}

export interface QueryInput {
  prompt: string | AsyncIterable<SDKMessage>
  options?: QueryOptions
}

/** A `dictate` op. `pcm`: base64 16 kHz mono s16le, at most 64,000 bytes decoded. */
export type DictateRequest =
  | { op: 'start'; language?: string; max_seconds?: number }
  | { op: 'audio'; pcm: string }
  | { op: 'stop' }
  | { op: 'cancel' }

/**
 * cli.js's answer to every `dictate` op. `text` is the finalized transcript so
 * far, `interim` the words still forming; `done` once the capture ended (a
 * stop, a cancel, the `max_seconds` limit). `unavailable` carries `reason`:
 * `provider`, `nonessential_traffic`, `not_available_here`, `policy`,
 * `launcher_started`, `not_signed_in`, `started_by_session`, `not_started`,
 * `connection_failed`.
 */
export interface DictateReply {
  status: 'ok' | 'unavailable' | (string & {})
  reason?: string
  text: string
  interim?: string
  done?: boolean
}

/**
 * Async iterator over server messages, with control methods attached.
 * Matches the shape `for await (const msg of q) { ... }` + `q.interrupt()`.
 */
export interface QueryHandle extends AsyncIterable<SDKMessage> {
  /** Settles once the process is gone (its exit, or a spawn that failed). Never rejects. */
  readonly exited: Promise<void>
  // --- Turn / session control ---------------------------------------------
  interrupt(): Promise<unknown>
  /**
   * Send cli.js's `end_session` control subtype. Graceful counterpart to
   * `interrupt()` — the CLI main loop breaks out of its read loop after
   * draining pending output. Consumers should still observe the child
   * exit after calling this; don't assume the Promise resolution means
   * the subprocess is fully gone.
   */
  endSession(): Promise<unknown>
  setPermissionMode(mode: PermissionMode): Promise<unknown>
  setModel(model?: string): Promise<unknown>
  setMaxThinkingTokens(tokens: number | null): Promise<unknown>
  applyFlagSettings(settings: Record<string, unknown>): Promise<unknown>
  getSettings(): Promise<unknown>
  rewindFiles(userMessageId: string, opts?: { dryRun?: boolean }): Promise<unknown>
  /**
   * Take a queued user message back by the `uuid` its frame carried.
   * `cancelled: false` is an answer, not an error: cli.js does not hold it
   * (already folded into a turn or drained, being folded right now, or not
   * received yet) — docs/protocol-cc/07-control-outbound.md.
   */
  cancelAsyncMessage(messageUuid: string): Promise<{ cancelled: boolean }>
  seedReadState(path: string, mtime: number): Promise<unknown>
  enableRemoteControl(enabled: boolean, opts?: { name?: string }): Promise<unknown>
  generateSessionTitle(
    description: string,
    opts?: { persist?: boolean }
  ): Promise<{ title?: string } | unknown>
  askSideQuestion(question: string): Promise<string | null>
  launchUltrareview(args: unknown, opts?: { confirm?: boolean }): Promise<unknown>
  stopTask(taskId: string): Promise<unknown>
  /**
   * Move the foreground task started by this tool_use to the background.
   * `backgrounded: false` is an answer, not an error: cli.js has no running
   * foreground task with that id (not registered yet, already backgrounded,
   * or finished).
   */
  backgroundTask(toolUseId: string): Promise<{ backgrounded: boolean }>
  /**
   * One `dictate` control request (cli.js's own cloud dictation; ClaudeUI's
   * patch opens its gate, ADR-127; docs/protocol-cc/07-control-outbound.md).
   * Rejects with a `ControlRequestError` whose `code` is `unsupported_request`
   * on a binary without the patch.
   */
  dictate(request: DictateRequest, timeoutMs: number): Promise<DictateReply>
  getUsage(): Promise<Record<string, unknown>>
  getContextUsage(opts?: { detail?: 'summary' | 'full' }): Promise<Record<string, unknown>>
  /**
   * Set variables in cli.js's own `process.env` through the stdin frame
   * `update_environment_variables` (docs/protocol-cc/06 §6.7), and wait for
   * cli.js's `control_response`. cli.js applies only an allowlist
   * (`CLAUDE_CODE_OAUTH_TOKEN`, `CLAUDE_CODE_SESSION_ACCESS_TOKEN`) and drops
   * every other key. Resolves `false` rather than rejecting when the frame is
   * refused, times out, or cannot be written; the failure is logged.
   */
  updateEnvironmentVariables(variables: Record<string, string>): Promise<boolean>

  // --- MCP servers --------------------------------------------------------
  mcpServerStatus(): Promise<unknown[]>
  toggleMcpServer(serverName: string, enabled: boolean): Promise<unknown>
  reconnectMcpServer(serverName: string): Promise<unknown>
  setMcpServers(servers: Record<string, McpServerConfig>): Promise<unknown>
  enableChannel(serverName: string): Promise<unknown>
  mcpAuthenticate(serverName: string): Promise<unknown>
  mcpClearAuth(serverName: string): Promise<unknown>
  mcpSubmitOAuthCallbackUrl(serverName: string, callbackUrl: string): Promise<unknown>

  // --- Claude OAuth -------------------------------------------------------
  claudeAuthenticate(loginWithClaudeAi: boolean): Promise<unknown>
  claudeOAuthCallback(authorizationCode: string, state: string): Promise<unknown>
  claudeOAuthWaitForCompletion(): Promise<unknown>

  // --- Plugins ------------------------------------------------------------
  reloadPlugins(): Promise<unknown>

  // --- Initialization accessors (cached from initialize response) ---------
  /** Full initialize response (models, commands, agents, skills, plugins, ...). */
  initializationResult(): Promise<Record<string, unknown>>
  supportedModels(): Promise<unknown[]>
  supportedCommands(): Promise<unknown[]>
  supportedAgents(): Promise<unknown[]>

  // --- Diagnostics --------------------------------------------------------
  /** Snapshot of every ndjson line that's crossed the stdio pipe for this
   *  query. Shallow copy — safe to mutate. Ring-buffered (see
   *  `wireLogCapacity`), so very long sessions only retain the tail. */
  wireLog(): WireEntry[]
}
