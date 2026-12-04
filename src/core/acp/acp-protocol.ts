/**
 * Hand-written wire types for the Agent Client Protocol v1 (ACP): only the subset ClaudeUI speaks.
 *
 * Source: the ACP schema at tag `schema-v1.35.0` (`schema/v1/schema.json`; fields that exist only
 * in `schema/v1/schema.unstable.json` are marked "unstable ACP"), checked against live
 * `agy acp` 1.5.22 frames. Fields agy sends outside the spec are typed optional and marked
 * `agy extension`.
 *
 * Lenient by design. These types name the fields ClaudeUI reads or writes, nothing more: frames
 * are never validated or stripped at runtime, so unknown keys pass through untouched, and a field
 * the schema calls required can still be missing from a misbehaving agent (read defensively where
 * it matters). Fields the schema allows to be null are typed `T | null`. agy's snake_case
 * duplicates of capability keys (`load_session`, `session_capabilities`) are deliberately untyped.
 *
 * The method-name, error-code and session-update-kind constants are the only runtime code here.
 */

/** `_meta`: the extension point every ACP object carries. */
export type AcpMeta = Record<string, unknown>

/** JSON-RPC request id. ClaudeUI's own are numbers; agy's are strings ("1", "2", …). */
export type AcpRequestId = number | string | null

/** The ACP major version ClaudeUI speaks. */
export const ACP_PROTOCOL_VERSION = 1

// ---------------------------------------------------------------------------
// Methods
// ---------------------------------------------------------------------------

/** Client → agent. */
export const ACP_AGENT_METHODS = {
  initialize: 'initialize',
  authenticate: 'authenticate',
  logout: 'logout',
  sessionNew: 'session/new',
  sessionLoad: 'session/load',
  sessionResume: 'session/resume',
  sessionList: 'session/list',
  sessionClose: 'session/close',
  sessionPrompt: 'session/prompt',
  /** A notification, not a request. */
  sessionCancel: 'session/cancel',
  sessionSetMode: 'session/set_mode',
  sessionSetConfigOption: 'session/set_config_option'
} as const

/**
 * Agent → client. `fs/*` and `terminal/*` are listed for completeness only: ClaudeUI advertises
 * neither capability, so an agent that calls them anyway gets "method not found".
 */
export const ACP_CLIENT_METHODS = {
  /** A notification. */
  sessionUpdate: 'session/update',
  sessionRequestPermission: 'session/request_permission',
  elicitationCreate: 'elicitation/create',
  /** A notification. */
  elicitationComplete: 'elicitation/complete',
  fsReadTextFile: 'fs/read_text_file',
  fsWriteTextFile: 'fs/write_text_file',
  terminalCreate: 'terminal/create',
  terminalOutput: 'terminal/output',
  terminalRelease: 'terminal/release',
  terminalWaitForExit: 'terminal/wait_for_exit',
  terminalKill: 'terminal/kill'
} as const

/** Either direction. */
export const ACP_PROTOCOL_METHODS = {
  /** A notification: `{requestId}` of a request the sender no longer wants answered. */
  cancelRequest: '$/cancel_request'
} as const

// ---------------------------------------------------------------------------
// JSON-RPC envelope and errors
// ---------------------------------------------------------------------------

export interface AcpRpcErrorShape {
  code: number
  message: string
  data?: unknown
}

export interface AcpJsonRpcRequest {
  jsonrpc: '2.0'
  id: AcpRequestId
  method: string
  params?: unknown
}

export interface AcpJsonRpcNotification {
  jsonrpc: '2.0'
  method: string
  params?: unknown
}

export interface AcpJsonRpcResponse {
  jsonrpc: '2.0'
  id: AcpRequestId
  result?: unknown
  error?: AcpRpcErrorShape
}

export const ACP_ERROR_CODES = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
  authRequired: -32000,
  resourceNotFound: -32002,
  /** The answer to a `$/cancel_request` when there is no natural "cancelled" result. */
  requestCancelled: -32800
} as const

// ---------------------------------------------------------------------------
// Initialization and auth
// ---------------------------------------------------------------------------

