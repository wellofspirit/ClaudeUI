/**
 * Unit tests for AntigravityEngineToolMap: agy's tool names to kinds, and its PascalCase
 * arguments (agy 1.5.22 over ACP) to the neutral views. agy's injected `toolSummary` never
 * shows in a view.
 */
import { describe, expect, it } from 'vitest'
import { AntigravityEngineToolMap as map } from '../AntigravityEngineToolMap'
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
    ['mcp_claude-ui_collab-x_echo', 'mcp'],
    ['mcp__claude-ui__render_mermaid', 'diagram'],
    ['ask_question', 'question'],
    ['manage_subagents', 'unknown'],
    ['Bash', 'unknown'],
    ['constructor', 'unknown']
  ] as [string, ToolKind][])('%s → %s', (name, kind) => {
    expect(map.kindOf(name)).toBe(kind)
  })
})

describe('AntigravityEngineToolMap.normalize', () => {
  it('command: CommandLine, its output, and the exit code agy prints', () => {
    const view = map.normalize(
      'command',
      { CommandLine: 'ls -la', WaitMsBeforeAsync: 5000, toolSummary: 'List' },
      result('Created At: x\nCommand exited with code 2.\n\nCommand output:\nnope\n')
    )
    expect(view).toEqual({
      kind: 'command',
      command: 'ls -la',
      output: 'Created At: x\nCommand exited with code 2.\n\nCommand output:\nnope\n',
      exitCode: 2
    })
    expect(map.normalize('command', { CommandLine: 'ls' })).toEqual({
      kind: 'command',
      command: 'ls',
      output: undefined
    })
  })

  it('file tools: Path, Content, Target → Replacement', () => {
    expect(map.normalize('fileRead', { Path: '/w/a.txt' }, result('1: hi'))).toEqual({
      kind: 'fileRead',
      path: '/w/a.txt',
      content: '1: hi'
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
      name: 'Task Executor',
      subagent: 'self'
    })
    expect(map.normalize('detail', { Message: 'done', Recipient: 'main' })).toEqual({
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

describe('AntigravityEngineToolMap.displayName', () => {
  it('names agy’s built-in tools and leaves the rest as they are', () => {
    expect(map.displayName('run_command')).toBe('Shell')
    expect(map.displayName('read_file')).toBe('Read')
    expect(map.displayName('update_steps')).toBe('Steps')
    expect(map.displayName('mcp_probe_echo_echo')).toBe('mcp_probe_echo_echo')
    expect(map.displayName('constructor')).toBe('constructor')
    expect(map.hidden.size).toBe(0)
  })
})
