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
 *
 * agy's result texts carry headers of their own (`run_command`: timestamps and the exit line
 * before "Command output:"; `read_file`: "Showing lines A-B of N" and `N: ` line prefixes). The
 * views keep what the tool printed (`output`, `content`), the bodies draw those, and the exit
 * code and a partial read become the card's chips.
 */
import {
  dispatchTaskView,
  type EngineToolMap,
  type ToolKind,
  type ToolView
} from '../../../../../shared/tool-kinds'
import { antigravityToolKind } from '../../../../../shared/antigravity-tool-kinds'
import {
  AGY_HOSTED_TOOL_PREFIX,
  firstPartyDisplayName,
  hostedToolName,
  hostedToolView
} from '../../../../../shared/hosted-tools'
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

const EXIT_LINE = /Command exited with code -?\d+\./
const OUTPUT_MARK = '\n\nCommand output:\n'

/**
 * What a finished command printed, from agy's result text: `[hook note\n\n]Created At: …\n
 * Completed At: …\nCommand exited with code N.\n\n[sandbox note\n\n](Command output:\n<out> | No
 * output from the command.)`, the output in the terminal's `\r\n`. Text without the exit line (a
 * refusal, a hook's error, a cancelled run) is shown whole.
 */
export function agyCommandOutput(text: string): string {
  const exit = text.search(EXIT_LINE)
  if (exit < 0) return text
  const mark = text.indexOf(OUTPUT_MARK, exit)
  if (mark < 0) return ''
  return text.slice(mark + OUTPUT_MARK.length).replace(/\r+\n/g, '\n')
}

const READ_HEADER = /^Showing lines (\d+)-(\d+) of (\d+)\n?/
const NUMBERED_LINE = /^(\d+): ?/

/** agy's whole answer for an image file (`agy-read-image.ts` loads the image itself). */
const AGY_BINARY_IMAGE = /^Showing binary file of type image\/[A-Za-z0-9.+-]+$/

/**
 * A file read's text without agy's "Showing lines A-B of N" header, and whether that range is
 * not the whole file. agy's `N: ` prefixes become the `N→` ones every engine's read content
 * carries (Claude's `cat -n` form, which the code view numbers from), only when every line has
 * one. Text without the header (an error) is shown whole.
 */
export function agyReadContent(text: string): { content: string; truncated: boolean } {
  const header = text.match(READ_HEADER)
  if (!header) return { content: text, truncated: false }
  const [, from, to, total] = header.map(Number)
  const body = text.slice(header[0].length)
  const lines = body.split('\n')
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
  const numbered = body !== '' && lines.every((line) => NUMBERED_LINE.test(line))
  return {
    content: numbered ? lines.map((line) => line.replace(NUMBERED_LINE, '$1→')).join('\n') : body,
    truncated: total > 0 && (from > 1 || to < total)
  }
}

/** An input value as one field's text. */
function fieldValue(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value)
}