export interface AcpImplementation {
  name: string
  title?: string | null
  /** Required by the schema; ClaudeUI omits it when it has no version to report. */
  version?: string
  _meta?: AcpMeta | null
}

/** A capability whose presence is the whole signal (`{}`). */
export interface AcpEmptyCapability {
  _meta?: AcpMeta | null
}

export interface AcpFileSystemCapabilities {
  readTextFile?: boolean
  writeTextFile?: boolean
  _meta?: AcpMeta | null
}

export interface AcpElicitationCapabilities {
  form?: AcpEmptyCapability | null
  url?: AcpEmptyCapability | null
  _meta?: AcpMeta | null
}

export interface AcpClientCapabilities {
  fs?: AcpFileSystemCapabilities
  terminal?: boolean
  auth?: { terminal?: boolean; _meta?: AcpMeta | null }
  elicitation?: AcpElicitationCapabilities | null
  _meta?: AcpMeta | null
}

export interface AcpPromptCapabilities {
  image?: boolean
  audio?: boolean
  embeddedContext?: boolean
  _meta?: AcpMeta | null
}

export interface AcpMcpCapabilities {
  http?: boolean
  sse?: boolean
  _meta?: AcpMeta | null
}

export interface AcpSessionCapabilities {
  list?: AcpEmptyCapability | null
  /** agy extension: the spec signals load support with `agentCapabilities.loadSession`. */
  load?: AcpEmptyCapability | null
  resume?: AcpEmptyCapability | null
  close?: AcpEmptyCapability | null
  additionalDirectories?: AcpEmptyCapability | null
  delete?: AcpEmptyCapability | null
  /** unstable ACP */
  fork?: AcpEmptyCapability | null
  _meta?: AcpMeta | null
}

export interface AcpAgentCapabilities {
  loadSession?: boolean
  promptCapabilities?: AcpPromptCapabilities
  mcpCapabilities?: AcpMcpCapabilities
  sessionCapabilities?: AcpSessionCapabilities
  auth?: { logout?: AcpEmptyCapability | null; _meta?: AcpMeta | null }
  _meta?: AcpMeta | null
}

/**
 * One sign-in method. The schema's two variants are flattened: an agent-handled method has no
 * `type`; a terminal login has `type: 'terminal'` and may carry `args`/`env`.
 */
export interface AcpAuthMethod {
  id: string
  name: string
  description?: string | null
  type?: string
  args?: string[]
  env?: Record<string, string>
  _meta?: AcpMeta | null
}

export interface AcpInitializeRequest {
  protocolVersion: number
  clientCapabilities?: AcpClientCapabilities
  clientInfo?: AcpImplementation | null
  _meta?: AcpMeta | null
}

export interface AcpInitializeResponse {
  protocolVersion: number
  agentCapabilities?: AcpAgentCapabilities
  authMethods?: AcpAuthMethod[]
  agentInfo?: AcpImplementation | null
  _meta?: AcpMeta | null
}

export interface AcpAuthenticateRequest {
  methodId: string
  _meta?: AcpMeta | null
}

export interface AcpAuthenticateResponse {
  _meta?: AcpMeta | null
}

export interface AcpLogoutRequest {
  _meta?: AcpMeta | null
}

export interface AcpLogoutResponse {
  _meta?: AcpMeta | null
}

// ---------------------------------------------------------------------------
// Session setup
// ---------------------------------------------------------------------------

export interface AcpEnvVariable {
  name: string
  value: string
  _meta?: AcpMeta | null
}

export interface AcpHttpHeader {
  name: string
  value: string
  _meta?: AcpMeta | null
}

export interface AcpMcpServerStdio {
  /** A stdio server has no `type` on the wire (typed `never` so `type` narrows the union). */
  type?: never
  name: string
  command: string
  args: string[]
  env: AcpEnvVariable[]
  _meta?: AcpMeta | null
}

export interface AcpMcpServerHttp {
  type: 'http'
  name: string
  url: string
  headers: AcpHttpHeader[]
  _meta?: AcpMeta | null
}

export interface AcpMcpServerSse {
  type: 'sse'
  name: string
  url: string
  headers: AcpHttpHeader[]
  _meta?: AcpMeta | null
}

