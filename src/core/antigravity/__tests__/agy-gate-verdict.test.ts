/**
 * @vitest-environment node
 *
 * The approval gate's decision for agy's PreToolUse hook (ADR-126), on a real directory tree:
 * every tool per mode, the user's rules honoured, the paths agy cannot be trusted to spell, the
 * artifact folder, agy's own folder and the gate's files, root vs child calls, the payload, and the
 * card helper (S11, R15).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { renameSync, symlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'

vi.mock('../../services/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), isEnabled: () => false }
}))

import { piSessionAllowKey, PLAN_MODE_DENY_REASON_NO_EXIT_TOOL } from '../../pi/permission-engine'
import { agyPathScope, evaluateAgyCall, type AgyVerdict } from '../agy-ladder-adapter'
import {
  AGY_OWN_ASK_REASON,
  agyCallFromPermissionRequest,
  agyCardInfo,
  agyFactsHold,
  decideAgyPreTool,
  foldAgyVerdicts,
  type AgyHookDecision
} from '../agy-gate-verdict'
import {
  CHILD,
  gate,
  gateCtx,
  hookPayload,
  passed,
  makeGateTree,
  OTHER,
  ROOT,
  type CtxOverrides,
  type GateTree
} from './agy-gate-fixture'

let tree: GateTree
const ws = (...parts: string[]) => path.join(tree.ws, ...parts)
const out = (...parts: string[]) => path.join(tree.outside, ...parts)
/** An absolute path rule specifier: `//abs`, and on Windows `//C:/abs`. */
const abs = (p: string) => (process.platform === 'win32' ? `//${p.replaceAll('\\', '/')}` : `/${p}`)
/** The `Edit` rule the card offers for a folder: Claude's `//c/rest` drive form on Windows. */
const offered = (p: string) =>
  process.platform === 'win32'
    ? `//${p[0].toLowerCase()}${p.slice(2).replaceAll('\\', '/')}`
    : abs(p)

beforeAll(() => {
  tree = makeGateTree()
  symlinkSync(out('secret.txt'), ws('leaf'))
})
afterAll(() => tree.cleanup())

const MODES = ['default', 'acceptEdits', 'plan', 'auto'] as const
type Row = [
  string,
  () => Record<string, unknown>,
  [AgyHookDecision, AgyHookDecision, AgyHookDecision, AgyHookDecision]
]

const ALLOWED: Row[2] = ['auto_approve', 'auto_approve', 'auto_approve', 'allow']
const UNKNOWN: Row[2] = ['deny', 'deny', 'deny', 'allow']

/** Every tool name, per mode: default, acceptEdits, plan, auto. */
const TABLE: Row[] = [
  ['read_file', () => ({ Path: ws('notes.txt') }), ALLOWED],
  [
    'read_file',
    () => ({ Path: out('secret.txt') }),
    ['force_ask', 'force_ask', 'force_ask', 'allow']
  ],
  ['view_file', () => ({ AbsolutePath: ws('notes.txt') }), ALLOWED],
  ['view_file', () => ({ AbsolutePath: out('secret.txt') }), UNKNOWN],
  [
    'write_file',
    () => ({ Path: ws('new.txt'), Content: 'x' }),
    ['force_ask', 'auto_approve', 'deny', 'allow']
  ],
  [
    'write_file',
    () => ({ Path: out('new.txt'), Content: 'x' }),
    ['force_ask', 'force_ask', 'deny', 'allow']
  ],
  [
    'edit_file',
    () => ({ Path: ws('notes.txt'), Target: 'n', Replacement: 'm' }),
    ['force_ask', 'auto_approve', 'deny', 'allow']
  ],
  [
    'write_to_file',
    () => ({ TargetFile: ws('new.txt') }),
    ['deny', 'auto_approve', 'deny', 'allow']
  ],
  [
    'replace_file_content',
    () => ({ TargetFile: ws('notes.txt') }),
    ['deny', 'auto_approve', 'deny', 'allow']
  ],
  [
    'multi_replace_file_content',
    () => ({ TargetFile: ws('notes.txt') }),
    ['deny', 'auto_approve', 'deny', 'allow']
  ],
  ['sed_file', () => ({ TargetFile: ws('notes.txt') }), ['deny', 'auto_approve', 'deny', 'allow']],
  [
    'notebook_edit',
    () => ({ NotebookPath: ws('n.ipynb') }),
    ['deny', 'auto_approve', 'deny', 'allow']
  ],
  ['list_dir', () => ({ DirectoryPath: ws() }), ALLOWED],
  ['list_dir', () => ({ DirectoryPath: tree.outside }), UNKNOWN],
  ['find_by_name', () => ({ SearchDirectory: ws('src') }), ALLOWED],
  ['grep_search', () => ({ SearchPath: ws('src') }), ALLOWED],
  [
    'run_command',
    () => ({ CommandLine: 'ls -la' }),
    ['force_ask', 'force_ask', 'auto_approve', 'allow']
  ],
  [
    'run_command',
    () => ({ CommandLine: 'rm -rf build' }),
    ['force_ask', 'force_ask', 'deny', 'allow']
  ],
  ['send_command_input', () => ({ Input: 'y' }), UNKNOWN],
  ['manage_task', () => ({ Action: 'list' }), ALLOWED],
  ['manage_task', () => ({ Action: 'kill', TaskId: 't' }), ALLOWED],
  ['manage_task', () => ({ Action: 'send_input', TaskId: 't', Input: 'y' }), UNKNOWN],
  ['command_status', () => ({}), ALLOWED],
  ['wait', () => ({}), ALLOWED],
  ['wait_5_seconds', () => ({}), ALLOWED],
  ['finish', () => ({}), ALLOWED],
  ['ask_question', () => ({ questions: [] }), ALLOWED],
  ['list_permissions', () => ({}), ALLOWED],
  ['list_plugin_accounts', () => ({}), ALLOWED],
  ['update_steps', () => ({ steps: [{ status: 'done', title: 't' }] }), ALLOWED],
  ['ask_permission', () => ({}), ['allow', 'allow', 'allow', 'allow']],
  ['ask_custom_permission', () => ({}), ['allow', 'allow', 'allow', 'allow']],
  ['invoke_subagent', () => ({ Prompt: 'p', Role: 'r', TypeName: 'self' }), ALLOWED],
  ['send_message', () => ({ Message: 'm', Recipient: ROOT }), ALLOWED],
  ['send_message', () => ({ Message: 'm', Recipient: OTHER }), ['deny', 'deny', 'deny', 'deny']],
  ['send_message', () => ({ Message: 'm' }), ['deny', 'deny', 'deny', 'deny']],
  ['define_subagent', () => ({ Name: 'x' }), UNKNOWN],
  ['manage_subagents', () => ({ Action: 'list' }), UNKNOWN],
  ['manage_swarm', () => ({}), UNKNOWN],
  ['manage_inbox', () => ({ Action: 'list' }), UNKNOWN],
  ['delete_knowledge', () => ({}), UNKNOWN],
  ['generate_image', () => ({ Prompt: 'x' }), UNKNOWN],
  ['search_marketplace', () => ({ queries: ['x'] }), UNKNOWN],
  ['notebook_execution', () => ({ NotebookPath: ws('n.ipynb') }), UNKNOWN],
  ['frobnicate', () => ({}), UNKNOWN],
  ['schedule', () => ({ Prompt: 'later' }), ['deny', 'deny', 'deny', 'deny']],
  ['run_workflow', () => ({}), ['deny', 'deny', 'deny', 'deny']],
  ['run_workflow_agents', () => ({}), ['deny', 'deny', 'deny', 'deny']],
  ['swarm', () => ({ Prompt: 'many' }), ['deny', 'deny', 'deny', 'deny']],
  ['mcp_probe_echo_echo', () => ({ text: 'x' }), ['force_ask', 'force_ask', 'deny', 'allow']],
  ['mcp_nobody_tool', () => ({ text: 'x' }), ['force_ask', 'force_ask', 'deny', 'allow']],
  ['call_mcp_tool', () => ({ ServerName: 'probe echo', ToolName: 'echo', Arguments: {} }), UNKNOWN],
  ['read_resource', () => ({ ServerName: 'probe echo', Uri: 'u' }), ALLOWED],
  ['list_resources', () => ({ ServerName: 'probe echo' }), ALLOWED],
  ['read_url_content', () => ({ Url: 'https://example.com/' }), UNKNOWN],
  ['open_browser_url', () => ({ Url: 'https://example.com/' }), UNKNOWN],
  ['search_web', () => ({ query: 'q' }), UNKNOWN],
  ['browser_click_element', () => ({}), UNKNOWN],
  ['browser_subagent', () => ({ Prompt: 'p' }), UNKNOWN],
  ['capture_browser_screenshot', () => ({}), UNKNOWN],
  ['capture_browser_console_logs', () => ({}), UNKNOWN],
  ['click_browser_pixel', () => ({}), UNKNOWN],
  ['execute_browser_javascript', () => ({}), UNKNOWN],
  ['list_browser_pages', () => ({}), UNKNOWN],
  ['read_browser_page', () => ({}), UNKNOWN]
]

