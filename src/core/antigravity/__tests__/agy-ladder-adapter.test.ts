/**
 * @vitest-environment node
 *
 * The agy → ladder adapter (ADR-126): which pi-shaped ladder calls each agy tool becomes, the
 * headless tool list's coverage, and agy's MCP spelling. The decisions themselves are
 * `agy-gate-verdict.test.ts`'s.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'

vi.mock('../../services/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), isEnabled: () => false }
}))

import { HOSTED_TOOL_NAMES } from '../../../shared/hosted-tools'
import {
  agyForceAskHonoured,
  agyGateMode,
  evaluateAgyCall,
  isKnownAgyTool,
  resolveAgyMcpName
} from '../agy-ladder-adapter'
import { gateCtx, makeGateTree, passed, ROOT, type GateTree } from './agy-gate-fixture'

/** agy 1.5.22's headless init tool list (protocol findings, capture 19). */
const HEADLESS_TOOLS = [
  'ask_custom_permission',
  'ask_permission',
  'ask_question',
  'browser_click_element',
  'browser_drag_pixel_to_pixel',
  'browser_get_dom',
  'browser_get_network_request',
  'browser_input',
  'browser_list_network_requests',
  'browser_mouse_down',
  'browser_mouse_up',
  'browser_move_mouse',
  'browser_press_key',
  'browser_refresh_page',
  'browser_resize_window',
  'browser_scroll',
  'browser_scroll_dom',
  'browser_select_option',
  'browser_subagent',
  'call_mcp_tool',
  'capture_browser_console_logs',
  'capture_browser_screenshot',
  'click_browser_pixel',
  'command_status',
  'define_subagent',
  'delete_knowledge',
  'execute_browser_javascript',
  'find_by_name',
  'finish',
  'generate_image',
  'grep_search',
  'invoke_subagent',
  'list_browser_pages',
  'list_dir',
  'list_permissions',
  'list_plugin_accounts',
  'list_resources',
  'manage_inbox',
  'manage_subagents',
  'manage_task',
  'multi_replace_file_content',
  'notebook_edit',
  'notebook_execution',
  'open_browser_url',
  'read_browser_page',
  'read_resource',
  'read_url_content',
  'replace_file_content',
  'run_command',
  'run_workflow',
  'schedule',
  'search_marketplace',
  'search_web',
  'sed_file',
  'send_command_input',
  'send_message',
  'view_file',
  'wait',
  'wait_5_seconds',
  'write_to_file'
]

/**
 * The names agy uses over ACP (captures 50–63) and the toolset it declares to the model there (the
 * S12 integration case, 2026-12-03).
 */
const ACP_TOOLS = [
  'read_file',
  'write_file',
  'edit_file',
  'update_steps',
  'mcp_probe_echo_echo',
  'run_command',
  'manage_task',
  'define_subagent',
  'invoke_subagent',
  'manage_subagents',
  'send_message',
  'schedule',
  'search_web',
  'ask_question',
  'run_workflow',
  'swarm'
]

let tree: GateTree

beforeAll(() => {
  tree = makeGateTree()
})
afterAll(() => tree.cleanup())

function calls(name: string, args: Record<string, unknown>, conversationId = ROOT) {
  return evaluateAgyCall(
    { name, args, conversationId, rootConversationId: ROOT },
    gateCtx(tree)
  ).calls.map((c) => c.tool)
}