export type AcpMcpServer = AcpMcpServerStdio | AcpMcpServerHttp | AcpMcpServerSse

export interface AcpSessionMode {
  id: string
  name: string
  description?: string | null
  _meta?: AcpMeta | null
}

export interface AcpSessionModeState {
  currentModeId: string
  availableModes: AcpSessionMode[]
  _meta?: AcpMeta | null
}

/** Known categories; any other string is allowed (`(string & {})` keeps the literals visible). */
export type AcpSessionConfigOptionCategory =
  'mode' | 'model' | 'model_config' | 'thought_level' | (string & {})

export interface AcpSessionConfigSelectOption {
  value: string
  name: string
  description?: string | null
  _meta?: AcpMeta | null
}

export interface AcpSessionConfigSelectGroup {
  group: string
  name: string
  options: AcpSessionConfigSelectOption[]
  _meta?: AcpMeta | null
}

interface AcpSessionConfigOptionBase {
  id: string
  name: string
  description?: string | null
  category?: AcpSessionConfigOptionCategory | null
  _meta?: AcpMeta | null
}

export interface AcpSessionConfigSelect extends AcpSessionConfigOptionBase {
  type: 'select'
  currentValue: string
  /** Flat, or grouped (each group carries its own `options`). */
  options: AcpSessionConfigSelectOption[] | AcpSessionConfigSelectGroup[]
}

export interface AcpSessionConfigBoolean extends AcpSessionConfigOptionBase {
  type: 'boolean'
  currentValue: boolean
}

/** A config option. Readers must tolerate a `type` outside this union (skip the option). */
export type AcpSessionConfigOption = AcpSessionConfigSelect | AcpSessionConfigBoolean

/** agy extension: the legacy unstable-ACP model picker (model × effort flattened into one id). */
export interface AcpLegacyModelInfo {
  modelId: string
  name: string
  description?: string | null
  _meta?: AcpMeta | null
}

/** agy extension: see {@link AcpLegacyModelInfo}. */
export interface AcpLegacySessionModelState {
  availableModels: AcpLegacyModelInfo[]
  currentModelId: string
  _meta?: AcpMeta | null
}

export interface AcpNewSessionRequest {
  cwd: string
  additionalDirectories?: string[]
  mcpServers: AcpMcpServer[]
  _meta?: AcpMeta | null
}

export interface AcpLoadSessionRequest extends AcpNewSessionRequest {
  sessionId: string
}

export interface AcpResumeSessionRequest {
  sessionId: string
  cwd: string
  additionalDirectories?: string[]
  mcpServers?: AcpMcpServer[]
  _meta?: AcpMeta | null
}

/** What `session/new`, `session/load` and `session/resume` answer with (new adds `sessionId`). */
export interface AcpSessionStateResponse {
  modes?: AcpSessionModeState | null
  configOptions?: AcpSessionConfigOption[] | null
  /** agy extension */
  models?: AcpLegacySessionModelState | null
  _meta?: AcpMeta | null
}

export interface AcpNewSessionResponse extends AcpSessionStateResponse {
  sessionId: string
}

export type AcpLoadSessionResponse = AcpSessionStateResponse
export type AcpResumeSessionResponse = AcpSessionStateResponse

export interface AcpListSessionsRequest {
  cwd?: string | null
  cursor?: string | null
  _meta?: AcpMeta | null
}

export interface AcpSessionInfo {
  sessionId: string
  cwd: string
  additionalDirectories?: string[]
  title?: string | null
  updatedAt?: string | null
  _meta?: AcpMeta | null
}

export interface AcpListSessionsResponse {
  sessions: AcpSessionInfo[]
  nextCursor?: string | null
  _meta?: AcpMeta | null
}

export interface AcpCloseSessionRequest {
  sessionId: string
  _meta?: AcpMeta | null
}

export interface AcpCloseSessionResponse {
  _meta?: AcpMeta | null
}

export interface AcpSetSessionModeRequest {
  sessionId: string
  modeId: string
  _meta?: AcpMeta | null
}

export interface AcpSetSessionModeResponse {
  _meta?: AcpMeta | null
}