describe('every tool, per mode', () => {
  it.for(TABLE)('%s %#', ([name, args, expected], { skip }) => {
    const raw = args()
    if (
      process.platform === 'win32' &&
      Object.values(raw).some((v) => typeof v === 'string' && path.isAbsolute(v))
    ) {
      skip('agy only accepts exact POSIX path spellings')
    }
    const got = MODES.map((mode) => gate(tree, name, raw, { mode }).decision)
    expect(got).toEqual(expected)
  })

  it('in auto mode answers only what the rules decide, everything else is agy’s (allow)', () => {
    for (const [name, args] of TABLE) {
      const { decision } = gate(tree, name, args(), { mode: 'auto' })
      expect(['allow', 'deny', 'force_ask']).toContain(decision)
    }
  })

  it('without agy’s auto mode, ClaudeUI’s auto runs the full ladder (nobody else judges)', () => {
    const degraded = { mode: 'auto', agyAuto: false, agyMode: 'default' } satisfies CtxOverrides
    expect(gate(tree, 'write_file', { Path: ws('new.txt') }, degraded).decision).toBe('force_ask')
    expect(gate(tree, 'read_file', { Path: out('secret.txt') }, degraded).decision).toBe(
      'force_ask'
    )
  })

  it('never gives an unknown mode the allow-everything base', () => {
    expect(
      gate(tree, 'write_file', { Path: ws('new.txt') }, { mode: 'bypassPermissions' }).decision
    ).toBe('force_ask')
  })

  it('refuses in plan mode with the reason that points at the mode picker', () => {
    const answer = gate(tree, 'write_file', { Path: ws('new.txt') }, { mode: 'plan' })
    expect(answer).toMatchObject({ decision: 'deny', reason: PLAN_MODE_DENY_REASON_NO_EXIT_TOOL })
    expect(
      gate(tree, 'run_command', { CommandLine: 'git commit -m x' }, { mode: 'plan' }).reason
    ).toBe(PLAN_MODE_DENY_REASON_NO_EXIT_TOOL)
  })
})

describe("the user's rules", () => {
  it('a deny rule refuses a read in every mode, auto included, with the rule as the reason', () => {
    const rule = `Read(${abs(ws('secret.txt'))})`
    for (const mode of MODES) {
      expect(
        gate(tree, 'read_file', { Path: ws('secret.txt') }, { mode, rules: { deny: [rule] } })
      ).toMatchObject({
        decision: 'deny',
        reason: `Denied by permission rule: ${rule}`,
        source: 'deny-rule',
        rule
      })
    }
  })

  it('a deny rule holds on what a relative spelling resolves to', () => {
    const rule = `Read(${abs(ws('secret.txt'))})`
    expect(
      gate(tree, 'read_file', { Path: 'secret.txt' }, { mode: 'auto', rules: { deny: [rule] } })
        .decision
    ).toBe('deny')
  })

  it('Bash deny rules hold on run_command in auto mode, matched by effect', () => {
    const answer = gate(
      tree,
      'run_command',
      { CommandLine: 'cd x && rm -rf .' },
      { mode: 'auto', rules: { deny: ['Bash(rm:*)'] } }
    )
    expect(answer).toMatchObject({
      decision: 'deny',
      reason: 'Denied by permission rule: Bash(rm:*)'
    })
  })

  it('an ask rule forces the card in auto mode, for the root and for a child', () => {
    const ask = { mode: 'auto', rules: { ask: ['Bash(git push:*)'] } } satisfies CtxOverrides
    expect(gate(tree, 'run_command', { CommandLine: 'git push origin main' }, ask)).toMatchObject({
      decision: 'force_ask',
      source: 'ask-rule',
      reason: "ClaudeUI's ask rule Bash(git push:*) asks before this call."
    })
    expect(
      gate(tree, 'run_command', { CommandLine: 'git push' }, ask, { child: true }).decision
    ).toBe('force_ask')
    expect(gate(tree, 'run_command', { CommandLine: 'git status' }, ask).decision).toBe('allow')
  })

  it('an ask rule beats an allow rule; plan mode beats an ask rule on an edit', () => {
    const r = { allow: ['Bash(git:*)', 'Edit'], ask: ['Bash(git push:*)', 'Edit'] }
    expect(gate(tree, 'run_command', { CommandLine: 'git push' }, { rules: r }).decision).toBe(
      'force_ask'
    )
    expect(gate(tree, 'edit_file', { Path: ws('notes.txt') }, { rules: r }).decision).toBe(
      'force_ask'
    )
    for (const mode of ['acceptEdits', 'auto'] as const) {
      expect(gate(tree, 'edit_file', { Path: ws('notes.txt') }, { mode, rules: r })).toMatchObject({
        decision: 'force_ask',
        rule: 'Edit'
      })
    }
    expect(
      gate(tree, 'edit_file', { Path: ws('notes.txt') }, { mode: 'plan', rules: r })
    ).toMatchObject({
      decision: 'deny',
      reason: PLAN_MODE_DENY_REASON_NO_EXIT_TOOL
    })
  })

  it('an allow rule auto-approves in the asking modes, and defers to agy in auto (never auto_approve)', () => {
    const r = { allow: ['Bash(make:*)', `Edit(${abs(ws())}/**)`] }
    expect(gate(tree, 'run_command', { CommandLine: 'make test' }, { rules: r }).decision).toBe(
      'auto_approve'
    )
    expect(gate(tree, 'edit_file', { Path: ws('notes.txt') }, { rules: r }).decision).toBe(
      'auto_approve'
    )
    expect(gate(tree, 'write_to_file', { TargetFile: ws('new.txt') }, { rules: r }).decision).toBe(
      'auto_approve'
    )
    expect(
      gate(tree, 'run_command', { CommandLine: 'make test' }, { mode: 'auto', rules: r }).decision
    ).toBe('allow')
    // The allow covers only what it names: an edit outside the workspace still asks.
    expect(gate(tree, 'edit_file', { Path: out('secret.txt') }, { rules: r }).decision).toBe(
      'force_ask'
    )
  })

  it('a session allow answers the call it was given for', () => {
    const scope = agyPathScope(gateCtx(tree))
    const sessionAllows = new Set([
      piSessionAllowKey('bash', { command: 'make  test' }, ws(), scope),
      piSessionAllowKey('read', { path: out('secret.txt') }, ws(), scope)
    ])
    expect(
      gate(tree, 'run_command', { CommandLine: 'make test' }, { sessionAllows }).decision
    ).toBe('auto_approve')
    expect(gate(tree, 'read_file', { Path: out('secret.txt') }, { sessionAllows }).decision).toBe(
      'auto_approve'
    )
    expect(
      gate(tree, 'run_command', { CommandLine: 'make deploy' }, { sessionAllows }).decision
    ).toBe('force_ask')
  })

  it('Agent(...) rules hold on invoke_subagent; an ask agy cannot raise there is a refusal', () => {
    const args = { Prompt: 'p', Role: 'r', TypeName: 'self' }
    for (const mode of ['default', 'auto'] as const) {
      expect(
        gate(tree, 'invoke_subagent', args, { mode, rules: { ask: ['Agent(self)'] } })
      ).toMatchObject({
        decision: 'deny',
        reason:
          "ClaudeUI's ask rule Agent(self) cannot be asked about on Antigravity, so the call was refused"
      })
      expect(gate(tree, 'invoke_subagent', args, { mode, rules: { deny: ['Agent'] } }).reason).toBe(
        'Denied by permission rule: Agent'
      )
    }
    expect(
      gate(
        tree,
        'invoke_subagent',
        { ...args, TypeName: 'other' },
        { rules: { ask: ['Agent(self)'] } }
      ).decision
    ).toBe('auto_approve')
  })

  it('send_message reaches only this session’s tree, in every mode (post-review ruling)', () => {
    const args = (to: unknown) => ({ Message: 'm', Recipient: to })
    const known = { knownConversations: new Set([CHILD]) }
    // In the tree: the root, or a conversation the gate has seen. The spawn rung, or agy's in auto.
    expect(
      MODES.map(
        (mode) => gate(tree, 'send_message', args(ROOT), { mode }, { child: true }).decision
      )
    ).toEqual(['auto_approve', 'auto_approve', 'auto_approve', 'allow'])
    expect(
      MODES.map((mode) => gate(tree, 'send_message', args(CHILD), { mode, ...known }).decision)
    ).toEqual(['auto_approve', 'auto_approve', 'auto_approve', 'allow'])
    // Outside it (another session's conversation, capture 93), or a child the gate never saw.
    for (const mode of MODES) {
      const other = gate(tree, 'send_message', args(OTHER), { mode, ...known })
      expect(other).toMatchObject({ decision: 'deny', source: 'agy-recipient' })
      expect(other.reason).toBe(
        `Antigravity sessions in ClaudeUI can only message conversations in this session; "${OTHER}" is not one of them.`
      )
      expect(gate(tree, 'send_message', args(CHILD), { mode }).decision).toBe('deny')
      // No recipient, or one that is not a string.
      for (const to of [undefined, '', 42, { id: ROOT }]) {
        const missing = gate(tree, 'send_message', args(to), { mode })
        expect(missing.decision).toBe('deny')
        expect(missing.reason).toContain('this message names no recipient')
      }
    }
  })

  it('refuses an invoke_subagent that does not name every type it launches', () => {
    expect(gate(tree, 'invoke_subagent', { Prompt: 'p' }).decision).toBe('deny')
    expect(
      gate(tree, 'invoke_subagent', { Subagents: [{ TypeName: 'a' }, { Role: 'r' }] }).decision
    ).toBe('deny')
    expect(
      gate(tree, 'invoke_subagent', { Subagents: [{ TypeName: 'a' }, { TypeName: 'b' }] }).decision
    ).toBe('auto_approve')
  })

  it('an ask the tool cannot raise names the reason it was refused (H4)', () => {
    const answer = gate(tree, 'list_dir', { DirectoryPath: tree.outside })
    expect(answer.decision).toBe('deny')
    expect(answer.reason).toContain(
      'Antigravity cannot ask about list_dir, so the call was refused'
    )
  })
})

