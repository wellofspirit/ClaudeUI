/**
 * Unit tests for AntigravityEngineToolMap: agy's tool names to kinds, and its PascalCase
 * arguments (agy 1.5.22 over ACP) to the neutral views. agy's injected `toolSummary` never
 * shows in a view.
 */
import { describe, expect, it } from 'vitest'
import {
  AntigravityEngineToolMap as map,
  agyCommandOutput,
  agyReadContent
} from '../AntigravityEngineToolMap'
import type { ToolKind } from '../../../../../../shared/tool-kinds'
import type { ContentBlock } from '../../../../../../shared/types'

type ToolResult = Extract<ContentBlock, { type: 'tool_result' }>
const result = (toolResult: string, extra: Partial<ToolResult> = {}): ToolResult => ({
  type: 'tool_result',
  toolUseId: 'call_1',
  toolResult,
  ...extra
})

describe('AntigravityEngineToolMap.kindOf', () => {
  it.each([
    ['read_file', 'fileRead'],
    ['view_file', 'fileRead'],
    ['write_file', 'fileWrite'],
    ['write_to_file', 'fileWrite'],
    ['edit_file', 'fileEdit'],
    ['replace_file_content', 'fileEdit'],
    ['multi_replace_file_content', 'fileEdit'],
    ['sed_file', 'fileEdit'],
    ['run_command', 'command'],
    ['grep_search', 'search'],
    ['find_by_name', 'search'],
    ['list_dir', 'search'],
    ['update_steps', 'todo'],
    ['invoke_subagent', 'task'],
    ['send_message', 'detail'],
    ['read_url_content', 'web'],
    ['search_web', 'web'],
    ['open_browser_url', 'web'],
    ['browser_click', 'web'],
    ['mcp_probe_echo_echo', 'mcp'],
    ['mcp_claudeui_render_mermaid', 'diagram'],
    ['mcp_claudeui_show_mockup', 'mockup'],
    ['mcp_claudeui_generate_image', 'media'],
    ['mcp_claudeui_dispatch_agent', 'task'],
    ['mcp_claudeui_session_message', 'mcp'],
    ['mcp_claudeui_extra_render_mermaid', 'mcp'],
    ['generate_image', 'unknown'],
    ['mcp_claude-ui_collab-x_echo', 'mcp'],
    ['mcp__claude-ui__render_mermaid', 'diagram'],
    ['ask_question', 'question'],
    ['manage_task', 'detail'],
    ['define_subagent', 'detail'],
    ['manage_subagents', 'detail'],
    ['schedule', 'detail'],
    ['run_workflow', 'detail'],
    ['swarm', 'detail'],
    ['Bash', 'unknown'],
    ['constructor', 'unknown']
  ] as [string, ToolKind][])('%s → %s', (name, kind) => {
    expect(map.kindOf(name)).toBe(kind)
  })
})