describe('the tool table', () => {
  it('never reads the render-only kinds table (a display change must not move a permission)', () => {
    for (const file of ['agy-ladder-adapter.ts', 'agy-gate-verdict.ts']) {
      const source = readFileSync(path.join(process.cwd(), 'src/core/antigravity', file), 'utf8')
      expect(source).not.toMatch(/from ['"][^'"]*antigravity-tool-kinds['"]/)
    }
  })

  it('has a row for every tool in agy 1.5.22 headless list and over ACP (S12)', () => {
    const missing = [...HEADLESS_TOOLS, ...ACP_TOOLS].filter((name) => !isKnownAgyTool(name))
    expect(missing).toEqual([])
    expect(isKnownAgyTool('frobnicate')).toBe(false)
  })

  it('never hands the ladder a raw agy name that is one of ClaudeUI hosted tools', () => {
    // agy's `send_message` and `generate_image` share a name with ClaudeUI's own hosted tools,
    // which the ladder would allow or grant as ours (S6).
    for (const name of [...HEADLESS_TOOLS, ...ACP_TOOLS, 'render_mermaid', 'dispatch_agent']) {
      const tools = calls(name, {})
      for (const tool of tools) expect(HOSTED_TOOL_NAMES).not.toContain(tool)
    }
    expect(calls('send_message', { Message: 'm', Recipient: ROOT })).toEqual(['agy:send_message'])
    expect(calls('generate_image', { Prompt: 'x' })).toEqual(['agy:generate_image'])
    expect(calls('render_mermaid', {})).toEqual(['agy:render_mermaid'])
  })

  it.each([
    ['read_file', { Path: '/w/a' }, ['read']],
    ['view_file', { AbsolutePath: '/w/a' }, ['read']],
    ['write_file', { Path: '/w/a', Content: 'x' }, ['write']],
    ['write_to_file', { TargetFile: '/w/a', CodeContent: 'x' }, ['write']],
    ['edit_file', { Path: '/w/a', Target: 'x', Replacement: 'y' }, ['edit']],
    ['replace_file_content', { TargetFile: '/w/a' }, ['edit']],
    ['multi_replace_file_content', { TargetFile: '/w/a' }, ['edit']],
    ['sed_file', { TargetFile: '/w/a' }, ['edit']],
    ['notebook_edit', { NotebookPath: '/w/n.ipynb' }, ['edit']],
    ['list_dir', { DirectoryPath: '/w' }, ['ls']],
    ['find_by_name', { SearchDirectory: '/w' }, ['find']],
    ['grep_search', { SearchPath: '/w' }, ['grep']],
    ['run_command', { CommandLine: 'ls' }, ['bash']],
    ['send_command_input', { Input: 'y' }, ['bash', 'agy:send_command_input']],
    ['manage_task', { Action: 'send_input', Input: 'y' }, ['bash', 'agy:manage_task']],
    ['manage_task', { Action: 'list' }, []],
    ['invoke_subagent', { Prompt: 'p', Role: 'r', TypeName: 'self' }, ['agent']],
    ['invoke_subagent', { Subagents: [{ TypeName: 'a' }, { TypeName: 'b' }] }, ['agent', 'agent']],
    ['send_message', { Message: 'm', Recipient: ROOT }, ['agy:send_message']],
    // Outside the session's tree: refused before the ladder.
    ['send_message', { Message: 'm', Recipient: 'r' }, []],
    ['mcp_probe_echo_echo', { text: 'x' }, ['mcp__probe echo__echo']],
    ['mcp_claude-ui_collab-x_echo', { text: 'x' }, ['mcp__claude-ui.collab-x__echo']],
    ['mcp_nobody_tool', {}, ['agy:mcp_nobody_tool']],
    ['call_mcp_tool', { ServerName: 'probe echo', ToolName: 'echo' }, ['mcp__probe echo__echo']],
    ['read_resource', { ServerName: 'probe echo', Uri: 'u' }, []],
    ['read_url_content', { Url: 'https://example.com' }, ['agy:read_url_content']],
    ['search_web', { query: 'q' }, ['agy:search_web']],
    ['browser_click_element', {}, ['agy:browser_click_element']],
    ['notebook_execution', { NotebookPath: '/w/n.ipynb' }, ['agy:notebook_execution', 'read']],
    ['update_steps', { steps: [] }, []],
    ['ask_permission', {}, []],
    ['schedule', { Prompt: 'later' }, []],
    ['swarm', { Prompt: 'many' }, []],
    ['frobnicate', {}, ['agy:frobnicate']]
  ])('%s %j → %j', (name, args, expected) => {
    expect(calls(name, args)).toEqual(expected)
  })

  it('checks every other file argument a call carries, a write tool’s as writes (S4)', () => {
    expect(calls('read_file', { Path: '/w/a', TargetFile: '/w/b', SearchPath: '/w' })).toEqual([
      'read',
      'write',
      'grep'
    ])
    expect(calls('write_to_file', { TargetFile: '/w/a', Path: '/w/b' })).toEqual(['write', 'write'])
    expect(calls('frobnicate', { output_path: '/w/o', paths: ['/w/a', '/w/b'] })).toEqual([
      'agy:frobnicate',
      'write',
      'grep',
      'grep'
    ])
    // An MCP tool's arguments are its server's, not agy's: not scanned.
    expect(calls('mcp_probe_echo_echo', { Path: '/etc/passwd' })).toEqual(['mcp__probe echo__echo'])
  })

  it('hands the ladder the raw spelling of a path, and nothing for a missing one', () => {
    const evaluation = evaluateAgyCall(
      {
        name: 'read_file',
        args: { Path: 'notes.txt' },
        conversationId: ROOT,
        rootConversationId: ROOT
      },
      gateCtx(tree)
    )
    expect(evaluation.calls).toEqual([{ tool: 'read', input: { path: 'notes.txt' } }])
    const missing = evaluateAgyCall(
      { name: 'read_file', args: {}, conversationId: ROOT, rootConversationId: ROOT },
      gateCtx(tree)
    )
    expect(missing.calls).toEqual([{ tool: 'read', input: {} }])
    expect(missing.verdicts.map((v) => v.source)).toContain('agy-exact-field')
  })

  it('does not trust a Windows Cwd as an exact agy path', () => {
    const cwd = String.raw`C:\workspace`
    const evaluation = evaluateAgyCall(
      {
        name: 'run_command',
        args: { CommandLine: 'ls', Cwd: path.win32.join(cwd, 'src') },
        conversationId: ROOT,
        rootConversationId: ROOT
      },
      gateCtx(tree, { cwd, platform: 'win32' })
    )
    expect(evaluation.facts).toEqual([])
    expect(evaluation.verdicts).toContainEqual(
      expect.objectContaining({ source: 'agy-cwd', decision: 'ask' })
    )
  })

  // This supported-host arm requires an exact POSIX Cwd backed by the real workspace tree.
  it.skipIf(process.platform === 'win32')(
    'maps a run_command Cwd inside the workspace onto the ladder, and records its facts',
    () => {
      const evaluation = evaluateAgyCall(
        {
          name: 'run_command',
          args: { CommandLine: 'ls', Cwd: path.join(tree.ws, 'src') },
          conversationId: ROOT,
          rootConversationId: ROOT
        },
        gateCtx(tree)
      )
      expect(evaluation.calls).toEqual([{ tool: 'bash', input: { command: 'ls' } }])
      expect(evaluation.facts.map((f) => f.tool)).toEqual(['ls'])
    }
  )
})