/** A select takes a value id; a boolean option says `type: 'boolean'` alongside its value. */
export type AcpSetSessionConfigOptionRequest = {
  sessionId: string
  configId: string
  _meta?: AcpMeta | null
} & ({ type?: never; value: string } | { type: 'boolean'; value: boolean })

export interface AcpSetSessionConfigOptionResponse {
  configOptions: AcpSessionConfigOption[]
  _meta?: AcpMeta | null
}

// ---------------------------------------------------------------------------
// Content
// ---------------------------------------------------------------------------

export type AcpRole = 'assistant' | 'user'

export interface AcpAnnotations {
  audience?: AcpRole[] | null
  lastModified?: string | null
  priority?: number | null
  _meta?: AcpMeta | null
}

export interface AcpTextContent {
  type: 'text'
  text: string
  annotations?: AcpAnnotations | null
  _meta?: AcpMeta | null
}

export interface AcpImageContent {
  type: 'image'
  /** base64 */
  data: string
  mimeType: string
  uri?: string | null
  annotations?: AcpAnnotations | null
  _meta?: AcpMeta | null
}

export interface AcpAudioContent {
  type: 'audio'
  /** base64 */
  data: string
  mimeType: string
  annotations?: AcpAnnotations | null
  _meta?: AcpMeta | null
}

export interface AcpResourceLink {
  type: 'resource_link'
  uri: string
  name: string
  title?: string | null
  description?: string | null
  mimeType?: string | null
  size?: number | null
  annotations?: AcpAnnotations | null
  _meta?: AcpMeta | null
}

export interface AcpTextResourceContents {
  uri: string
  text: string
  mimeType?: string | null
  _meta?: AcpMeta | null
}

export interface AcpBlobResourceContents {
  uri: string
  /** base64 */
  blob: string
  mimeType?: string | null
  _meta?: AcpMeta | null
}

export interface AcpEmbeddedResource {
  type: 'resource'
  resource: AcpTextResourceContents | AcpBlobResourceContents
  annotations?: AcpAnnotations | null
  _meta?: AcpMeta | null
}

export type AcpContentBlock =
  AcpTextContent | AcpImageContent | AcpAudioContent | AcpResourceLink | AcpEmbeddedResource

// ---------------------------------------------------------------------------
// Prompt turn
// ---------------------------------------------------------------------------

export interface AcpPromptRequest {
  sessionId: string
  prompt: AcpContentBlock[]
  _meta?: AcpMeta | null
}

export type AcpStopReason =
  'end_turn' | 'max_tokens' | 'max_turn_requests' | 'refusal' | 'cancelled'

/** unstable ACP: per-turn token usage on the prompt response. */
export interface AcpUsage {
  inputTokens: number
  outputTokens: number
  totalTokens: number
  thoughtTokens?: number | null
  cachedReadTokens?: number | null
  cachedWriteTokens?: number | null
  _meta?: AcpMeta | null
}

export interface AcpPromptResponse {
  stopReason: AcpStopReason
  /** unstable ACP. agy sends it on every turn except one cancelled while the model streams. */
  usage?: AcpUsage | null
  _meta?: AcpMeta | null
}

export interface AcpCancelNotification {
  sessionId: string
  _meta?: AcpMeta | null
}

export interface AcpCancelRequestNotification {
  requestId: AcpRequestId
  _meta?: AcpMeta | null
}

// ---------------------------------------------------------------------------
// Tool calls
// ---------------------------------------------------------------------------

export type AcpToolKind =
  | 'read'
  | 'edit'
  | 'delete'
  | 'move'
  | 'search'
  | 'execute'
  | 'think'
  | 'fetch'
  | 'switch_mode'
  | 'other'

export type AcpToolCallStatus = 'pending' | 'in_progress' | 'completed' | 'failed'

export interface AcpToolCallContentBlock {
  type: 'content'
  content: AcpContentBlock
  _meta?: AcpMeta | null
}

export interface AcpToolCallDiff {
  type: 'diff'
  path: string
  /** Absent for a new file. */
  oldText?: string | null
  newText: string
  _meta?: AcpMeta | null
}