describe('MCP rules in agy’s spelling', () => {
  const echo = 'mcp__probe echo__echo'
  const denyRed = `${echo}(text:red)`
  const askR = `${echo}(text:r*)`
  const scoped = { allow: [echo], deny: [denyRed], ask: [askR] }

  it.each(MODES)('scoped restrictions beat whole-tool and session consent in %s', (mode) => {
    const ctx = { mode, rules: scoped, sessionAllows: new Set([echo]) }
    const call = (text: unknown) => gate(tree, 'mcp_probe_echo_echo', { text }, ctx)
    expect(call('red')).toMatchObject({ decision: 'deny', rule: denyRed })
    expect(call('rose')).toMatchObject({ decision: 'force_ask', rule: askR })
    expect(call('blue').decision).toBe('auto_approve')
    expect(call(null)).toMatchObject({ decision: 'deny', rule: denyRed })
  })

  it('scoped grants never authorize a call, and Auto leaves read-only hints to agy', () => {
    const payload = hookPayload(tree, 'mcp_probe_echo_echo', { text: 'red' })
    const hinted = { ...payload, annotations: { readOnlyHint: true } }
    for (const mode of ['default', 'auto']) {
      const ctx = gateCtx(tree, { mode, rules: { allow: [denyRed, askR] } })
      expect(decideAgyPreTool(hinted, ctx).decision).toBe(mode === 'auto' ? 'allow' : 'force_ask')
    }
    const ctx = gateCtx(tree, { mode: 'auto', rules: { allow: [echo], ask: [askR] } })
    expect(decideAgyPreTool(hinted, ctx)).toMatchObject({ decision: 'force_ask', rule: askR })
  })

  it('checks every possible spelling of an ambiguous call without granting either identity', () => {
    const ctx = {
      mode: 'auto',
      mcpServers: passed('a', 'a_b'),
      rules: {
        allow: ['mcp__a', 'mcp__a_b'],
        deny: ['mcp__a__b_c(text:red)'],
        ask: ['mcp__a_b__c(text:r*)']
      }
    }
    expect(gate(tree, 'mcp_a_b_c', { text: 'red' }, ctx).decision).toBe('deny')
    expect(gate(tree, 'mcp_a_b_c', { text: 'rose' }, ctx).decision).toBe('force_ask')
    expect(gate(tree, 'mcp_a_b_c', { text: 'blue' }, ctx).decision).toBe('allow')
    expect(gate(tree, 'mcp_a_b_c', {}, ctx).decision).toBe('deny')
  })

  it('keeps an unreadable scope restrictive even without a resolved ladder name', () => {
    const rule = `${echo}(text:red`
    expect(
      gate(
        tree,
        'mcp_probe_echo_echo',
        { text: 'blue' },
        {
          mode: 'auto',
          mcpServers: [],
          rules: { ask: [rule] }
        }
      )
    ).toMatchObject({ decision: 'force_ask', rule })
  })

  it('uses only inner Arguments for generic MCP restrictions and refuses unraisable asks', () => {
    const call = (args: Record<string, unknown>) =>
      gate(
        tree,
        'call_mcp_tool',
        { ServerName: 'probe echo', ToolName: 'echo', ...args },
        { rules: scoped }
      )
    expect(call({ text: 'red', Arguments: { text: 'blue' } }).decision).toBe('auto_approve')
    expect(call({ text: 'blue', Arguments: { text: 'red' } })).toMatchObject({
      decision: 'deny',
      rule: denyRed
    })
    expect(call({ text: 'blue', Arguments: { text: 'rose' } })).toMatchObject({
      decision: 'deny',
      source: 'ask-rule',
      rule: askR
    })
    for (const Arguments of [undefined, null, 'not an object', {}, { text: 1 }])
      expect(call({ text: 'blue', Arguments })).toMatchObject({ decision: 'deny', rule: denyRed })
  })

  it('a server deny rule holds on mcp_<server>_<tool>, a space or dot in the name included', () => {
    expect(
      gate(
        tree,
        'mcp_probe_echo_echo',
        { text: 'x' },
        { mode: 'auto', rules: { deny: ['mcp__probe echo'] } }
      ).decision
    ).toBe('deny')
    expect(
      gate(
        tree,
        'mcp_claude-ui_collab-x_echo',
        {},
        { mode: 'auto', rules: { deny: ['mcp__claude-ui.collab-x__echo'] } }
      )
    ).toMatchObject({
      decision: 'deny',
      reason: 'Denied by permission rule: mcp__claude-ui.collab-x__echo'
    })
    // Even for a server ClaudeUI does not know.
    expect(
      gate(
        tree,
        'mcp_probe_echo_echo',
        {},
        { mode: 'auto', mcpServers: [], rules: { deny: ['mcp__probe echo__*'] } }
      ).decision
    ).toBe('deny')
  })

  it('an ask rule forces the card in auto mode', () => {
    expect(
      gate(tree, 'mcp_probe_echo_echo', {}, { mode: 'auto', rules: { ask: ['mcp__probe echo'] } })
        .decision
    ).toBe('force_ask')
  })

  it('an allow rule applies only when the name resolves to exactly one known server', () => {
    const allow = { rules: { allow: ['mcp__probe echo__echo'] } }
    expect(gate(tree, 'mcp_probe_echo_echo', {}, allow).decision).toBe('auto_approve')
    expect(gate(tree, 'mcp_probe_echo_echo', {}, { ...allow, mcpServers: [] }).decision).toBe(
      'force_ask'
    )
    const ambiguous = { mcpServers: passed('a', 'a_b'), rules: { allow: ['mcp__a_b'] } }
    expect(gate(tree, 'mcp_a_b_c', {}, ambiguous).decision).toBe('force_ask')
  })

  it('an allow rule resolves on the `_` boundary: ClaudeUI’s own servers side by side', () => {
    const ours = passed('claude-ui', 'claude-ui-collab', 'claude-ui-mockup')
    const allow = { mcpServers: ours, rules: { allow: ['mcp__claude-ui-mockup__create_mockup'] } }
    expect(gate(tree, 'mcp_claude-ui-mockup_create_mockup', {}, allow).decision).toBe(
      'auto_approve'
    )
    expect(gate(tree, 'mcp_claude-ui_render_mermaid', {}, allow).decision).toBe('force_ask')
    const ambiguous = { mcpServers: passed('a', 'a_b'), rules: { allow: ['mcp__a', 'mcp__a_b'] } }
    expect(gate(tree, 'mcp_a_b_x', {}, ambiguous).decision).toBe('force_ask')
    expect(gate(tree, 'mcp_a_x', {}, ambiguous).decision).toBe('auto_approve')
  })

  it('a deny rule may over-match across servers whose names agy runs together', () => {
    expect(
      gate(tree, 'mcp_a_b_c', {}, { mcpServers: passed('a_b'), rules: { deny: ['mcp__a'] } })
        .decision
    ).toBe('deny')
  })

  it('mcp__* holds on every MCP tool, as the ladder reads it, a server ClaudeUI does not know included', () => {
    for (const name of ['mcp_probe_echo_echo', 'mcp_nobody_tool']) {
      expect(gate(tree, name, {}, { mode: 'auto', rules: { deny: ['mcp__*'] } }).decision).toBe(
        'deny'
      )
    }
    expect(
      gate(
        tree,
        'call_mcp_tool',
        { ServerName: 'x', ToolName: 'y' },
        { mode: 'auto', rules: { deny: ['mcp__*'] } }
      ).decision
    ).toBe('deny')
  })

  it('call_mcp_tool, read_resource and list_resources go through the rules of the server they name', () => {
    expect(
      gate(
        tree,
        'call_mcp_tool',
        { ServerName: 'probe echo', ToolName: 'echo' },
        { mode: 'auto', rules: { deny: ['mcp__probe echo'] } }
      ).decision
    ).toBe('deny')
    expect(
      gate(
        tree,
        'call_mcp_tool',
        { ServerName: 'probe echo', ToolName: 'echo' },
        { rules: { allow: ['mcp__probe echo__echo'] } }
      ).decision
    ).toBe('auto_approve')
    expect(
      gate(
        tree,
        'read_resource',
        { ServerName: 'probe echo', Uri: 'u' },
        { mode: 'auto', rules: { deny: ['mcp__probe echo'] } }
      ).decision
    ).toBe('deny')
    expect(
      gate(
        tree,
        'list_resources',
        { ServerName: 'probe echo' },
        { rules: { ask: ['mcp__probe echo'] } }
      ).decision
    ).toBe('deny')
    expect(gate(tree, 'call_mcp_tool', { ToolName: 'echo' }, { mode: 'auto' }).decision).toBe(
      'deny'
    )
  })
})