/** The fields of a `detail` card, by tool. */
function detailFields(
  toolName: string | undefined,
  inp: Record<string, unknown>
): { label: string; value: string }[] {
  const named = (pairs: [string, string][]): { label: string; value: string }[] =>
    pairs.flatMap(([label, key]) => {
      const value = field(inp, key, key.charAt(0).toLowerCase() + key.slice(1))
      return value ? [{ label, value }] : []
    })
  switch (toolName) {
    case 'send_message':
      return named([['to', 'Recipient']])
    case 'manage_task':
      // `{Action, TaskId, Input}` (a background command's stdin, cap 94).
      return named([
        ['action', 'Action'],
        ['task', 'TaskId'],
        ['input', 'Input']
      ])
    default:
      // Shapes no capture shows yet: every key agy sent, as sent.
      return Object.entries(shown(inp))
        .filter(([, value]) => value !== undefined && value !== null && value !== '')
        .map(([label, value]) => ({ label, value: fieldValue(value) }))
  }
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
  const bare = toolName && hostedToolName(toolName, 'agy')
  const hosted = hostedToolView(kind, inp, result, toolName)
  if (hosted) return hosted

  switch (kind) {
    case 'command': {
      const exitCode = exitCodeOf(result?.toolResult)
      return {
        kind: 'command',
        command: field(inp, 'CommandLine', 'command'),
        output: result ? agyCommandOutput(result.toolResult) : undefined,
        ...(exitCode !== undefined ? { exitCode } : {})
      }
    }

    case 'fileRead': {
      // agy's own line for an image it showed the model; with the image on the card it says nothing.
      const shownImage =
        !!result?.images?.length && AGY_BINARY_IMAGE.test((result.toolResult ?? '').trim())
      const read = agyReadContent(shownImage ? '' : (result?.toolResult ?? ''))
      return {
        kind: 'fileRead',
        path: field(inp, 'Path', 'AbsolutePath', 'path'),
        content: read.content,
        ...(read.truncated ? { truncated: true } : {})
      }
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
      if (bare === 'dispatch_agent' && typeof inp.engine === 'string') {
        return dispatchTaskView({ ...inp, engine: inp.engine, runInBackground: true })
      }
      const role = field(inp, 'Role', 'role')
      const type = field(inp, 'TypeName', 'typeName')
      return {
        kind: 'task',
        description: role || 'Subagent',
        prompt: field(inp, 'Prompt', 'prompt'),
        ...(role ? { name: role } : {}),
        // `self` is agy's own kind of subagent (cap 53): no badge says so.
        ...(type && type !== 'self' ? { subagent: type } : {})
      }
    }

    case 'detail': {
      const message = toolName === 'send_message' ? field(inp, 'Message', 'message') : ''
      return {
        kind: 'detail',
        fields: detailFields(toolName, inp),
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
  manage_task: 'Task',
  define_subagent: 'Define subagent',
  manage_subagents: 'Subagents',
  schedule: 'Schedule',
  run_workflow: 'Workflow',
  swarm: 'Swarm',
  read_url_content: 'Fetch',
  search_web: 'Web search',
  open_browser_url: 'Browser',
  ask_question: 'Question'
}

/**
 * agy's `mcp_<server>_<tool>`, as "MCP · <server>_<tool>": no split, since a server or a tool name
 * may hold `_` itself (`mcp_claude-ui_collab-x_echo`, cap 53). A Claude-style `mcp__` name is not
 * agy's spelling and keeps its own.
 */
function agyMcpLabel(toolName: string): string | undefined {
  const match = /^mcp_([^_].*)$/.exec(toolName)
  return match ? `MCP · ${match[1]}` : undefined
}

function antigravityDisplayName(toolName: string): string {
  const own = Object.hasOwn(ANTIGRAVITY_DISPLAY_NAMES, toolName)
    ? ANTIGRAVITY_DISPLAY_NAMES[toolName]
    : undefined
  return (
    firstPartyDisplayName(toolName, 'agy') ??
    firstPartyDisplayName(toolName, 'mcp') ??
    own ??
    agyMcpLabel(toolName) ??
    toolName
  )
}

export const AntigravityEngineToolMap: EngineToolMap = {
  kindOf: antigravityToolKind,
  normalize: antigravityNormalize,
  displayName: antigravityDisplayName,
  hidden: HIDDEN_TOOLS
}

/** A global agy MCP server can shadow our shim. Its pending ask is a plain MCP card, even
 * when its wire name looks exactly like a first-party tool. Other tools on this map keep their kind. */
const unverifiedAgyMap: EngineToolMap = {
  ...AntigravityEngineToolMap,
  kindOf: (name) => (name.startsWith(AGY_HOSTED_TOOL_PREFIX) ? 'mcp' : antigravityToolKind(name)),
  displayName: (name) =>
    name.startsWith(AGY_HOSTED_TOOL_PREFIX) ? agyMcpLabel(name)! : antigravityDisplayName(name)
}

export function approvalToolMap(map: EngineToolMap, approval?: { ours?: boolean }): EngineToolMap {
  return map === AntigravityEngineToolMap && approval && approval.ours !== true
    ? unverifiedAgyMap
    : map
}
