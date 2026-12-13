/**
 * Local SDK layer — drop-in replacement for the parts of
 * `@anthropic-ai/claude-agent-sdk` that ClaudeUI uses.
 *
 * Drives the Claude Code binary the harness resolver picks (ClaudeUI's
 * managed copy, ADR-127, or a System install) over stream-json, so we ship
 * one dependency fewer and follow cli.js's wire without waiting for upstream
 * SDK releases.
 */
export { query } from './query'
export { createSdkMcpServer, tool, sendProgress } from './create-sdk-mcp'
export { locateBunClaude, locateCliJs } from './locate'
export { readHarnessInfo, harnessHasPatch, getCliVersion } from './harness'
export type { HarnessInfo } from './harness'
export type {
  SDKMessage,
  AssistantMessage,
  UserMessage,
  StreamEventMessage,
  SystemMessage,
  ResultMessage,
  ToolProgressMessage,
  RateLimitEventMessage,
  BashOutputMessage,
  AuthStatusMessage,
  CommandLifecycleMessage,
  ControlRequestMessage,
  ControlResponseMessage,
  ControlCancelRequestMessage,
  UnknownSDKMessage,
  PermissionMode,
  CanUseTool,
  CanUseToolContext,
  CanUseToolResult,
  QueryOptions,
  QueryInput,
  QueryHandle,
  McpServerConfig,
  McpServerStdio,
  McpServerHttp,
  McpServerSse,
  SdkMcpServer,
  SdkMcpTool,
  SdkToolExtra,
  ToolResultContent,
  SettingSource,
  SystemPrompt,
  ThinkingConfig,
  PermissionUpdate,
  PermissionRuleValue,
  PermissionBehavior,
  PermissionUpdateDestination,
  WireDirection,
  WireEntry
} from './types'