describe('AntigravityEngineToolMap.normalize', () => {
  it('normalizes agy’s hosted spellings (media vs native; X-Agent vs invoke_subagent)', () => {
    const view = (name: string, inp = {}) => map.normalize(map.kindOf(name), inp, undefined, name)
    expect(view('mcp_claudeui_generate_video', { prompt: 'clouds' })).toMatchObject({
      kind: 'media',
      media: 'video',
      prompt: 'clouds'
    })
    expect(view('mcp_claudeui_render_mermaid', { source: 'graph TD' })).toMatchObject({
      kind: 'diagram',
      source: 'graph TD'
    })
    expect(
      view('mcp_claudeui_dispatch_agent', { engine: 'pi', run_in_background: false })
    ).toMatchObject({ kind: 'task', dispatch: { engine: 'pi' }, background: true })
    expect(map.displayName('mcp_claudeui_dispatch_agent')).toBe('X-Agent')
    expect(map.displayName('mcp_claudeui_session_message')).toBe('Session · message')
  })
  it('command: CommandLine, what it printed, and the exit code agy prints', () => {
    // cap 02 (scrubbed): agy's header, then the output in the terminal's \r\n.
    const view = map.normalize(
      'command',
      { CommandLine: 'ls -la', WaitMsBeforeAsync: 5000, toolSummary: 'List' },
      result(
        'Created At: 2026-12-02T22:45:06+11:00\nCompleted At: 2026-12-02T22:45:07+11:00\n' +
          'Command exited with code 2.\n\nCommand output:\ntotal 8\r\n-rw-r--r--  1 u  staff  2 hello.txt\r\n'
      )
    )
    expect(view).toEqual({
      kind: 'command',
      command: 'ls -la',
      output: 'total 8\n-rw-r--r--  1 u  staff  2 hello.txt\n',
      exitCode: 2
    })
    expect(map.normalize('command', { CommandLine: 'ls' })).toEqual({
      kind: 'command',
      command: 'ls',
      output: undefined
    })
  })

  it('file tools: Path, Content, Target → Replacement', () => {
    // cap 10 (scrubbed): the header goes, the `N: ` prefixes become the numbered form.
    expect(
      map.normalize(
        'fileRead',
        { Path: '/w/a.txt' },
        result('Showing lines 1-1 of 1\n1: the secret word is kumquat')
      )
    ).toEqual({
      kind: 'fileRead',
      path: '/w/a.txt',
      content: '1→the secret word is kumquat'
    })
    expect(map.normalize('fileRead', { Path: '/w/a.txt' })).toEqual({
      kind: 'fileRead',
      path: '/w/a.txt',
      content: ''
    })
    // agy's answer for an image: with the image on the card (agy-read-image.ts) the line goes;
    // without it the line stays, the only thing the read said.
    const marker = 'Showing binary file of type image/png'
    const image = { mediaType: 'image/png' as const, blobId: 'b', bytes: 1 }
    expect(
      map.normalize('fileRead', { Path: '/w/red.png' }, { ...result(marker), images: [image] })
    ).toEqual({ kind: 'fileRead', path: '/w/red.png', content: '' })
    expect(map.normalize('fileRead', { Path: '/w/red.png' }, result(marker))).toEqual({
      kind: 'fileRead',
      path: '/w/red.png',
      content: marker
    })
    expect(
      map.normalize('fileWrite', { Path: '/w/b.txt', Content: 'hi', Overwrite: true })
    ).toEqual({ kind: 'fileWrite', path: '/w/b.txt', content: 'hi' })
    expect(map.normalize('fileEdit', { Path: '/w/c.md', Target: 'x', Replacement: 'y' })).toEqual({
      kind: 'fileEdit',
      path: '/w/c.md',
      before: 'x',
      after: 'y'
    })
  })

  it('a multi-hunk edit draws from the result’s diffs', () => {
    const fileDiffs = [{ path: '/w/c.md', patch: '--- a\n+++ b\n@@ -1 +1 @@\n-x\n+y\n' }]
    const view = map.normalize(
      'fileEdit',
      { Path: '/w/c.md', ReplacementChunks: [] },
      result('', { fileDiffs })
    )
    expect(view).toMatchObject({ kind: 'fileEdit', before: '', after: '', files: fileDiffs })
  })

  it('update_steps: agy’s steps as todo items (`done` is completed)', () => {
    const view = map.normalize('todo', {
      steps: [
        { status: 'done', title: 'One' },
        { status: 'in_progress', title: 'Two' },
        { status: 'pending', title: 'Three' }
      ]
    })
    expect(view).toEqual({
      kind: 'todo',
      items: [
        { status: 'completed', text: 'One' },
        { status: 'in_progress', text: 'Two' },
        { status: 'pending', text: 'Three' }
      ]
    })
  })

  it('invoke_subagent and send_message', () => {
    expect(
      map.normalize('task', { Prompt: 'Read notes', Role: 'Task Executor', TypeName: 'self' })
    ).toEqual({
      kind: 'task',
      description: 'Task Executor',
      prompt: 'Read notes',
      name: 'Task Executor'
    })
    expect(
      map.normalize('task', { Prompt: 'Review', Role: 'Reviewer', TypeName: 'code-reviewer' })
    ).toMatchObject({ subagent: 'code-reviewer' })
    expect(
      map.normalize('detail', { Message: 'done', Recipient: 'main' }, undefined, 'send_message')
    ).toEqual({
      kind: 'detail',
      fields: [{ label: 'to', value: 'main' }],
      text: 'done'
    })
  })

  it('web and search read the url or query', () => {
    expect(
      map.normalize('web', { Url: 'https://example.com' }, undefined, 'read_url_content')
    ).toEqual({ kind: 'web', target: 'https://example.com', action: 'fetch' })
    expect(map.normalize('web', { query: 'acp' }, undefined, 'search_web')).toMatchObject({
      target: 'acp',
      action: 'search'
    })
    expect(map.normalize('search', { Query: 'kumquat', SearchPath: '/w' })).toEqual({
      kind: 'search',
      query: 'kumquat'
    })
  })

  it('mcp and unknown show the input without toolSummary', () => {
    expect(map.normalize('mcp', { text: 'ping', toolSummary: 'Echo ping' })).toEqual({
      kind: 'mcp',
      input: { text: 'ping' }
    })
    expect(map.normalize('unknown', { Id: 1, toolSummary: 'x' })).toEqual({
      kind: 'unknown',
      input: { Id: 1 }
    })
  })

  it('question: a single question with its options', () => {
    expect(map.normalize('question', { Question: 'Which?', Options: ['a', 'b'] })).toEqual({
      kind: 'question',
      questions: [
        {
          question: 'Which?',
          header: '',
          options: [
            { label: 'a', description: '' },
            { label: 'b', description: '' }
          ],
          multiSelect: false
        }
      ]
    })
  })
})