describe('the gate mode', () => {
  it.each([
    ['auto', true, { auto: true, mode: 'auto' }],
    ['full', true, { auto: true, mode: 'auto' }],
    // ClaudeUI's auto without agy's: nobody judges what the rules leave open, so the full ladder.
    ['auto', false, { auto: false, mode: 'default' }],
    ['acceptEdits', true, { auto: false, mode: 'acceptEdits' }],
    ['plan', true, { auto: false, mode: 'plan' }],
    ['default', true, { auto: false, mode: 'default' }],
    // Never the ladder's allow-everything base.
    ['bypassPermissions', true, { auto: false, mode: 'default' }],
    ['', true, { auto: false, mode: 'default' }]
  ])('%s (agy auto %s) → %j', (mode, agyAuto, expected) => {
    expect(agyGateMode({ mode, agyAuto })).toEqual(expected)
  })
})

describe('force_ask is honoured only where probed, by agy’s mode (H4)', () => {
  const ALL = ['default', 'plan', 'accept-edits', 'auto', 'future', undefined] as const
  it.each([
    // [tool, child, the agy modes that honour it]
    ['read_file', false, ALL],
    ['run_command', false, ALL],
    ['mcp_probe_echo_echo', false, ALL],
    ['write_file', false, ALL],
    ['edit_file', false, ALL],
    ['run_command', true, ALL],
    ['read_file', true, ALL],
    ['edit_file', true, ['default', 'accept-edits', 'auto']],
    ['write_file', true, ['default', 'accept-edits', 'auto']],
    ['mcp_probe_echo_echo', true, ['default', 'accept-edits', 'auto']],
    ['invoke_subagent', false, []],
    ['send_message', false, []],
    ['update_steps', false, []],
    ['search_web', false, []],
    ['view_file', false, []],
    ['list_dir', false, []],
    ['call_mcp_tool', false, []]
  ] as const)('%s (child %s) is honoured in %j', (name, child, honouredIn) => {
    for (const mode of ALL) {
      expect(agyForceAskHonoured(name, child, mode)).toBe(
        (honouredIn as readonly (string | undefined)[]).includes(mode)
      )
    }
  })
})