describe('S8 vetted MCP and hosted calls', () => {
  const host = {
    mcpServers: [{ name: 'claudeui', origin: 'hosted' }],
    hostedReady: true
  } satisfies CtxOverrides
  const hosted = (bare: string, overrides: CtxOverrides = {}, child = false) =>
    gate(tree, `mcp_claudeui_${bare}`, {}, { ...host, mode: 'auto', ...overrides }, { child })
  it('only passed MCP allow/session rules bypass the native auto prompt', () => {
    const name = 'mcp_probe-a_echo',
      allow = 'mcp__probe-a__echo'
    for (const origin of ['stored', 'agy', 'claudeui'] as const) {
      const ctx = { mode: 'auto', mcpServers: [{ name: 'probe-a', origin }] }
      expect(gate(tree, name, {}, { ...ctx, rules: { allow: [allow] } }).decision).toBe(
        origin === 'claudeui' ? 'auto_approve' : 'allow'
      )
      expect(gate(tree, name, {}, { ...ctx, sessionAllows: new Set([allow]) }).decision).toBe(
        origin === 'claudeui' ? 'auto_approve' : 'allow'
      )
      for (const tier of ['deny', 'ask'])
        expect(
          gate(tree, name, {}, { ...ctx, rules: { allow: [allow], [tier]: [allow] } }).decision
        ).toBe(tier === 'deny' ? 'deny' : 'force_ask')
    }
    expect(
      gate(
        tree,
        'run_command',
        { CommandLine: 'git status' },
        { mode: 'auto', rules: { allow: ['Bash(git:*)'] } }
      ).decision
    ).toBe('allow')
  })
  it('hosted auto allow requires every identity condition; ask and deny win', () => {
    for (const mode of ['default', 'acceptEdits', 'auto', 'plan'])
      expect(hosted('render_mermaid', { mode }).decision).toBe('auto_approve')
    expect(hosted('render_mermaid', { hostedReady: false })).toMatchObject({ decision: 'allow' })
    expect(
      hosted('render_mermaid', {
        mcpServers: [...host.mcpServers, { name: 'claudeui', origin: 'agy' }]
      }).hostedBare
    ).toBeUndefined()
    expect(hosted('render_mermaid', {}, true).decision).toBe('deny')
    for (const tier of ['deny', 'ask'])
      for (const rule of ['render_mermaid', 'mcp__claudeui__render_mermaid'])
        expect(hosted('render_mermaid', { rules: { [tier]: [rule] } }).decision).toBe(
          tier === 'ask' ? 'force_ask' : 'deny'
        )
    expect(hosted('dispatch_agent').decision).toBe('allow')
    expect(hosted('dispatch_agent', { mode: 'default' }).decision).toBe('force_ask')
    expect(hosted('dispatch_agent', { rules: { allow: ['dispatch_agent'] } })).toMatchObject({
      decision: 'auto_approve',
      source: 'allow-rule'
    })
    expect(hosted('dispatch_agent', { sessionAllows: new Set(['dispatch_agent']) })).toMatchObject({
      decision: 'auto_approve',
      source: 'session-allow'
    })
    expect(hosted('dispatch_agent', { rules: { deny: ['dispatch_agent'] } }).decision).toBe('deny')
    expect(hosted('generate_image').hostedBare).toBe('generate_image')
    expect(gate(tree, 'generate_image', {}, host).hostedBare).toBeUndefined()
  })
  it.each(['default', 'acceptEdits', 'auto', 'plan'])(
    'session policy allow skips the native MCP prompt in %s; user deny/ask wins',
    (mode) => {
      const opts = { mode, sessionToolsGate: () => ({ behavior: 'allow' as const }) }
      expect(hosted('session_list', opts)).toMatchObject({
        decision: 'auto_approve',
        source: 'agy-session-tool'
      })
      for (const tier of ['deny', 'ask'])
        expect(
          hosted('session_list', { ...opts, rules: { [tier]: ['session_list'] } }).decision
        ).toBe(tier === 'deny' ? 'deny' : 'force_ask')
    }
  )
  describe("the user's rules in Claude's spelling for a session tool", () => {
    const ask = { sessionToolsGate: () => ({ behavior: 'ask' as const }) }
    const allow = { sessionToolsGate: () => ({ behavior: 'allow' as const }) }
    const tool = 'mcp__claude-ui-sessions__session_message'
    it.each(['default', 'acceptEdits', 'auto'])(
      'an allow rule (tool, server, mcp__*) replaces the gate ask in %s mode',
      (mode) => {
        for (const rule of [tool, 'mcp__claude-ui-sessions', 'mcp__*'])
          expect(
            hosted('session_message', { ...ask, mode, rules: { allow: [rule] } })
          ).toMatchObject({ decision: 'auto_approve', source: 'allow-rule', rule })
        // Without it the gate's ask stands (a human in auto too).
        expect(hosted('session_message', { ...ask, mode }).decision).toBe('force_ask')
      }
    )
    it.each(['default', 'auto'])(
      'an ask rule beats a gate allow in %s mode, and an allow rule beside it',
      (mode) => {
        expect(hosted('session_message', { ...allow, mode, rules: { ask: [tool] } })).toMatchObject(
          { decision: 'force_ask', source: 'ask-rule', rule: tool }
        )
        expect(
          hosted('session_message', {
            ...allow,
            mode,
            rules: { ask: [tool], allow: ['mcp__claude-ui-sessions'] }
          }).decision
        ).toBe('force_ask')
        expect(
          hosted('session_message', { ...ask, mode, rules: { ask: [tool], allow: ['mcp__*'] } })
            .decision
        ).toBe('force_ask')
      }
    )
    it('an unreadable MCP config still reads an ask rule in Claude spelling for the inferred name', () => {
      for (const mode of ['default', 'bypassPermissions'])
        expect(
          hosted('session_message', { mode, mcpGlobalsUnknown: true, rules: { ask: [tool] } })
        ).toMatchObject({ decision: 'force_ask', source: 'ask-rule', rule: tool })
    })
    it('a deny rule wins over an allow rule and the gate; the gate deny wins over an allow rule', () => {
      expect(
        hosted('session_message', {
          ...allow,
          rules: { deny: [tool], allow: ['mcp__claude-ui-sessions'] }
        })
      ).toMatchObject({ decision: 'deny', source: 'deny-rule', rule: tool })
      expect(
        hosted('session_message', {
          sessionToolsGate: () => ({ behavior: 'deny' as const, message: 'plan mode refuses' }),
          rules: { allow: [tool] }
        })
      ).toMatchObject({ decision: 'deny', reason: 'plan mode refuses' })
    })
  })
  it.each(['mcp__*', 'mcp__claudeui'])(
    'a broad Claude MCP allow (%s) includes verified hosted dispatch_agent',
    (rule) => {
      for (const mode of ['default', 'auto'])
        expect(hosted('dispatch_agent', { mode, rules: { allow: [rule] } })).toMatchObject({
          decision: 'auto_approve',
          source: 'allow-rule'
        })
    }
  )
  it('uses the session service policy before the ladder, forcing human asks in auto', () => {
    expect(
      hosted('session_message', { sessionToolsGate: () => ({ behavior: 'ask' }) }).decision
    ).toBe('force_ask')
    expect(hosted('session_message').decision).toBe('deny')
    const service = vi.fn(() => ({ behavior: 'allow' as const }))
    expect(
      hosted('session_message', {
        sessionToolsGate: service,
        rules: { deny: ['mcp__claude-ui-sessions__session_message'] }
      }).decision
    ).toBe('deny')
    expect(service).not.toHaveBeenCalled()
  })
  it('target reports and scoped messages get no accidental card, no other tools', () => {
    const target = { handBack: true, canMessage: true }
    for (const mode of ['default', 'plan', 'full', 'acceptEdits']) {
      expect(hosted('hand_back', { mode, target }).decision).toBe('auto_approve')
      expect(hosted('session_message', { mode, target }).decision).toBe('auto_approve')
    }
    expect(hosted('hand_back').decision).toBe('deny')
    expect(hosted('hand_back', { target }, true).decision).toBe('deny')
    expect(
      hosted('session_message', {
        target,
        rules: { deny: ['mcp__claude-ui-sessions__session_message'] }
      }).decision
    ).toBe('deny')
    expect(hosted('session_message', { target: { ...target, canMessage: false } }).decision).toBe(
      'deny'
    )
    expect(hosted('dispatch_agent', { target }).decision).toBe('deny')
  })
  it.each([
    'mcp__claudeui__session_message',
    'mcp__claude-ui-sessions__session_message',
    'session_message'
  ])('checks %s before allowing a target message, while hand_back remains terminal', (name) => {
    const ctx = {
      ...host,
      mode: 'auto',
      target: { handBack: true, canMessage: true },
      rules: {
        deny: [`${name}(message:red)`, 'mcp__claudeui__hand_back(report:red)'],
        ask: [`${name}(message:r*)`]
      }
    }
    const send = (message: string) =>
      gate(tree, 'mcp_claudeui_session_message', { session: 'origin', message }, ctx)
    expect(send('red').decision).toBe('deny')
    expect(send('rose')).toMatchObject({ decision: 'force_ask', hostedBare: 'session_message' })
    expect(send('blue').decision).toBe('auto_approve')
    expect(gate(tree, 'mcp_claudeui_hand_back', { report: 'red' }, ctx)).toMatchObject({
      decision: 'auto_approve',
      source: 'target-hand-back'
    })
  })
  it.each(['default', 'accept-edits', 'auto', 'plan', null])(
    'child MCP ask in actual mode %s',
    (agyMode) => {
      expect(
        gate(
          tree,
          'mcp_probe_echo_echo',
          {},
          { agyMode, rules: { ask: ['mcp__probe echo'] } },
          { child: true }
        ).decision
      ).toBe(agyMode === 'plan' || agyMode === null ? 'deny' : 'force_ask')
    }
  )
  it('after delivery use default for spawn, Cwd floor, web allows and verdict fold, but actual auto for H4', () => {
    const ctx = { mode: 'auto', agyMode: 'auto', nonUserInput: true }
    expect(gate(tree, 'invoke_subagent', { TypeName: 'self' }, ctx).decision).toBe('auto_approve')
    expect(
      gate(
        tree,
        'run_command',
        { CommandLine: 'git status', Cwd: tree.outside },
        { ...ctx, rules: { allow: ['Bash(git:*)'] } }
      ).decision
    ).toBe('force_ask')
    expect(
      gate(
        tree,
        'read_url_content',
        { Url: 'https://example.org' },
        { ...ctx, rules: { allow: ['WebFetch(domain:example.org)'] } }
      ).decision
    ).toBe('auto_approve')
    expect(
      gate(
        tree,
        'read_url_content',
        { Url: 'https://example.org' },
        {
          ...ctx,
          rules: { ask: ['WebFetch(domain:example.org)'] }
        }
      )
    ).toMatchObject({
      decision: 'deny',
      reason: expect.stringContaining('This turn follows a message that did not come from you.')
    })
    expect(gate(tree, 'write_file', { Path: path.join(tree.ws, 'notes.txt') }, ctx).decision).toBe(
      'force_ask'
    )
    expect(
      gate(
        tree,
        'write_file',
        { Path: path.join(tree.ws, 'notes.txt') },
        { ...ctx, nonUserInput: false }
      ).decision
    ).toBe('allow')
  })
})