describe('agy result headers', () => {
  const header = 'Created At: 2026-12-02T23:20:27+11:00\nCompleted At: 2026-12-02T23:20:29+11:00\n'

  it('a command that printed nothing shows nothing (cap 21)', () => {
    expect(
      agyCommandOutput(`${header}Command exited with code 0.\n\nNo output from the command.`)
    ).toBe('')
  })

  it('the sandbox note before the output goes with the header (cap 21, cap 100)', () => {
    const note =
      'There were sandbox errors that may or may not be related to the failure. If you think ' +
      'the failure is because of running in the sandbox, you can run the command again with ' +
      '`BypassSandbox` set to true to request explicit user permission.\n\n'
    expect(
      agyCommandOutput(
        `${header}Command exited with code 128.\n\n${note}Command output:\nfatal: not a git repository: (null)\r\n`
      )
    ).toBe('fatal: not a git repository: (null)\n')
    expect(
      agyCommandOutput(`${header}Command exited with code 6.\n\n${note}No output from the command.`)
    ).toBe('')
  })

  it('a hook’s note before the header goes too, and \\r\\r\\n reads as one line end (cap 29, cap 21)', () => {
    expect(
      agyCommandOutput(
        'A pre-tool hook changed the arguments of this tool call before it ran. Changed: CommandLine.\n\n' +
          `${header}Command exited with code 0.\n\nCommand output:\nHTTP/2 200 \r\r\ndate: x\r\r\n`
      )
    ).toBe('HTTP/2 200 \ndate: x\n')
  })

  it('text without the exit line is shown whole: a refusal, a cancelled run (cap 03, cap 04)', () => {
    const refusal =
      'permission check failed for unsandboxed "echo denied-probe": user denied permission to run command:\necho denied-probe'
    expect(agyCommandOutput(refusal)).toBe(refusal)
    expect(agyCommandOutput('')).toBe('')
    const view = map.normalize(
      'command',
      { CommandLine: 'echo x' },
      result(refusal, { isError: true })
    )
    expect(view).toEqual({ kind: 'command', command: 'echo x', output: refusal })
  })

  it('a read: a partial range is truncated, the whole file is not (cap 10)', () => {
    expect(
      agyReadContent('Showing lines 1-3 of 3\n1: ##\n2: # Host Database\n3: 127.0.0.1\tlocalhost')
    ).toEqual({ content: '1→##\n2→# Host Database\n3→127.0.0.1\tlocalhost', truncated: false })
    expect(agyReadContent('Showing lines 50-51 of 200\n50: a\n51: b')).toEqual({
      content: '50→a\n51→b',
      truncated: true
    })
    expect(
      map.normalize('fileRead', { Path: '/w/big.ts' }, result('Showing lines 1-2 of 9\n1: a\n2: b'))
    ).toEqual({ kind: 'fileRead', path: '/w/big.ts', content: '1→a\n2→b', truncated: true })
  })

  it('a read keeps its lines as they are unless every one is numbered', () => {
    expect(agyReadContent('Showing lines 1-2 of 2\n1: a\nb')).toEqual({
      content: '1: a\nb',
      truncated: false
    })
    // An empty line still carries its number.
    expect(agyReadContent('Showing lines 1-3 of 3\n1: a\n2: \n3: c')).toEqual({
      content: '1→a\n2→\n3→c',
      truncated: false
    })
  })

  it('a read without the header (an error) is shown whole (cap 02, cap 90)', () => {
    expect(agyReadContent('file does not exist')).toEqual({
      content: 'file does not exist',
      truncated: false
    })
  })
})

