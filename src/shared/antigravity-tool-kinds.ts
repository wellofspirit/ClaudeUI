/**
 * Antigravity's (`agy`) tool name -> kind, for RENDERING only: the renderer's
 * `AntigravityEngineToolMap.kindOf` is this function. Names from agy 1.5.22 over ACP and
 * its headless tool list (protocol findings).
 *
 * Not a permission input, unlike pi's `piToolKind`: the approval hook's ladder adapter
 * (ADR-126) maps agy's tools itself and must never import this module, so a rendering change
 * here can never move a permission.
 */
import { hostedToolKind } from './hosted-tools'
import { hostedMcpKind, type ToolKind } from './tool-kinds'

export function antigravityToolKind(toolName: string): ToolKind {
  // Real `mcp__*` names resolve engine-independently first (agy spells its own `mcp_<server>_<tool>`).
  const hosted = hostedMcpKind(toolName) ?? hostedToolKind(toolName, 'agy')
  if (hosted !== null) return hosted
  if (toolName.startsWith('mcp_')) return 'mcp'
  if (toolName.startsWith('browser_')) return 'web'

  switch (toolName) {
    case 'read_file':
    case 'view_file':
      return 'fileRead'
    case 'write_file':
    case 'write_to_file':
      return 'fileWrite'
    case 'edit_file':
    case 'replace_file_content':
    case 'multi_replace_file_content':
    case 'sed_file':
      return 'fileEdit'
    case 'run_command':
      return 'command'
    case 'grep_search':
    case 'find_by_name':
    case 'list_dir':
      return 'search'
    // agy's todo list: `{steps: [{status, title}]}`.
    case 'update_steps':
      return 'todo'
    case 'invoke_subagent':
      return 'task'
    // A field list: the message and its recipient; a background task's action; the
    // subagent, scheduling and workflow tools (shapes uncaptured: every shown input key).
    case 'send_message':
    case 'manage_task':
    case 'define_subagent':
    case 'manage_subagents':
    case 'schedule':
    case 'run_workflow':
    case 'swarm':
      return 'detail'
    case 'read_url_content':
    case 'search_web':
    case 'open_browser_url':
      return 'web'
    case 'ask_question':
      return 'question'
    default:
      return 'unknown'
  }
}