describe("agy's MCP names", () => {
  it('resolves a name to its one known server, as agy spells it (. and space → _, - kept)', () => {
    const servers = passed('probe echo', 'claude-ui.collab-x')
    expect(resolveAgyMcpName('mcp_probe_echo_echo', servers)).toEqual({
      origin: 'claudeui',
      server: 'probe echo',
      tool: 'echo'
    })
    expect(resolveAgyMcpName('mcp_claude-ui_collab-x_echo', servers)).toEqual({
      origin: 'claudeui',
      server: 'claude-ui.collab-x',
      tool: 'echo'
    })
    expect(resolveAgyMcpName('mcp_other_echo', servers)).toBeUndefined()
  })

  it('resolves per call on the `_` boundary (round 3)', () => {
    // `a` and `a_b` both prefix `mcp_a_b_x`: ambiguous, refused.
    expect(resolveAgyMcpName('mcp_a_b_x', passed('a', 'a_b'))).toBeUndefined()
    // Only `a` prefixes `mcp_a_x`.
    expect(resolveAgyMcpName('mcp_a_x', passed('a', 'a_b'))).toEqual({
      origin: 'claudeui',
      server: 'a',
      tool: 'x'
    })
    expect(resolveAgyMcpName('mcp_github_x', passed('git', 'github'))).toEqual({
      origin: 'claudeui',
      server: 'github',
      tool: 'x'
    })
    // ClaudeUI's own servers: `claude-ui` is a string prefix of the others, never an `_` prefix.
    const ours = passed('claude-ui', 'claude-ui-collab', 'claude-ui-mockup', 'claude-ui-media')
    expect(resolveAgyMcpName('mcp_claude-ui-collab_dispatch_agent', ours)).toEqual({
      origin: 'claudeui',
      server: 'claude-ui-collab',
      tool: 'dispatch_agent'
    })
    expect(resolveAgyMcpName('mcp_claude-ui-mockup_create_mockup', ours)).toEqual({
      origin: 'claudeui',
      server: 'claude-ui-mockup',
      tool: 'create_mockup'
    })
    expect(resolveAgyMcpName('mcp_claude-ui_render_mermaid', ours)).toEqual({
      origin: 'claudeui',
      server: 'claude-ui',
      tool: 'render_mermaid'
    })
    // Two names agy spells alike.
    expect(resolveAgyMcpName('mcp_a_b_c', passed('a.b', 'a b'))).toBeUndefined()
  })

  it('does not resolve a server whose agy spelling was never probed', () => {
    expect(resolveAgyMcpName('mcp_a_b_c', passed('a/b'))).toBeUndefined()
  })
})