export interface AcpToolCallTerminal {
  type: 'terminal'
  terminalId: string
  _meta?: AcpMeta | null
}

export type AcpToolCallContent = AcpToolCallContentBlock | AcpToolCallDiff | AcpToolCallTerminal

export interface AcpToolCallLocation {
  path: string
  line?: number | null
  _meta?: AcpMeta | null
}

/** A tool call delta: every field but the id may be absent (absent = unchanged). */
export interface AcpToolCallUpdate {
  toolCallId: string
  title?: string | null
  /** The tool's own name (in the spec since schema v1.35.0; agy fills it). */
  name?: string | null
  kind?: AcpToolKind | null
  status?: AcpToolCallStatus | null
  content?: AcpToolCallContent[] | null
  locations?: AcpToolCallLocation[] | null
  rawInput?: unknown
  rawOutput?: unknown
  /** agy extension: a duplicate of `rawInput`. */
  args?: unknown
  _meta?: AcpMeta | null
}

/** A new tool call. agy announces gated calls `in_progress` before asking (off-spec). */
export interface AcpToolCall extends AcpToolCallUpdate {
  title: string
}

// ---------------------------------------------------------------------------
// Session updates (`session/update` notification)
// ---------------------------------------------------------------------------

export interface AcpContentChunk {
  content: AcpContentBlock
  messageId?: string | null
  _meta?: AcpMeta | null
}

export interface AcpPlanEntry {
  content: string
  priority: 'high' | 'medium' | 'low'
  status: 'pending' | 'in_progress' | 'completed'
  _meta?: AcpMeta | null
}

export interface AcpPlan {
  entries: AcpPlanEntry[]
  _meta?: AcpMeta | null
}

export interface AcpAvailableCommand {
  name: string
  description: string
  input?: { hint: string; _meta?: AcpMeta | null } | null
  _meta?: AcpMeta | null
}

export interface AcpAvailableCommandsUpdate {
  availableCommands: AcpAvailableCommand[]
  _meta?: AcpMeta | null
}

export interface AcpCurrentModeUpdate {
  currentModeId: string
  _meta?: AcpMeta | null
}

export interface AcpConfigOptionUpdate {
  configOptions: AcpSessionConfigOption[]
  _meta?: AcpMeta | null
}

export interface AcpSessionInfoUpdate {
  title?: string | null
  updatedAt?: string | null
  _meta?: AcpMeta | null
}

export interface AcpCost {
  amount: number
  currency: string
  _meta?: AcpMeta | null
}

/** The context window: `used` of `size` tokens (agy: after each model call). */
export interface AcpUsageUpdate {
  used: number
  size: number
  cost?: AcpCost | null
  _meta?: AcpMeta | null
}

/** A session-update variant: its payload plus the `sessionUpdate` discriminator. */
export type AcpSessionUpdateOf<K extends string, P> = P & { sessionUpdate: K }

export type AcpKnownSessionUpdate =
  | AcpSessionUpdateOf<'user_message_chunk', AcpContentChunk>
  | AcpSessionUpdateOf<'agent_message_chunk', AcpContentChunk>
  | AcpSessionUpdateOf<'agent_thought_chunk', AcpContentChunk>
  | AcpSessionUpdateOf<'tool_call', AcpToolCall>
  | AcpSessionUpdateOf<'tool_call_update', AcpToolCallUpdate>
  | AcpSessionUpdateOf<'plan', AcpPlan>
  | AcpSessionUpdateOf<'available_commands_update', AcpAvailableCommandsUpdate>
  | AcpSessionUpdateOf<'current_mode_update', AcpCurrentModeUpdate>
  | AcpSessionUpdateOf<'config_option_update', AcpConfigOptionUpdate>
  | AcpSessionUpdateOf<'session_info_update', AcpSessionInfoUpdate>
  | AcpSessionUpdateOf<'usage_update', AcpUsageUpdate>

export type AcpSessionUpdateKind = AcpKnownSessionUpdate['sessionUpdate']

/** A kind ClaudeUI does not model yet (the spec has more, and agents add their own). */
export interface AcpUnknownSessionUpdate {
  sessionUpdate: string
  [key: string]: unknown
}