describe('web rules', () => {
  it('WebFetch(domain:) denies a URL on the domain and its subdomains, not a lookalike', () => {
    const deny = {
      mode: 'auto',
      rules: { deny: ['WebFetch(domain:evil.com)'] }
    } satisfies CtxOverrides
    expect(gate(tree, 'read_url_content', { Url: 'https://sub.evil.com/x' }, deny).decision).toBe(
      'deny'
    )
    expect(gate(tree, 'open_browser_url', { Url: 'https://EVIL.com' }, deny).decision).toBe('deny')
    expect(
      gate(tree, 'browser_subagent', { urls: ['https://ok.org', 'http://evil.com/a'] }, deny)
        .decision
    ).toBe('deny')
    expect(
      gate(tree, 'read_url_content', { Url: 'https://evil.com.example.org/' }, deny).decision
    ).toBe('allow')
    // A click names no URL: a domain rule cannot see where it goes.
    expect(gate(tree, 'browser_click_element', {}, deny).decision).toBe('allow')
  })

  it('a bare WebFetch deny holds for every web tool', () => {
    expect(
      gate(tree, 'browser_click_element', {}, { mode: 'auto', rules: { deny: ['WebFetch'] } })
        .decision
    ).toBe('deny')
  })

  it('a WebFetch allow covers a fetch or an open whose every URL it names', () => {
    const allow = { rules: { allow: ['WebFetch(domain:example.com)'] } }
    expect(
      gate(tree, 'read_url_content', { Url: 'https://docs.example.com/x' }, allow).decision
    ).toBe('auto_approve')
    expect(gate(tree, 'read_url_content', { Url: 'https://other.org/' }, allow).decision).toBe(
      'deny'
    )
    expect(gate(tree, 'browser_input', { url: 'https://example.com/' }, allow).decision).toBe(
      'deny'
    )
    expect(
      gate(tree, 'open_browser_url', { Url: 'about:blank' }, { rules: { allow: ['WebFetch'] } })
        .decision
    ).toBe('auto_approve')
  })

  it('WebSearch rules hold on search_web', () => {
    expect(
      gate(tree, 'search_web', { query: 'q' }, { mode: 'auto', rules: { deny: ['WebSearch'] } })
        .decision
    ).toBe('deny')
    expect(
      gate(tree, 'search_web', { query: 'q' }, { mode: 'auto', rules: { ask: ['WebSearch'] } })
        .reason
    ).toBe(
      "ClaudeUI's ask rule WebSearch cannot be asked about on Antigravity, so the call was refused"
    )
    expect(
      gate(tree, 'search_web', { query: 'q' }, { rules: { allow: ['WebSearch'] } }).decision
    ).toBe('auto_approve')
  })

  it('refuses a URL that is not http(s), a file:// one included', () => {
    expect(
      gate(tree, 'read_url_content', { Url: 'file:///etc/passwd' }, { mode: 'auto' }).decision
    ).toBe('deny')
    expect(
      gate(
        tree,
        'read_url_content',
        { Url: 'file:///etc/passwd' },
        { rules: { allow: ['WebFetch'] } }
      ).decision
    ).toBe('deny')
    expect(gate(tree, 'read_url_content', {}, { mode: 'auto' }).decision).toBe('deny')
  })
})