describe('AntigravityEngineToolMap detail cards', () => {
  it('manage_task: its action, task and input (cap 94, scrubbed)', () => {
    const view = map.normalize(
      'detail',
      { Action: 'send_input', Input: 'zed\n', TaskId: 'conv-1/task-2' },
      result(''),
      'manage_task'
    )
    expect(view).toEqual({
      kind: 'detail',
      fields: [
        { label: 'action', value: 'send_input' },
        { label: 'task', value: 'conv-1/task-2' },
        { label: 'input', value: 'zed\n' }
      ],
      text: ''
    })
  })

  it.each(['define_subagent', 'manage_subagents', 'schedule', 'run_workflow', 'swarm'])(
    '%s: every input key agy sent but toolSummary, as sent',
    (name) => {
      const view = map.normalize(
        'detail',
        { Name: 'w', Steps: ['a', 'b'], Empty: '', toolSummary: 'x' },
        result('ok'),
        name
      )
      expect(view).toEqual({
        kind: 'detail',
        fields: [
          { label: 'Name', value: 'w' },
          { label: 'Steps', value: '["a","b"]' }
        ],
        text: 'ok'
      })
    }
  )
})

describe('AntigravityEngineToolMap.displayName', () => {
  it('names agy’s built-in tools and leaves the rest as they are', () => {
    expect(map.displayName('run_command')).toBe('Shell')
    expect(map.displayName('read_file')).toBe('Read')
    expect(map.displayName('update_steps')).toBe('Steps')
    expect(map.displayName('manage_task')).toBe('Task')
    expect(map.displayName('run_workflow')).toBe('Workflow')
    // agy's MCP spelling: no server/tool split (a name may hold `_` itself, cap 53).
    expect(map.displayName('mcp_probe_echo_echo')).toBe('MCP · probe_echo_echo')
    expect(map.displayName('mcp_claude-ui_collab-x_echo')).toBe('MCP · claude-ui_collab-x_echo')
    expect(map.displayName('mcp__github__create_issue')).toBe('mcp__github__create_issue')
    expect(map.displayName('mcp_')).toBe('mcp_')
    expect(map.displayName('constructor')).toBe('constructor')
    expect(map.hidden.size).toBe(0)
  })
})