/**
 * Narrow with {@link isKnownSessionUpdate} first: the catch-all's `string` discriminator keeps it
 * in every `switch` branch otherwise.
 */
export type AcpSessionUpdate = AcpKnownSessionUpdate | AcpUnknownSessionUpdate

export interface AcpSessionNotification {
  sessionId: string
  update: AcpSessionUpdate
  _meta?: AcpMeta | null
}

/** Typed as a record so adding a kind to the union without listing it here fails to compile. */
const KNOWN_SESSION_UPDATE_KINDS: Record<AcpSessionUpdateKind, true> = {
  user_message_chunk: true,
  agent_message_chunk: true,
  agent_thought_chunk: true,
  tool_call: true,
  tool_call_update: true,
  plan: true,
  available_commands_update: true,
  current_mode_update: true,
  config_option_update: true,
  session_info_update: true,
  usage_update: true
}

export function isKnownSessionUpdate(update: AcpSessionUpdate): update is AcpKnownSessionUpdate {
  return Object.hasOwn(KNOWN_SESSION_UPDATE_KINDS, update.sessionUpdate)
}

// ---------------------------------------------------------------------------
// Permission requests (`session/request_permission`)
// ---------------------------------------------------------------------------

/** agy offers only `allow_once` ("allow") and `reject_once` ("deny"). */
export type AcpPermissionOptionKind =
  'allow_once' | 'allow_always' | 'reject_once' | 'reject_always'

export interface AcpPermissionOption {
  optionId: string
  name: string
  kind: AcpPermissionOptionKind
  _meta?: AcpMeta | null
}

export interface AcpRequestPermissionRequest {
  sessionId: string
  /** agy sends the full call (`rawInput`, diffs) and adds `sessionUpdate: 'tool_call'` to it. */
  toolCall: AcpToolCallUpdate & { sessionUpdate?: string }
  options: AcpPermissionOption[]
  _meta?: AcpMeta | null
}

export type AcpRequestPermissionOutcome =
  { outcome: 'cancelled' } | { outcome: 'selected'; optionId: string; _meta?: AcpMeta | null }

export interface AcpRequestPermissionResponse {
  outcome: AcpRequestPermissionOutcome
  _meta?: AcpMeta | null
}

// ---------------------------------------------------------------------------
// Elicitation (`elicitation/create`, `elicitation/complete`)
// ---------------------------------------------------------------------------

/**
 * One form field: a restricted JSON Schema (`string` with `enum`/`oneOf`/`format`, `number`,
 * `integer`, `boolean`, or `array` multi-select). Only the common keys are named.
 */
export interface AcpElicitationPropertySchema {
  type: string
  title?: string | null
  description?: string | null
  default?: unknown
  [key: string]: unknown
}

export interface AcpElicitationSchema {
  type?: 'object'
  title?: string | null
  description?: string | null
  properties?: Record<string, AcpElicitationPropertySchema>
  required?: string[] | null
  _meta?: AcpMeta | null
}

/** Scope: a session (optionally one tool call in it), or a single in-flight request. */
interface AcpElicitationScope {
  sessionId?: string
  toolCallId?: string | null
  requestId?: AcpRequestId
}

export interface AcpCreateElicitationFormRequest extends AcpElicitationScope {
  mode: 'form'
  message: string
  requestedSchema: AcpElicitationSchema
  _meta?: AcpMeta | null
}

export interface AcpCreateElicitationUrlRequest extends AcpElicitationScope {
  mode: 'url'
  message: string
  elicitationId: string
  url: string
  _meta?: AcpMeta | null
}

export type AcpCreateElicitationRequest =
  AcpCreateElicitationFormRequest | AcpCreateElicitationUrlRequest

export type AcpElicitationContentValue = string | number | boolean | string[]

export type AcpCreateElicitationResponse = (
  | { action: 'accept'; content?: Record<string, AcpElicitationContentValue> | null }
  | { action: 'decline' }
  | { action: 'cancel' }
) & { _meta?: AcpMeta | null }

/** The agent's word that a URL-mode elicitation finished out of band. */
export interface AcpCompleteElicitationNotification {
  elicitationId: string
  _meta?: AcpMeta | null
}