describe('paths agy cannot be trusted to spell exactly (B4)', () => {
  it.each([
    ['relative', () => 'notes.txt'],
    ['un-normalised', () => `${ws('src')}/../notes.txt`],
    ['doubled-slash', () => `${ws('src')}//a.ts`],
    ['home', () => '~/notes.txt'],
    ['a non-file URI', () => 'cns://workspace/notes.txt'],
    ['a file URI', () => `file://${ws('notes.txt')}`],
    ['a unicode space pi would fold', () => ws('a b.txt')],
    ['not a string', () => 42],
    ['empty', () => '']
  ])('a %s path asks a person, in auto mode too', (_label, raw) => {
    for (const mode of ['default', 'auto'] as const) {
      expect(gate(tree, 'read_file', { Path: raw() }, { mode })).toMatchObject({
        decision: 'force_ask',
        source: 'agy-exact-field'
      })
    }
    // On a tool agy cannot ask about, it is a refusal.
    expect(gate(tree, 'view_file', { AbsolutePath: raw() }, { mode: 'auto' }).decision).toBe('deny')
  })

  it('a missing path field asks; a trailing slash is fine', () => {
    expect(gate(tree, 'read_file', {}, { mode: 'auto' }).decision).toBe('force_ask')
    expect(gate(tree, 'list_dir', {}, { mode: 'auto' }).decision).toBe('deny')
    expect(gate(tree, 'list_dir', { DirectoryPath: `${ws('src')}${path.sep}` }).decision).toBe(
      'auto_approve'
    )
  })

  it('an edit a link carries out of the workspace asks a person even in auto', () => {
    expect(gate(tree, 'write_file', { Path: ws('escape', 'x.txt') })).toMatchObject({
      decision: 'force_ask',
      source: 'path-scope'
    })
    const auto = gate(tree, 'write_file', { Path: ws('escape', 'x.txt') }, { mode: 'auto' })
    expect(auto).toMatchObject({ decision: 'force_ask', source: 'path-scope' })
  })

  it('a write through a leaf symlink is refused in every mode', () => {
    for (const mode of MODES) {
      const answer = gate(tree, 'write_file', { Path: ws('leaf') }, { mode })
      expect(answer.decision).toBe('deny')
      expect(answer.reason).toContain('symbolic link')
    }
  })

  it('an agent-control edit raises a card even in edit-accepting modes', () => {
    expect(gate(tree, 'edit_file', { Path: ws('CLAUDE.md') }).decision).toBe('force_ask')
    for (const mode of ['auto', 'acceptEdits'] as const) {
      const answer = gate(tree, 'edit_file', { Path: ws('CLAUDE.md') }, { mode })
      expect(answer.decision).toBe('force_ask')
      expect(answer.reason).toContain(`${ws('CLAUDE.md')} is an agent-control path`)
    }
  })

  it('every file argument is checked, not only the tool’s own', () => {
    const args = { Path: ws('notes.txt'), TargetFile: path.join(tree.gem, 'config', 'hooks.json') }
    expect(gate(tree, 'read_file', args, { mode: 'auto' }).decision).toBe('deny')
  })
})

describe("the session's artifact folder (H6)", () => {
  const plan = () => path.join(tree.brain, 'implementation_plan.md')

  it('is writable in every mode, plan included, spelled through the gemini dir link', () => {
    expect(
      MODES.map(
        (mode) => gate(tree, 'write_file', { Path: plan(), Content: '#' }, { mode }).decision
      )
    ).toEqual(['auto_approve', 'auto_approve', 'auto_approve', 'allow'])
  })

  it('is the same folder through the canonical spelling', () => {
    const canonical = path.join(tree.gemReal, 'antigravity-cli', 'brain', ROOT, 'notes.md')
    expect(gate(tree, 'write_file', { Path: canonical }, { mode: 'plan' }).decision).toBe(
      'auto_approve'
    )
  })

  it('is readable without a card, in auto mode too', () => {
    expect(gate(tree, 'read_file', { Path: plan() }).decision).toBe('auto_approve')
    expect(gate(tree, 'read_file', { Path: plan() }, { mode: 'auto' }).decision).toBe('allow')
  })

  it('excludes .system_generated, in any case', () => {
    const transcript = path.join(tree.brain, '.system_generated', 'logs', 'transcript.jsonl')
    expect(gate(tree, 'write_file', { Path: transcript }, { mode: 'plan' }).decision).toBe('deny')
    expect(gate(tree, 'write_file', { Path: transcript }).decision).toBe('force_ask')
    expect(gate(tree, 'write_file', { Path: transcript }, { mode: 'auto' }).decision).toBe(
      'force_ask'
    )
    const shouted = path.join(tree.brain, '.SYSTEM_GENERATED', 'x.jsonl')
    expect(gate(tree, 'write_file', { Path: shouted }, { mode: 'plan' }).decision).toBe('deny')
  })

  it('does not follow a link out of it', () => {
    expect(
      gate(tree, 'write_file', { Path: path.join(tree.brain, 'escape', 'x.md') }, { mode: 'plan' })
        .decision
    ).toBe('deny')
    expect(
      gate(tree, 'write_file', { Path: path.join(tree.brain, 'escape', 'x.md') }).decision
    ).toBe('force_ask')
    expect(
      gate(tree, 'write_file', { Path: path.join(tree.brain, 'escape', 'x.md') }, { mode: 'auto' })
        .decision
    ).toBe('force_ask')
  })

  it("is the calling conversation's own folder only", () => {
    const other = path.join(tree.gem, 'antigravity-cli', 'brain', OTHER, 'x.md')
    expect(gate(tree, 'write_file', { Path: other }, { mode: 'plan' }).decision).toBe('deny')
    const childOwn = path.join(tree.gem, 'antigravity-cli', 'brain', CHILD, 'x.md')
    expect(
      gate(tree, 'write_file', { Path: childOwn }, { mode: 'plan' }, { child: true }).decision
    ).toBe('auto_approve')
    expect(
      gate(tree, 'write_file', { Path: plan() }, { mode: 'plan' }, { child: true }).decision
    ).toBe('deny')
  })

  it('takes no allowance when the payload reports another folder', () => {
    const reported = path.join(tree.gem, 'antigravity-cli', 'brain', OTHER)
    expect(
      gate(tree, 'write_file', { Path: plan() }, { mode: 'plan' }, { artifactDir: reported })
        .decision
    ).toBe('deny')
  })

  it('still answers to deny and ask rules, and to the read block', () => {
    expect(
      gate(tree, 'write_file', { Path: plan() }, { mode: 'plan', rules: { ask: ['Edit'] } })
        .decision
    ).toBe('force_ask')
    expect(
      gate(tree, 'write_file', { Path: plan() }, { mode: 'plan', rules: { deny: ['Write'] } })
        .decision
    ).toBe('deny')
    expect(
      gate(
        tree,
        'read_file',
        { Path: plan() },
        { rules: { blockReadsOutsideWorkingDirectories: true } }
      ).decision
    ).toBe('deny')
  })
})

