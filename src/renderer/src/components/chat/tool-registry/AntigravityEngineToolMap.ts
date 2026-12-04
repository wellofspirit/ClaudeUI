/**
 * Antigravity (`agy`) engine tool map: agy's tool names to kinds and its PascalCase arguments to
 * the neutral `ToolView` (agy 1.5.22 over ACP: `read_file {Path}`, `write_file {Path, Content,
 * Overwrite}`, `edit_file {Path, Target, Replacement}`, `run_command {CommandLine, …}`,
 * `update_steps {steps: [{status, title}]}`, `invoke_subagent {Prompt, Role, TypeName}`,
 * `send_message {Message, Recipient}`, `mcp_<server>_<tool>`). Lowercase spellings are read too.
 *
 * `kindOf` is `antigravityToolKind` (`src/shared/antigravity-tool-kinds.ts`), for rendering only:
 * the approval hook (ADR-126) maps agy's tools itself.
 *
 * agy adds a `toolSummary` to every call's arguments (a one-line description). It stays on the
 * block's input; the views below leave it out of what they show.
 */
import type { EngineToolMap, ToolKind, ToolView } from '../../../../../shared/tool-kinds'
import { antigravityToolKind } from '../../../../../shared/antigravity-tool-kinds'
import { firstPartyDisplayName, hostedToolView } from '../../../../../shared/hosted-tools'
import type { AskUserQuestion, ContentBlock } from '../../../../../shared/types'

type ToolResultBlock = Extract<ContentBlock, { type: 'tool_result' }>

const HIDDEN_TOOLS: ReadonlySet<string> = new Set()

/** The first of `keys` the input carries, as a string ('' when none). */
function field(inp: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const value = inp[key]
    if (value !== undefined && value !== null && value !== '') return String(value)
  }
  return ''
}

/** The input as shown: without agy's injected `toolSummary`. */
function shown(inp: Record<string, unknown>): Record<string, unknown> {
  if (!('toolSummary' in inp)) return inp
  const { toolSummary: _summary, ...rest } = inp
  return rest
}

/** agy's step statuses in the todo vocabulary (`done` is agy's `completed`). */
function stepStatus(status: unknown): string {
  const value = status == null ? 'pending' : String(status)
  return value === 'done' ? 'completed' : value
}

/** agy prefixes a command's output with "Command exited with code N". */
function exitCodeOf(output: string | undefined): number | undefined {
  const match = output?.match(/Command exited with code (-?\d+)/)
  return match ? Number(match[1]) : undefined
}

function questionsOf(inp: Record<string, unknown>): AskUserQuestion[] {
  const list = Array.isArray(inp.questions)
    ? inp.questions
    : Array.isArray(inp.Questions)
      ? inp.Questions
      : [inp]
  return (list as Record<string, unknown>[])
    .map((q) => {
      const rawOptions = Array.isArray(q.options)
        ? q.options
        : Array.isArray(q.Options)
          ? q.Options
          : []
      return {
        question: field(q, 'question', 'Question'),
        header: field(q, 'header', 'Header'),
        options: (rawOptions as unknown[]).map((o) =>
          typeof o === 'object' && o !== null
            ? {
                label: field(o as Record<string, unknown>, 'label', 'Label'),
                description: field(o as Record<string, unknown>, 'description', 'Description')
              }
            : { label: String(o), description: '' }
        ),
        multiSelect: !!(q.multiSelect ?? q.MultiSelect)
      }
    })
    .filter((q) => q.question !== '')
}