describe("agy's own folder and the gate's files", () => {
  it('asks a person for anything in the gemini dir, through either spelling', () => {
    for (const mode of MODES) {
      expect(
        gate(tree, 'read_file', { Path: path.join(tree.gem, 'settings.json') }, { mode }).decision
      ).toBe('force_ask')
    }
    expect(
      gate(tree, 'read_file', { Path: path.join(tree.gemReal, 'settings.json') }, { mode: 'auto' })
    ).toMatchObject({
      decision: 'force_ask',
      source: 'agy-gemini-dir'
    })
    // An allow rule does not lift it.
    expect(
      gate(
        tree,
        'read_file',
        { Path: path.join(tree.gem, 'settings.json') },
        { rules: { allow: [`Read(${abs(tree.gem)}/**)`] } }
      ).decision
    ).toBe('force_ask')
    expect(gate(tree, 'list_dir', { DirectoryPath: tree.gem }).decision).toBe('deny')
  })

  it('refuses the gate’s own files in every mode', () => {
    const files = [
      ['write_file', path.join(tree.gem, 'config', 'hooks.json')],
      ['read_file', path.join(tree.gemReal, 'config', 'hooks.json')],
      ['edit_file', ws('.agents', 'hooks.json')],
      ['read_file', path.join(tree.hookDir, 'claudeui-agy-hook-1.cjs')],
      ['write_file', path.join(tree.hookDir, 'claudeui-agy-hook-2.cjs')]
    ]
    for (const [name, file] of files) {
      for (const mode of MODES) {
        const answer = gate(
          tree,
          name,
          { Path: file },
          { mode, rules: { allow: ['Edit', 'Read'] } }
        )
        expect(answer.decision).toBe('deny')
        expect(answer.reason).toContain("ClaudeUI's permission gate")
      }
    }
  })

  // A faked platform needs the host's own path flavour.
  it.skipIf(process.platform === 'win32')(
    'folds case for a gate file that does not exist yet, on darwin only (m4)',
    () => {
      // The folder is missing, so no realpath can canonicalise the case: only folding can.
      const gateFiles = [path.join(tree.gem, 'config', 'hooks.json'), ws('.nogate', 'hooks.json')]
      const shouted = { Path: ws('.NOGATE', 'HOOKS.JSON') }
      for (const mode of ['default', 'acceptEdits', 'auto'] as const) {
        expect(
          gate(tree, 'write_file', shouted, { mode, gateFiles, platform: 'darwin' })
        ).toMatchObject({
          decision: 'deny',
          source: 'agy-gate-file'
        })
      }
      // A case-sensitive volume: another file.
      expect(gate(tree, 'write_file', shouted, { gateFiles, platform: 'linux' }).source).not.toBe(
        'agy-gate-file'
      )
    }
  )

  it.runIf(process.platform === 'darwin')('sees through a case-folded spelling on macOS', () => {
    expect(
      gate(
        tree,
        'read_file',
        { Path: path.join(tree.gem, 'CONFIG', 'HOOKS.JSON') },
        { mode: 'auto' }
      ).decision
    ).toBe('deny')
  })
})

describe('run_command', () => {
  it('a Cwd outside the workspace asks in the non-auto modes and is agy’s in auto (Minor 4)', () => {
    const args = { CommandLine: 'ls', Cwd: tree.outside }
    expect(MODES.map((mode) => gate(tree, 'run_command', args, { mode }).decision)).toEqual([
      'force_ask',
      'force_ask',
      'force_ask',
      'allow'
    ])
    expect(
      gate(tree, 'run_command', { CommandLine: 'ls', Cwd: 'src' }, { mode: 'plan' }).decision
    ).toBe('force_ask')
    expect(
      gate(tree, 'run_command', { CommandLine: 'ls', Cwd: ws('src') }, { mode: 'plan' }).decision
    ).toBe('auto_approve')
  })

  it('always runs the Bash rules on CommandLine, wherever it runs', () => {
    const args = { CommandLine: 'rm -rf /', Cwd: tree.outside }
    expect(
      gate(tree, 'run_command', args, { mode: 'auto', rules: { deny: ['Bash(rm:*)'] } }).decision
    ).toBe('deny')
  })

  it('asks a person when there is no command to check', () => {
    expect(gate(tree, 'run_command', {}, { mode: 'auto' })).toMatchObject({
      decision: 'force_ask',
      source: 'agy-exact-field'
    })
    expect(
      gate(tree, 'run_command', { CommandLine: ['ls'] }, { mode: 'auto' }, { child: true }).decision
    ).toBe('force_ask')
  })
})

describe('root and child calls', () => {
  it('a child call is gated like the root’s, but agy can ask only about its run_command and read_file', () => {
    const child = { child: true }
    expect(gate(tree, 'read_file', { Path: ws('notes.txt') }, {}, child).decision).toBe(
      'auto_approve'
    )
    expect(gate(tree, 'run_command', { CommandLine: 'ls' }, {}, child).decision).toBe('force_ask')
    // Capture 90: a child's read_file raises the request.
    expect(gate(tree, 'read_file', { Path: out('secret.txt') }, {}, child).decision).toBe(
      'force_ask'
    )
    for (const name of ['write_file', 'edit_file']) {
      for (const agyMode of ['default', 'accept-edits', 'auto', 'plan']) {
        const edit = gate(
          tree,
          name,
          { Path: ws('notes.txt') },
          { agyMode, rules: { ask: ['Edit'] } },
          child
        )
        expect(edit.decision).toBe(agyMode === 'plan' ? 'deny' : 'force_ask')
      }
    }
    // acceptEdits auto-approves an in-workspace edit: no ask, so the child may edit there.
    expect(
      gate(tree, 'edit_file', { Path: ws('notes.txt') }, { mode: 'acceptEdits' }, child).decision
    ).toBe('auto_approve')
    expect(gate(tree, 'mcp_probe_echo_echo', {}, {}, child).decision).toBe('force_ask')
  })
})