function antigravityNormalize(
  kind: ToolKind,
  input: Record<string, unknown> | undefined,
  result?: ToolResultBlock,
  toolName?: string
): ToolView {
  const inp = input ?? {}

  // ClaudeUI's own card kinds (diagram, mockup) read the same on every engine.
  const hosted = hostedToolView(kind, inp, result, toolName)
  if (hosted) return hosted

  switch (kind) {
    case 'command': {
      const exitCode = exitCodeOf(result?.toolResult)
      return {
        kind: 'command',
        command: field(inp, 'CommandLine', 'command'),
        output: result?.toolResult,
        ...(exitCode !== undefined ? { exitCode } : {})
      }
    }

    case 'fileRead':
      return {
        kind: 'fileRead',
        path: field(inp, 'Path', 'AbsolutePath', 'path'),
        content: result?.toolResult ?? ''
      }

    case 'fileWrite':
      return {
        kind: 'fileWrite',
        path: field(inp, 'Path', 'TargetFile', 'path'),
        content: field(inp, 'Content', 'CodeContent', 'content')
      }

    case 'fileEdit': {
      // One Target → Replacement pair draws as before/after; a multi-hunk edit has none, and
      // the result's per-hunk diffs (from agy's `diff` content) draw it instead.
      const before = field(inp, 'Target', 'TargetContent', 'oldText')
      const after = field(inp, 'Replacement', 'ReplacementContent', 'newText')
      const fileDiffs = result?.fileDiffs
      return {
        kind: 'fileEdit',
        path: field(inp, 'Path', 'TargetFile', 'path'),
        before,
        after,
        ...(!before && !after && fileDiffs && fileDiffs.length > 0 ? { files: fileDiffs } : {})
      }
    }

    case 'search':
      return {
        kind: 'search',
        query:
          field(inp, 'Query', 'Pattern', 'SearchPath', 'DirectoryPath', 'query', 'pattern') ||
          JSON.stringify(shown(inp))
      }

    case 'web':
      return {
        kind: 'web',
        target: field(inp, 'Url', 'url', 'Query', 'query') || JSON.stringify(shown(inp)),
        action:
          toolName === 'search_web' ? 'search' : toolName === 'read_url_content' ? 'fetch' : 'other'
      }

    case 'todo': {
      const steps = Array.isArray(inp.steps) ? (inp.steps as Record<string, unknown>[]) : []
      return {
        kind: 'todo',
        items: steps.map((step) => ({
          status: stepStatus(step.status),
          text: field(step, 'title', 'Title')
        }))
      }
    }

    case 'task': {
      const role = field(inp, 'Role', 'role')
      const type = field(inp, 'TypeName', 'typeName')
      return {
        kind: 'task',
        description: role || 'Subagent',
        prompt: field(inp, 'Prompt', 'prompt'),
        ...(role ? { name: role } : {}),
        ...(type ? { subagent: type } : {})
      }
    }

    case 'detail': {
      const to = field(inp, 'Recipient', 'recipient')
      const message = field(inp, 'Message', 'message')
      return {
        kind: 'detail',
        fields: to ? [{ label: 'to', value: to }] : [],
        ...(message ? { text: message } : result ? { text: result.toolResult } : {})
      }
    }

    case 'question':
      return { kind: 'question', questions: questionsOf(inp) }

    case 'mcp':
      return { kind: 'mcp', input: shown(inp) }

    case 'unknown':
    default:
      return { kind: 'unknown', input: shown(inp) }
  }
}

/** Card headers for agy's built-in tools. */
const ANTIGRAVITY_DISPLAY_NAMES: Record<string, string> = {
  read_file: 'Read',
  view_file: 'Read',
  write_file: 'Write',
  write_to_file: 'Write',
  edit_file: 'Edit',
  replace_file_content: 'Edit',
  multi_replace_file_content: 'Edit',
  sed_file: 'Sed',
  run_command: 'Shell',
  grep_search: 'Grep',
  find_by_name: 'Find',
  list_dir: 'List',
  update_steps: 'Steps',
  invoke_subagent: 'Subagent',
  send_message: 'Message',
  read_url_content: 'Fetch',
  search_web: 'Web search',
  open_browser_url: 'Browser',
  ask_question: 'Question'
}

function antigravityDisplayName(toolName: string): string {
  const own = Object.hasOwn(ANTIGRAVITY_DISPLAY_NAMES, toolName)
    ? ANTIGRAVITY_DISPLAY_NAMES[toolName]
    : undefined
  return firstPartyDisplayName(toolName, 'mcp') ?? own ?? toolName
}

export const AntigravityEngineToolMap: EngineToolMap = {
  kindOf: antigravityToolKind,
  normalize: antigravityNormalize,
  displayName: antigravityDisplayName,
  hidden: HIDDEN_TOOLS
}