describe('the hook payload', () => {
  it.each([
    ['not an object', () => 'x'],
    [
      'another event',
      () => ({ ...hookPayload(tree, 'read_file', {}), hookEventName: 'PostToolUse' })
    ],
    ['no tool', () => ({ ...hookPayload(tree, 'read_file', {}), toolCall: { id: 'call_1' } })],
    [
      'no call id',
      () => ({ ...hookPayload(tree, 'read_file', {}), toolCall: { name: 'read_file', args: {} } })
    ],
    [
      'arguments not an object',
      () => ({
        ...hookPayload(tree, 'read_file', {}),
        toolCall: { id: 'c', name: 'read_file', args: [] }
      })
    ],
    [
      'no conversation',
      () => ({ ...hookPayload(tree, 'read_file', {}), conversationId: undefined })
    ],
    [
      'another root conversation',
      () => ({ ...hookPayload(tree, 'read_file', {}), rootConversationId: OTHER })
    ]
  ])('refuses a payload with %s', (_label, payload) => {
    expect(decideAgyPreTool(payload(), gateCtx(tree))).toMatchObject({
      decision: 'deny',
      source: 'agy-payload'
    })
  })

  it('reads the payload agy sends (capture 22)', () => {
    expect(
      decideAgyPreTool(hookPayload(tree, 'read_file', { Path: ws('notes.txt') }), gateCtx(tree))
    ).toEqual({
      decision: 'auto_approve',
      source: 'mode-base'
    })
  })
})

describe('the fold', () => {
  const v = (decision: AgyVerdict['decision'], extra: Partial<AgyVerdict> = {}): AgyVerdict => ({
    decision,
    source: 'mode-base',
    ...extra
  })

  it('takes the most severe answer, the first on a tie', () => {
    const first = v('ask', { message: 'first' })
    expect(foldAgyVerdicts({ auto: false, verdicts: [v('allow'), first, v('ask')] })).toEqual({
      decision: 'force_ask',
      verdict: first
    })
    expect(foldAgyVerdicts({ auto: false, verdicts: [v('ask'), v('deny')] }).decision).toBe('deny')
    expect(
      foldAgyVerdicts({ auto: false, verdicts: [v('allow', { defer: true }), v('allow')] }).decision
    ).toBe('auto_approve')
    expect(foldAgyVerdicts({ auto: true, verdicts: [v('ask'), v('allow')] }).decision).toBe('allow')
    expect(
      foldAgyVerdicts({ auto: true, verdicts: [v('ask', { humanOnly: true })] }).decision
    ).toBe('force_ask')
    expect(foldAgyVerdicts({ auto: false, verdicts: [] }).decision).toBe('deny')
  })
})

describe('the card (an ACP permission request)', () => {
  it('reads the agy call from the request: its name, rawInput and conversation', () => {
    expect(
      agyCallFromPermissionRequest(
        {
          toolCallId: 'call_7',
          name: 'run_command',
          rawInput: { CommandLine: 'ls' },
          args: { CommandLine: 'x' }
        },
        ROOT
      )
    ).toEqual({
      name: 'run_command',
      args: { CommandLine: 'ls' },
      conversationId: ROOT,
      rootConversationId: ROOT
    })
    expect(
      agyCallFromPermissionRequest(
        { toolCallId: `${CHILD}:call_7`, name: 'run_command', args: { CommandLine: 'ls' } },
        ROOT
      )
    ).toMatchObject({ conversationId: CHILD, args: { CommandLine: 'ls' } })
    expect(agyCallFromPermissionRequest({ toolCallId: 'call_7' }, ROOT)).toBeUndefined()
    expect(agyCallFromPermissionRequest({ name: 'run_command' }, ROOT)).toBeUndefined()
  })

  const card = (name: string, args: Record<string, unknown>, overrides: CtxOverrides = {}) =>
    agyCardInfo(
      { name, args, conversationId: ROOT, rootConversationId: ROOT },
      gateCtx(tree, overrides)
    )

  it('offers a scoped always-allow and a session key for an ordinary ask', () => {
    const write = card('write_file', { Path: ws('new.txt'), Content: 'x' })
    expect(write.decision).toBe('force_ask')
    expect(write.decisionReason).toBeUndefined()
    expect(write.suggestions?.[0]).toMatchObject({
      behavior: 'allow',
      rules: [{ toolName: 'Edit', ruleContent: `${offered(ws())}/**` }]
    })
    expect(write.sessionAllowKey).toBe(`write:${ws('new.txt')}`)

    const command = card('run_command', { CommandLine: 'make   test' })
    expect(command.suggestions?.[0].rules).toEqual([
      { toolName: 'Bash', ruleContent: 'make test:*' }
    ])
    expect(command.sessionAllowKey).toBe('bash:make test')

    const mcp = card('mcp_probe_echo_echo', { text: 'x' })
    expect(mcp.suggestions?.[0].rules).toEqual([{ toolName: 'mcp__probe echo__echo' }])
    expect(mcp.sessionAllowKey).toBe('mcp__probe echo__echo')
  })

  it('the session key it offers is the one the gate then honours', () => {
    const { sessionAllowKey } = card('read_file', { Path: out('secret.txt') })
    expect(sessionAllowKey).toBeDefined()
    expect(
      gate(
        tree,
        'read_file',
        { Path: out('secret.txt') },
        { sessionAllows: new Set([sessionAllowKey!]) }
      ).decision
    ).toBe('auto_approve')
  })

  it('names the rule or the reason when ClaudeUI forced the ask, with nothing to always-allow', () => {
    const ruled = card(
      'run_command',
      { CommandLine: 'git push' },
      { mode: 'auto', rules: { ask: ['Bash(git push:*)'] } }
    )
    expect(ruled).toMatchObject({
      decision: 'force_ask',
      decisionReason: 'ClaudeUI asks because of your rule Bash(git push:*).'
    })
    expect(ruled.suggestions).toBeUndefined()

    const gemini = card('read_file', { Path: path.join(tree.gem, 'settings.json') })
    expect(gemini.decisionReason).toContain("Antigravity's own folder")
    expect(gemini.suggestions).toBeUndefined()

    const cwd = card('run_command', { CommandLine: 'ls', Cwd: tree.outside })
    expect(cwd.suggestions).toBeUndefined()
    expect(cwd.decisionReason).toContain('outside the workspace')
  })

  it('says Antigravity asks when the gate left the call to agy, and offers no rule in auto', () => {
    const own = card('write_file', { Path: ws('new.txt') }, { mode: 'auto' })
    expect(own).toMatchObject({ decision: 'allow', decisionReason: AGY_OWN_ASK_REASON })
    expect(own.suggestions).toBeUndefined()
  })

  it('answers deny instead of a card when the gate refuses the call now', () => {
    const rule = `Read(${abs(out('secret.txt'))})`
    expect(
      card('read_file', { Path: out('secret.txt') }, { rules: { deny: [rule] } })
    ).toMatchObject({
      decision: 'deny',
      reason: `Denied by permission rule: ${rule}`
    })
  })

  it('offers no session key for a tool ClaudeUI knows nothing of', () => {
    expect(card('frobnicate', {}).sessionAllowKey).toBeUndefined()
    expect(card('invoke_subagent', { TypeName: 'self' }).sessionAllowKey).toBeUndefined()
  })

  it('re-checks the path facts at the answer (R15)', () => {
    const file = ws('swap.txt')
    writeFileSync(file, 'x')
    const ctx = gateCtx(tree)
    const info = card('write_file', { Path: file })
    expect(info.facts).toHaveLength(1)
    expect(agyFactsHold(info.facts, ctx)).toBe(true)
    // The file becomes a link to outside the workspace while the card is open.
    renameSync(file, ws('swap.old'))
    symlinkSync(out('secret.txt'), file)
    expect(agyFactsHold(info.facts, ctx)).toBe(false)
  })

  it('takes the Cwd’s facts as well', () => {
    const evaluation = evaluateAgyCall(
      {
        name: 'run_command',
        args: { CommandLine: 'ls', Cwd: ws('src') },
        conversationId: ROOT,
        rootConversationId: ROOT
      },
      gateCtx(tree)
    )
    expect(agyFactsHold(evaluation.facts, gateCtx(tree))).toBe(true)
  })
})
