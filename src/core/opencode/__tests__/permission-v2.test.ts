/**
 * opencode 2.x permission compilation (ADR-097 §3, S6): the ADR-022/085
 * compiler cases on the `{action, resource, effect}` shape and 2.x key table,
 * plus the session ruleset per mode, wire ordering and the wholly-denied
 * decision table. `v2ToolHidden` / `evaluateV2Call` are ports of 2.x's own
 * `whollyDisabled` / `evaluateInput`, so "hidden" and "denied" below mean what
 * the engine would do with the rules.
 */
import { describe, expect, it } from 'vitest'
import { HOSTED_TOOL_NAMES } from '../../../shared/hosted-tools'
import { SESSION_TOOL_NAMES } from '../../../shared/session-tools-description'
import type { ClaudePermissions } from '../../../shared/types'
import { agentControlEditPatterns } from '../../automode/agent-control-paths'
import { broadBashGlobs } from '../broad-bash-globs'
import { hostPrecheck } from '../host-precheck'
import { OpencodeSessionAllows } from '../session-allows'
import {
  CLAUDE_TOOL_TO_V2_ACTION,
  V1_DEAD_KEYS,
  v2ActionForV1Key,
  V2_BUILTIN_ACTIONS
} from '../permission-keys'
import {
  AUTO_MCP_CATCH_ALL,
  agentPermissionOverlay,
  asHostPrecheckRules,
  buildSessionRuleset,
  compileClaudeRulesV2,
  DIRECT_TOOL_DENY_RULES,
  DISPATCH_ASK_RULE,
  ENTER_WORKTREE_ACTION,
  EXECUTE_DENY_RULE,
  EXIT_WORKTREE_ACTION,
  externalDirectoryGates,
  HAND_BACK_ALLOW_RULE,
  HAND_BACK_DENY_RULE,
  MEDIA_ASK_RULES,
  modeGates,
  planEnforcement,
  SESSION_TOOLS_ASK_RULE,
  SESSION_TOOLS_DENY_RULE,
  THROWAWAY_RULESET,
  withoutAllowRulesV2,
  withoutMutatingAllowRulesV2,
  WORKTREE_TOOLS_DENY_RULES,
  wireOrder,
  type SessionRulesetInput,
  type V2Rule
} from '../permission-v2'
import { opencodeOwnDirAllows } from '../own-dirs'
import { absoluteSpecifier, pathResources } from '../permission-paths'
import { childSessionRuleset } from '../subagent-permissions'
import { evaluateV2Call, lastMatchingV2Rule, v2ToolHidden } from '../wildcard'

function perms(p: Partial<ClaudePermissions>): ClaudePermissions {
  return { allow: [], deny: [], ask: [], additionalDirectories: [], defaultMode: undefined, ...p }
}

const r = (action: string, effect: V2Rule['effect'], resource = '*'): V2Rule => ({
  action,
  resource,
  effect
})

/** The server's resource and versioned skill rules in emission order. */
const resourceRules = (raw: string, effect: V2Rule['effect']): V2Rule[] => [
  r('opencode_list_mcp_resources', effect, raw),
  r('opencode_read_mcp_resource', effect, `${raw}:*`),
  r('skill', effect, `${raw}:*@sha256:*`)
]

const HOME = '/home/u'

describe('the 2.x key table', () => {
  it('maps every Claude tool 1.x mapped, under the 2.x action ids', () => {
    expect(CLAUDE_TOOL_TO_V2_ACTION).toMatchObject({
      Bash: 'shell',
      Read: 'read',
      NotebookRead: 'read',
      Edit: 'edit',
      MultiEdit: 'edit',
      Write: 'edit',
      NotebookEdit: 'edit',
      Glob: 'glob',
      Grep: 'grep',
      WebFetch: 'webfetch',
      WebSearch: 'websearch',
      Task: 'subagent',
      Agent: 'subagent',
      Skill: 'skill'
    })
    // LS compiled to the 1.x `list` key, which 2.x has no tool for.
    expect(CLAUDE_TOOL_TO_V2_ACTION.LS).toBeUndefined()
  })

  it('renames 1.x keys the way upstream migrates them, and drops the dead ones', () => {
    expect(v2ActionForV1Key('bash')).toBe('shell')
    expect(v2ActionForV1Key('task')).toBe('subagent')
    for (const key of ['write', 'patch', 'apply_patch', 'multiedit'])
      expect(v2ActionForV1Key(key)).toBe('edit')
    for (const key of V1_DEAD_KEYS) expect(v2ActionForV1Key(key)).toBeNull()
    expect(v2ActionForV1Key('read')).toBe('read')
    expect(v2ActionForV1Key('lsphub_find')).toBe('lsphub_find')
  })

  it('no 2.x action the compiler emits is a dead key', () => {
    for (const action of Object.values(CLAUDE_TOOL_TO_V2_ACTION)) {
      expect(V1_DEAD_KEYS).not.toContain(action)
      expect(V2_BUILTIN_ACTIONS).toContain(action)
    }
  })
})

describe('compileClaudeRulesV2 — ADR-022 cases on the 2.x shape', () => {
  const compile = (p: Partial<ClaudePermissions>, opts = {}) =>
    compileClaudeRulesV2(perms(p), { home: HOME, ...opts })

  it('maps tool names to 2.x actions and emits allow→ask→deny order', () => {
    expect(
      compile({
        allow: ['Bash(git diff:*)', 'Read'],
        ask: ['WebFetch(domain:example.com)'],
        deny: ['Edit(secrets/**)']
      })
    ).toEqual([
      r('shell', 'allow', 'git diff*'),
      r('read', 'allow'),
      ...['http', 'https'].flatMap((scheme) =>
        ['', '/*', ':*', '#*'].map((tail) => r('webfetch', 'ask', `${scheme}://example.com${tail}`))
      ),
      r('edit', 'deny', 'secrets/**')
    ])
  })

  it('Write/MultiEdit/NotebookEdit all compile to `edit`', () => {
    const out = compile({ allow: ['Write(dist/**)', 'MultiEdit', 'NotebookEdit'] })
    expect(out).toEqual([r('edit', 'allow', 'dist/**'), r('edit', 'allow')])
  })

  it('Task and Agent compile to `subagent` with the agent id as the resource', () => {
    expect(compile({ deny: ['Task(general)'], ask: ['Agent'] })).toEqual([
      r('subagent', 'ask'),
      r('subagent', 'deny', 'general')
    ])
  })

  it('skips unmappable tools (LS included) rather than guessing; MCP rules compile to keys', () => {
    expect(compile({ allow: ['mcp__server__tool', 'SomeUnknownTool', 'LS', 'Bash'] })).toEqual([
      r('server_tool', 'allow'),
      r('shell', 'allow')
    ])
  })

  it('additionalDirectories → external_directory allows on the `<dir>/*` resource 2.x asks with', () => {
    expect(compile({ additionalDirectories: ['/extra', '/trail/', '~/notes'] })).toEqual([
      r('external_directory', 'allow', '/extra/*'),
      r('external_directory', 'allow', '/trail/*'),
      r('external_directory', 'allow', `${HOME}/notes/*`)
    ])
  })

  it('a Windows additional directory is sent with forward slashes (2.x resources are slashed)', () => {
    expect(compile({ additionalDirectories: ['D:\\extra'] })).toEqual([
      r('external_directory', 'allow', 'D:/extra/*')
    ])
    // …and still matches the ask on win32 (both sides normalise).
    const rules = compile({ additionalDirectories: ['D:\\extra'] })
    expect(evaluateV2Call(rules, 'external_directory', ['D:/extra/sub/*'], 'win32')).toBe('allow')
  })

  it('deny is emitted last so it wins under last-match-wins', () => {
    const out = compile({ allow: ['Edit(src/**)'], deny: ['Edit(src/secret.ts)'] })
    expect(out[0]).toEqual(r('edit', 'allow', 'src/**'))
    expect(out.at(-1)).toEqual(r('edit', 'deny', 'src/secret.ts'))
    expect(evaluateV2Call(out, 'edit', ['src/secret.ts'], 'linux')).toBe('deny')
    expect(evaluateV2Call(out, 'edit', ['src/ok.ts'], 'linux')).toBe('allow')
  })

  it('empty permissions → empty ruleset', () => {
    expect(compile({})).toEqual([])
  })
})

describe('compileClaudeRulesV2 — path specifiers (2.x asks relative inside the session dir, absolute outside)', () => {
  const compile = (p: Partial<ClaudePermissions>, cwd?: string) =>
    compileClaudeRulesV2(perms(p), { home: HOME, cwd })

  it('`~/x` expands to the home (2.x expands `~` only in its own config, never in a session rule)', () => {
    const rules = compile({ deny: ['Read(~/.ssh/**)'] })
    expect(rules).toEqual([r('read', 'deny', `${HOME}/.ssh/**`)])
    expect(evaluateV2Call(rules, 'read', [`${HOME}/.ssh/id_ed25519`], 'linux')).toBe('deny')
  })

  it('`//abs` is the absolute path; `./x` the relative one; `/x` and globs pass through', () => {
    expect(
      compile({ deny: ['Edit(//etc/hosts)', 'Edit(./build/**)', 'Edit(/src/**)', 'Read(*.pem)'] })
    ).toEqual([
      r('edit', 'deny', '/etc/hosts'),
      r('edit', 'deny', 'build/**'),
      r('edit', 'deny', '/src/**'),
      r('read', 'deny', '*.pem')
    ])
  })

  it('an absolute deny under the session dir also compiles to its location-relative form', () => {
    const rules = compile({ deny: ['Edit(//work/proj/secrets/**)'] }, '/work/proj')
    expect(rules).toEqual(
      expect.arrayContaining([
        r('edit', 'deny', '/work/proj/secrets/**'),
        r('edit', 'deny', 'secrets/**')
      ])
    )
    // 2.x asks with `secrets/a.txt` for a file inside the session directory.
    expect(evaluateV2Call(rules, 'edit', ['secrets/a.txt'], 'linux')).toBe('deny')
    // Outside it, the absolute path.
    expect(evaluateV2Call(rules, 'edit', ['/work/proj/secrets/a.txt'], 'linux')).toBe('deny')
    expect(
      evaluateV2Call(
        compile({ deny: ['Edit(//other/x)'] }, '/work/proj'),
        'edit',
        ['/other/x'],
        'linux'
      )
    ).toBe('deny')
  })

  it('glob/grep specifiers are PATTERN arguments, not paths: verbatim', () => {
    expect(compile({ deny: ['Glob(~/x)', 'Grep(//y)'] })).toEqual([
      r('glob', 'deny', '~/x'),
      r('grep', 'deny', '//y')
    ])
  })
})

describe('compileClaudeRulesV2 — broad shell deny/ask globs (ADR-085 §3)', () => {
  it.each(['linux', 'win32'] as const)(
    'a broader allow does not answer a reordered form of a narrower deny (%s)',
    (platform) => {
      const rules = compileClaudeRulesV2(
        perms({ allow: ['Bash(git:*)'], deny: ['Bash(git push --force:*)'] })
      )
      expect(evaluateV2Call(rules, 'shell', ['git push origin main --force'], platform)).toBe(
        'deny'
      )
      expect(evaluateV2Call(rules, 'shell', ['git status'], platform)).toBe('allow')
    }
  )

  it.each(['linux', 'win32'] as const)(
    'nor a reordered form of a narrower ask (%s)',
    (platform) => {
      const rules = compileClaudeRulesV2(
        perms({ allow: ['Bash(docker:*)'], ask: ['Bash(docker run:*)'] })
      )
      expect(evaluateV2Call(rules, 'shell', ['docker --context x run alpine'], platform)).toBe(
        'ask'
      )
      expect(evaluateV2Call(rules, 'shell', ['docker build -t runtime .'], platform)).toBe('allow')
    }
  )

  it('a deny/ask compiles to its verbatim resource, then the broad globs, all in its tier', () => {
    const out = compileClaudeRulesV2(
      perms({ ask: ['Bash(docker run:*)'], deny: ['Bash(git push --force:*)'] })
    )
    const ask = out.filter((x) => x.effect === 'ask').map((x) => x.resource)
    const deny = out.filter((x) => x.effect === 'deny').map((x) => x.resource)
    expect(ask).toEqual(['docker run*', ...broadBashGlobs('docker run:*')])
    expect(deny).toEqual(['git push --force*', ...broadBashGlobs('git push --force:*')])
    expect(new Set(deny).size).toBe(deny.length)
    expect(out.every((x) => x.action === 'shell')).toBe(true)
  })

  it('a shell allow stays verbatim (broadening an allow is an over-grant); bare Bash is one `*`', () => {
    expect(compileClaudeRulesV2(perms({ allow: ['Bash(git push --force:*)'] }))).toEqual([
      r('shell', 'allow', 'git push --force*')
    ])
    expect(compileClaudeRulesV2(perms({ deny: ['Bash'] }))).toEqual([r('shell', 'deny')])
  })

  it('a multi-statement ask is denied when ANY statement resource is denied (2.x evaluates each)', () => {
    const rules = compileClaudeRulesV2(perms({ deny: ['Bash(rm -rf:*)'] }))
    expect(evaluateV2Call(rules, 'shell', ['ls', 'rm -rf /tmp/x'], 'linux')).toBe('deny')
  })
})

describe('compileClaudeRulesV2 — MCP rules (ADR-085 §3)', () => {
  const compile = (p: Partial<ClaudePermissions>, mcpServers?: string[]) =>
    compileClaudeRulesV2(perms(p), mcpServers ? { mcpServers } : {})

  it('tool level → the exact action in every tier', () => {
    expect(
      compile({
        allow: ['mcp__lsphub__find_refs'],
        ask: ['mcp__lsphub__rename(x)'],
        deny: ['mcp__lsphub__delete_all']
      })
    ).toEqual([
      r('lsphub_find_refs', 'allow'),
      r('lsphub_rename', 'ask'),
      r('lsphub_delete_all', 'deny')
    ])
  })

  it.each(['text:red', 'text:r*'])('MCP parameter %s cannot grant unscoped access', (scope) => {
    const scoped = [
      `mcp__probe__echo(${scope})`,
      `mcp__probe(${scope})`,
      `mcp__claude-ui-media__generate_image(${scope})`,
      `mcp__claude-ui-media__*(${scope})`
    ]
    expect(compile({ allow: scoped }, ['probe'])).toEqual([])
    for (const effect of ['ask', 'deny'] as const) {
      expect(compile({ [effect]: scoped }, ['probe'])).toEqual([
        r('probe_echo', effect),
        r('probe_*', effect),
        ...resourceRules('probe', effect),
        r('claudeui_generate_image', effect),
        r('claude-ui-media_generate_image', effect),
        r('claudeui_generate_video', effect),
        r('claude-ui-media_*', effect),
        ...resourceRules('claude-ui-media', effect)
      ])
    }
  })

  it('never grants a wildcard server or an unterminated or scoped MCP rule', () => {
    const allow = [
      'mcp__*',
      'mcp__*__create_issue',
      'mcp__github__create_issue(title:red',
      'mcp__github__(title:red',
      'mcp__claude-ui-mockup__create_mockup(html:*)',
      'mcp__claude-ui-media__generate_image(prompt:red',
      'mcp__claudeui__show_mockup(directory:x)'
    ]
    expect(compile({ allow }, ['*', 'github', 'claudeui', 'claude-ui-mockup'])).toEqual([])
    const aliases = compile({
      allow: ['mcp__claude-ui-mockup__create_mockup', 'mcp__claude-ui-collab__dispatch_agent']
    })
    expect(aliases.some(({ action }) => action.startsWith('claudeui_'))).toBe(false)
  })

  it.each([true, false])(
    'a hosted alias restricts the literal server too (discovered: %s)',
    (live) => {
      const rules = compile(
        { deny: ['mcp__claude-ui-mockup__*'] },
        live ? ['claude-ui-mockup', 'other'] : ['other']
      )
      for (const action of [
        'claudeui_create_mockup',
        'claudeui_show_mockup',
        'claude-ui-mockup_other'
      ]) {
        expect(v2ToolHidden(rules, action, 'linux'), action).toBe(true)
      }
      for (const action of ['other_create_mockup', 'claudeui_render_mermaid']) {
        expect(lastMatchingV2Rule(action, '*', rules, 'linux')).toBeUndefined()
      }
    }
  )

  it('a rule on a bridged plugin server gates the call opencode asks with (mcp-catalog A7)', () => {
    // opencode keeps `-` in the namespace: `<server>_<tool>` with the bridged name.
    for (const effect of ['deny', 'ask'] as const) {
      const rules = compile({ [effect]: ['mcp__plugin_fake_srv__ping'] })
      expect(rules).toEqual([r('plugin_fake_srv_ping', effect)])
      expect(evaluateV2Call(rules, 'plugin_fake_srv_ping', ['*'], 'linux')).toBe(effect)
      expect(evaluateV2Call(rules, 'plugin_fake_srv_pong', ['*'], 'linux')).toBe('ask')
    }
    const hyphen = compile({ deny: ['mcp__plugin_ida-mcp_ida__reference'] })
    expect(evaluateV2Call(hyphen, 'plugin_ida-mcp_ida_reference', ['*'], 'linux')).toBe('deny')
  })

  it('server level deny/ask → `s_*` plus resources and skills, known server or not; allow only for a live server', () => {
    expect(compile({ ask: ['mcp__jira'], deny: ['mcp__lsphub__*'] })).toEqual([
      r('jira_*', 'ask'),
      ...resourceRules('jira', 'ask'),
      r('lsphub_*', 'deny'),
      ...resourceRules('lsphub', 'deny')
    ])
    expect(compile({ allow: ['mcp__lsphub', 'mcp__other__*'] }, ['lsphub'])).toEqual([
      r('lsphub_*', 'allow')
    ])
    expect(compile({ allow: ['mcp__lsphub'] })).toEqual([])
  })

  it.each(['ask', 'deny'] as const)(
    '%s covers versioned MCP skills, not local plugin skills',
    (effect) => {
      const rules = compile({ allow: ['Skill'], [effect]: ['mcp__my_docs'] }, [
        'my.docs',
        'my/docs',
        'my\\docs'
      ])
      for (const name of ['my_docs', 'my.docs', 'my%2Fdocs', 'my%5Cdocs']) {
        const id = `${name}:billing.refunds`
        expect(evaluateV2Call(rules, 'skill', [id, `${id}@sha256:abc`], 'linux')).toBe(effect)
        expect(evaluateV2Call(rules, 'skill', [id], 'linux')).toBe('allow')
      }
      expect(evaluateV2Call(rules, 'skill', ['other:demo@sha256:abc'], 'linux')).toBe('allow')
    }
  )

  it('a server-level ALLOW never emits a resource rule (it would widen what the model may read)', () => {
    const rules = compile({ allow: ['mcp__lsphub'] }, ['lsphub'])
    expect(rules.filter((x) => x.action.startsWith('opencode_'))).toEqual([])
  })

  it('a server-level deny/ask covers the resources of a live server its Claude name normalises to', () => {
    // Claude spells `my.docs` as `mcp__my_docs`; the engine asks with the CONFIGURED name.
    expect(compile({ deny: ['mcp__my_docs'] }, ['my.docs', 'other'])).toEqual([
      r('my_docs_*', 'deny'),
      ...resourceRules('my_docs', 'deny'),
      ...resourceRules('my.docs', 'deny')
    ])
    // The live server is named in both spellings when they coincide: no duplicate rule.
    expect(compile({ ask: ['mcp__claudeui'] }, ['claudeui'])).toEqual([
      r('claudeui_*', 'ask'),
      ...resourceRules('claudeui', 'ask')
    ])
  })

  it('a tool-level deny/ask emits no resource rule', () => {
    for (const x of compile({ deny: ['mcp__lsphub__delete_all'], ask: ['mcp__lsphub__rename'] }))
      expect(x.action).not.toBe('opencode_list_mcp_resources')
    expect(compile({ deny: ['mcp__lsphub__delete_all'] }, ['lsphub'])).toEqual([
      r('lsphub_delete_all', 'deny')
    ])
  })

  it('a server-level allow whose glob hits a 2.x built-in action is skipped; its deny is emitted', () => {
    // `opencode_*` would grant `opencode_read_mcp_resource`; `external_*` `external_directory`.
    expect(compile({ allow: ['mcp__opencode'] }, ['opencode'])).toEqual([])
    expect(compile({ allow: ['mcp__external'] }, ['external'])).toEqual([])
    expect(compile({ deny: ['mcp__external'] }, ['external'])).toEqual([
      r('external_*', 'deny'),
      ...resourceRules('external', 'deny')
    ])
    // A 1.x-only name no longer collides (`doom_loop` is gone in 2.x).
    expect(compile({ allow: ['mcp__doom'] }, ['doom'])).toEqual([r('doom_*', 'allow')])
  })

  it('names are sanitised like 2.x `McpTool.name` (`[^a-zA-Z0-9_-]` → `_`)', () => {
    expect(compile({ deny: ['mcp__a b__x.y'] })).toEqual([r('a_b_x_y', 'deny')])
  })

  it('a user MCP deny beats an earlier server-level allow', () => {
    const rules = compile({ allow: ['mcp__lsphub'], deny: ['mcp__lsphub__delete_all'] }, ['lsphub'])
    expect(evaluateV2Call(rules, 'lsphub_delete_all', ['*'], 'linux')).toBe('deny')
    expect(evaluateV2Call(rules, 'lsphub_find_refs', ['*'], 'linux')).toBe('allow')
  })

  it('a denied server’s resources are refused by the compiled rules (the engine’s own matcher)', () => {
    const rules = compile({ deny: ['mcp__my_docs'] }, ['my.docs'])
    for (const name of ['my_docs', 'my.docs']) {
      expect(evaluateV2Call(rules, 'opencode_list_mcp_resources', [name], 'linux')).toBe('deny')
      expect(
        evaluateV2Call(rules, 'opencode_read_mcp_resource', [`${name}:file:///x`], 'linux')
      ).toBe('deny')
    }
    expect(evaluateV2Call(rules, 'opencode_list_mcp_resources', ['other'], 'linux')).not.toBe(
      'deny'
    )
  })
})

describe('withoutAllowRulesV2 / withoutMutatingAllowRulesV2', () => {
  const user = compileClaudeRulesV2(
    perms({
      allow: ['Bash(git:*)', 'Edit(src/**)', 'Task(general)', 'Read', 'WebFetch', 'mcp__s__t'],
      ask: ['Bash(docker run:*)'],
      deny: ['Bash(git push --force:*)'],
      additionalDirectories: ['/extra']
    })
  )

  it('auto: every user allow goes, asks and denies stay — the additionalDirectories allows stay too', () => {
    const out = withoutAllowRulesV2(user)
    expect(out.filter((x) => x.effect === 'allow')).toEqual([
      r('external_directory', 'allow', '/extra/*')
    ])
    expect(out.filter((x) => x.effect !== 'allow')).toEqual(
      user.filter((x) => x.effect !== 'allow')
    )
  })

  it('plan: exactly the edit, shell and subagent allows go', () => {
    const out = withoutMutatingAllowRulesV2(user)
    expect(out.filter((x) => x.effect === 'allow').map((x) => x.action)).toEqual([
      'read',
      'webfetch',
      's_t',
      'external_directory'
    ])
    expect(out.filter((x) => x.effect !== 'allow')).toEqual(
      user.filter((x) => x.effect !== 'allow')
    )
  })

  it('neither mutates its input (the host keeps the full user set for provenance)', () => {
    const copy = structuredClone(user)
    withoutAllowRulesV2(user)
    withoutMutatingAllowRulesV2(user)
    expect(user).toEqual(copy)
  })
})

describe('wireOrder — whole-category denies last (re-verified for 2.x `whollyDisabled`)', () => {
  it('moves only `resource:"*"` denies to the end, keeping their order; narrow denies stay put', () => {
    const rules = [
      r('shell', 'ask'),
      r('shell', 'deny'),
      r('edit', 'deny', 'secrets/**'),
      r('lsphub_*', 'deny'),
      r('shell', 'ask', 'git*')
    ]
    expect(wireOrder(rules)).toEqual([
      r('shell', 'ask'),
      r('edit', 'deny', 'secrets/**'),
      r('shell', 'ask', 'git*'),
      r('shell', 'deny'),
      r('lsphub_*', 'deny')
    ])
  })

  it('without it a later narrow rule keeps a wholly denied tool visible; with it the tool is hidden', () => {
    const rules = [r('shell', 'deny'), r('shell', 'ask', 'git*')]
    expect(v2ToolHidden(rules, 'shell', 'linux')).toBe(false)
    expect(v2ToolHidden(wireOrder(rules), 'shell', 'linux')).toBe(true)
    // Only tightening: every call is denied either way.
    expect(evaluateV2Call(wireOrder(rules), 'shell', ['git push'], 'linux')).toBe('deny')
  })
})

describe('modeGates', () => {
  it('default (and ask / bypassPermissions / unknown / auto with the classifier off): shell, edit, webfetch and image generation ask', () => {
    const gated = [
      r('shell', 'ask'),
      r('edit', 'ask'),
      r('webfetch', 'ask'),
      r('experimental_image_generate', 'ask'),
      r('generate_image', 'ask'),
      r('generate_video', 'ask'),
      ...MEDIA_ASK_RULES,
      r('skill', 'ask', '*@sha256:*'),
      r('external_directory', 'ask')
    ]
    for (const mode of ['default', 'ask', 'bypassPermissions', 'whatever'])
      expect(modeGates(mode)).toEqual(gated)
    expect(modeGates('auto', { autoMode: false })).toEqual(gated)
    expect(modeGates('full')).toEqual(gated)
  })

  it('acceptEdits: shell, webfetch and image generation ask, edits only on the agent-control paths', () => {
    expect(modeGates('acceptEdits')).toEqual([
      r('shell', 'ask'),
      r('webfetch', 'ask'),
      r('experimental_image_generate', 'ask'),
      r('generate_image', 'ask'),
      r('generate_video', 'ask'),
      ...MEDIA_ASK_RULES,
      ...agentControlEditPatterns().map((p) => r('edit', 'ask', p)),
      r('skill', 'ask', '*@sha256:*'),
      r('external_directory', 'ask')
    ])
    expect(modeGates('autoEdit')).toEqual(modeGates('acceptEdits'))
  })

  it('acceptEdits asks on the nested `.config/git` entry and a cli.js-list file, rendered from the one table', () => {
    const edits = modeGates('acceptEdits')
      .filter((g) => g.action === 'edit')
      .map((g) => g.resource)
    expect(edits).toEqual(
      expect.arrayContaining(['*/.config/git/*', '.config/git', '*/.npmrc', '*/.idea/*'])
    )
  })

  it('plan: shell, webfetch, image generation and external_directory ask (edits are enforced after the user rules)', () => {
    expect(modeGates('plan')).toEqual([
      r('shell', 'ask'),
      r('webfetch', 'ask'),
      r('experimental_image_generate', 'ask'),
      r('generate_image', 'ask'),
      r('generate_video', 'ask'),
      ...MEDIA_ASK_RULES,
      r('skill', 'ask', '*@sha256:*'),
      r('external_directory', 'ask')
    ])
  })

  it('auto (classifier on): every edit, websearch, skill, subagent spawn and image generation ask, every MCP tool asks via the `*_*` catch-all, claudeui allowed', () => {
    const own = [r('external_directory', 'allow', '/data/opencode/tool-output/*')]
    expect(modeGates('auto', { autoMode: true, externalDirAllows: own })).toEqual([
      r('shell', 'ask'),
      r('webfetch', 'ask'),
      r('experimental_image_generate', 'ask'),
      r('generate_image', 'ask'),
      r('generate_video', 'ask'),
      r('websearch', 'ask'),
      r('skill', 'ask'),
      r('subagent', 'ask'),
      r('edit', 'ask'),
      AUTO_MCP_CATCH_ALL,
      r('claudeui_*', 'allow'),
      ...MEDIA_ASK_RULES,
      r('external_directory', 'ask'),
      ...own
    ])
  })

  it('only judged auto gates all websearch, skill and subagent calls (R3)', () => {
    const gated = (rules: V2Rule[], action: string): boolean =>
      rules.some((x) => x.action === action && x.effect === 'ask' && x.resource === '*')
    for (const action of ['websearch', 'skill', 'subagent']) {
      expect(gated(modeGates('auto', { autoMode: true }), action)).toBe(true)
      for (const mode of ['default', 'ask', 'acceptEdits', 'plan', 'full'])
        expect(gated(modeGates(mode), action)).toBe(false)
      expect(gated(modeGates('auto', { autoMode: false }), action)).toBe(false)
    }
  })

  it('no mode carries a catch-all allow (the agent supplies the baseline; children keep their own narrowing)', () => {
    for (const mode of ['default', 'acceptEdits', 'plan', 'auto'])
      for (const autoMode of [false, true])
        expect(
          modeGates(mode, { autoMode }).some(
            (x) =>
              x.effect === 'allow' &&
              (x.action === '*' || x.resource === '*') &&
              x.action !== 'claudeui_*'
          )
        ).toBe(false)
  })
})

describe('buildSessionRuleset', () => {
  const input = (over: Partial<SessionRulesetInput> = {}): SessionRulesetInput => ({
    mode: 'default',
    autoMode: false,
    permissions: perms({}),
    mcpServers: ['claudeui'],
    home: HOME,
    ...over
  })

  const hosted = [
    ['claude-ui', 'render_mermaid'],
    ['claude-ui-mockup', 'create_mockup'],
    ['claude-ui-mockup', 'show_mockup'],
    ['claude-ui-collab', 'dispatch_agent'],
    ['claude-ui-handback', 'hand_back'],
    ['claude-ui-media', 'generate_image'],
    ['claude-ui-media', 'generate_video'],
    ...SESSION_TOOL_NAMES.map((tool) => ['claude-ui-sessions', tool])
  ]

  it.each(['default', 'auto'])(
    '%s: hosted restrictions win on the wire and before session grants',
    (mode) => {
      expect(hosted.map(([, tool]) => tool).sort()).toEqual([...HOSTED_TOOL_NAMES].sort())
      for (const [server, tool] of hosted) {
        const action = `claudeui_${tool}`
        const sessionAllows = new OpencodeSessionAllows()
        sessionAllows.add(action, ['*'])
        for (const name of [
          `mcp__${server}__${tool}(html:*)`,
          `mcp__${server}__*`,
          `mcp__${server}`,
          `mcp__${server}__${tool}(title:red`
        ]) {
          for (const effect of ['ask', 'deny'] as const) {
            const permissions = perms({
              allow: ['mcp__claudeui'],
              ask: [effect === 'ask' ? name : `mcp__claudeui__${tool}`],
              deny: effect === 'deny' ? [name] : []
            })
            const { rules, userRules } = buildSessionRuleset(
              input({
                mode,
                autoMode: mode === 'auto',
                permissions,
                handBackTarget: tool === 'hand_back',
                media: { image: true, video: true }
              })
            )
            // The target's terminal report overrides asks (ADR-105 §3), not denies.
            const wire = tool === 'hand_back' ? wireOrder([...rules, HAND_BACK_ALLOW_RULE]) : rules
            const expected = tool === 'hand_back' && effect === 'ask' ? 'allow' : effect
            expect(evaluateV2Call([r('*', 'allow'), ...wire], action, ['*'], 'linux'), name).toBe(
              expected
            )
            expect(v2ToolHidden(wire, action, 'linux'), name).toBe(effect === 'deny')
            const verdict = hostPrecheck(
              { requestId: 'p', toolName: action, input: {}, patterns: ['*'] },
              {
                mode,
                rules: permissions,
                userRules: asHostPrecheckRules(userRules),
                sessionAllows
              }
            )
            expect(verdict.kind, name).toBe(effect === 'deny' ? 'deny' : 'user-ask')
          }
        }
      }
    }
  )

  it.each(['ask', 'deny'] as const)(
    'mcp__* %s covers hosted, known and undiscovered MCP servers',
    (effect) => {
      const { rules, userRules } = buildSessionRuleset(
        input({
          mode: 'auto',
          autoMode: true,
          handBackTarget: true,
          media: { image: true, video: true },
          mcpServers: ['my.docs', 'plugin_ida-mcp_ida'],
          permissions: perms({
            allow: ['mcp__my.docs', 'mcp__claudeui__list_models', 'Skill'],
            [effect]: ['mcp__*']
          })
        })
      )
      for (const action of [
        ...HOSTED_TOOL_NAMES.map((name) => `claudeui_${name}`),
        'claudeui_list_models',
        ENTER_WORKTREE_ACTION,
        EXIT_WORKTREE_ACTION,
        'my_docs_search',
        'late_server_search',
        'plugin_ida-mcp_ida_reference'
      ]) {
        expect(lastMatchingV2Rule(action, '*', userRules, 'linux')?.effect, action).toBe(effect)
        expect(evaluateV2Call(rules, action, ['*'], 'linux'), action).toBe(effect)
      }
      expect(evaluateV2Call(rules, 'opencode_list_mcp_resources', ['my.docs'], 'linux')).toBe(
        effect
      )
      expect(
        evaluateV2Call(rules, 'opencode_read_mcp_resource', ['my.docs:file:///x'], 'linux')
      ).toBe(effect)
      expect(
        evaluateV2Call(rules, 'skill', ['my.docs:demo', 'my.docs:demo@sha256:abc'], 'linux')
      ).toBe(effect)
      expect(evaluateV2Call(userRules, 'skill', ['my.docs:demo'], 'linux')).toBe('allow')
      for (const action of V2_BUILTIN_ACTIONS) {
        if (['skill', 'opencode_list_mcp_resources', 'opencode_read_mcp_resource'].includes(action))
          continue
        expect(
          lastMatchingV2Rule(action, '/actual/resource', userRules, 'linux'),
          action
        ).toBeUndefined()
      }
      expect(v2ToolHidden(rules, 'late_server_search', 'linux')).toBe(false)
      expect(v2ToolHidden(rules, 'my_docs_search', 'linux')).toBe(effect === 'deny')
    }
  )

  it.each(['ask', 'deny'] as const)(
    'an undiscovered wildcard-server %s is limited to the named MCP tool',
    (effect) => {
      const { rules } = buildSessionRuleset(
        input({
          mcpServers: [],
          permissions: perms({
            allow: ['mcp__late__create_issue', 'mcp__late__read_issue'],
            [effect]: ['mcp__*__create_issue(title:red)']
          })
        })
      )
      expect(evaluateV2Call(rules, 'late_create_issue', ['*'], 'linux')).toBe(effect)
      expect(evaluateV2Call(rules, 'late_read_issue', ['*'], 'linux')).toBe('allow')
    }
  )

  it.each(['ask', 'deny'] as const)('a malformed %s binds to the real tool only', (effect) => {
    const { rules } = buildSessionRuleset(
      input({
        mcpServers: ['github'],
        permissions: perms({
          allow: ['mcp__github'],
          [effect]: ['mcp__github__create_issue(title:red']
        })
      })
    )
    expect(evaluateV2Call(rules, 'github_create_issue', ['*'], 'linux')).toBe(effect)
    expect(evaluateV2Call(rules, 'github_create_issue_title_red', ['*'], 'linux')).toBe('allow')
    expect(evaluateV2Call(rules, 'github_read_issue', ['*'], 'linux')).toBe('allow')
  })

  it('a child retains the digest ask without reopening an agent-wide skill deny', () => {
    const { rules } = buildSessionRuleset(input())
    const versioned = ['demo', `demo@sha256:${'a'.repeat(64)}`]
    const general = childSessionRuleset(rules, [r('*', 'allow')], 'linux')
    const restricted = childSessionRuleset(rules, [r('*', 'allow'), r('skill', 'deny')], 'linux')
    expect(evaluateV2Call([r('*', 'allow'), ...general], 'skill', versioned, 'linux')).toBe('ask')
    expect(evaluateV2Call(restricted, 'skill', versioned, 'linux')).toBe('deny')
  })

  it('default: gates, user rules, the Code Mode and direct-tool denies, the dispatch and session-tools asks after the user rules', () => {
    const { rules, userRules, agent } = buildSessionRuleset(
      input({ permissions: perms({ allow: ['Bash(npm test)'] }) })
    )
    expect(agent).toBeUndefined()
    expect(userRules).toEqual([r('shell', 'allow', 'npm test')])
    expect(rules).toEqual([
      r('shell', 'ask'),
      r('edit', 'ask'),
      r('webfetch', 'ask'),
      r('experimental_image_generate', 'ask'),
      r('generate_image', 'ask'),
      r('generate_video', 'ask'),
      ...MEDIA_ASK_RULES,
      r('skill', 'ask', '*@sha256:*'),
      r('external_directory', 'ask'),
      r('shell', 'allow', 'npm test'),
      DISPATCH_ASK_RULE,
      SESSION_TOOLS_ASK_RULE,
      r('claudeui_generate_image', 'deny'),
      r('claudeui_generate_video', 'deny'),
      EXECUTE_DENY_RULE,
      ...DIRECT_TOOL_DENY_RULES,
      HAND_BACK_DENY_RULE
    ])
  })

  // ADR-105 §3: `hand_back` is on the shared hosted server, so every session of the server is
  // offered it; only a dispatch target may keep it. The interactive ruleset hides it from the
  // model in every mode (a whole-category deny), whatever the user allowed.
  it.each([
    ['default', false],
    ['acceptEdits', false],
    ['plan', false],
    ['auto', true],
    ['auto', false]
  ] as const)(
    '%s (classifier %s): claudeui_hand_back is denied and hidden for an interactive session',
    (mode, autoMode) => {
      const { rules } = buildSessionRuleset(
        input({ mode, autoMode, permissions: perms({ allow: ['mcp__claudeui'] }) })
      )
      expect(rules.at(-1)).toEqual(HAND_BACK_DENY_RULE)
      expect(evaluateV2Call(rules, 'claudeui_hand_back', ['*'], 'linux')).toBe('deny')
      expect(v2ToolHidden(rules, 'claudeui_hand_back', 'linux')).toBe(true)
      // The rest of the hosted server is untouched.
      expect(evaluateV2Call(rules, 'claudeui_render_mermaid', ['*'], 'linux')).not.toBe('deny')
    }
  )

  it("a dispatch target's ruleset (handBackTarget) carries no hand_back deny, and the allow wins in every mode", () => {
    for (const [mode, autoMode] of [
      ['default', false],
      ['acceptEdits', false],
      ['plan', false],
      ['auto', true]
    ] as const) {
      const { rules } = buildSessionRuleset(input({ mode, autoMode, handBackTarget: true }))
      expect(rules).not.toContainEqual(HAND_BACK_DENY_RULE)
      const withAllow = wireOrder([...rules, HAND_BACK_ALLOW_RULE])
      expect(evaluateV2Call(withAllow, 'claudeui_hand_back', ['*'], 'linux'), mode).toBe('allow')
      expect(v2ToolHidden(withAllow, 'claudeui_hand_back', 'linux')).toBe(false)
    }
  })

  // Slice 2: every hosted session tool asks in EVERY mode (auto allows `claudeui_*`, and a user
  // allow for the server must not un-gate them), so ClaudeUI's gate sees each call.
  it.each([
    ['default', false],
    ['acceptEdits', false],
    ['plan', false],
    ['auto', true],
    ['auto', false]
  ] as const)(
    '%s (classifier %s): every claudeui_session_* tool asks, whatever the user allowed',
    (mode, autoMode) => {
      const { rules } = buildSessionRuleset(
        input({
          mode,
          autoMode,
          permissions: perms({ allow: ['mcp__claudeui', 'mcp__claudeui__session_start'] })
        })
      )
      for (const tool of [
        'list',
        'get',
        'read',
        'message',
        'start',
        'dismiss_proposal',
        'hand_off',
        'usage',
        'stop'
      ])
        expect(evaluateV2Call(rules, `claudeui_session_${tool}`, ['*'], 'linux'), tool).toBe('ask')
      // The other hosted tools are untouched by the glob.
      expect(evaluateV2Call(rules, 'claudeui_render_mermaid', ['*'], 'linux')).not.toBe('deny')
    }
  )

  // Auto mode's gates allow `claudeui_*`; only the ask being the LAST non-deny rule keeps the
  // session tools gated there. A rule appended after it would un-gate them silently.
  it.each([
    ['default', false],
    ['acceptEdits', false],
    ['plan', false],
    ['auto', true],
    ['auto', false]
  ] as const)(
    '%s (classifier %s): the session tools ask is the last non-deny rule',
    (mode, autoMode) => {
      const { rules } = buildSessionRuleset(
        input({
          mode,
          autoMode,
          permissions: perms({ allow: ['Bash(npm test)', 'mcp__claudeui'] })
        })
      )
      const nonDeny = rules.filter((rule) => rule.effect !== 'deny')
      expect(nonDeny.at(-1)).toEqual(SESSION_TOOLS_ASK_RULE)
      if (autoMode) {
        // …and it sits after the allow it has to outrank.
        expect(rules.indexOf(SESSION_TOOLS_ASK_RULE)).toBeGreaterThan(
          rules.findIndex((rule) => rule.action === 'claudeui_*' && rule.effect === 'allow')
        )
      }
    }
  )

  it('the session tools are hidden from a subagent child, whatever its agent and parent allow', () => {
    const { rules } = buildSessionRuleset(input({ mode: 'auto', autoMode: true }))
    const explore: V2Rule[] = [r('*', 'allow')]
    const child = childSessionRuleset(rules, explore, 'linux')
    expect(child).toContainEqual(SESSION_TOOLS_DENY_RULE)
    expect(v2ToolHidden(child, 'claudeui_session_start', 'linux')).toBe(true)
    expect(evaluateV2Call(child, 'claudeui_session_message', ['*'], 'linux')).toBe('deny')
    // Its sibling hosted tools are not hidden with them.
    expect(v2ToolHidden(child, 'claudeui_render_mermaid', 'linux')).toBe(false)
  })

  describe('worktree tools (worktree parity D5, D8)', () => {
    const TOOLS = [ENTER_WORKTREE_ACTION, EXIT_WORKTREE_ACTION]
    const nonDeny = (rules: V2Rule[]) => rules.filter((rule) => rule.effect !== 'deny')
    /** What a default `{*: allow}` agent baseline puts in front of the session rules. */
    const withBaseline = (rules: V2Rule[]): V2Rule[] => [r('*', 'allow'), ...rules]

    it.each([
      ['default', false],
      ['acceptEdits', false],
      ['auto', true],
      ['auto', false]
    ] as const)('%s (classifier %s): neither tool asks or is hidden', (mode, autoMode) => {
      const { rules } = buildSessionRuleset(input({ mode, autoMode }))
      for (const tool of TOOLS) {
        expect(evaluateV2Call(withBaseline(rules), tool, ['*'], 'linux'), tool).toBe('allow')
        expect(v2ToolHidden(rules, tool, 'linux'), tool).toBe(false)
      }
    })

    it('a user deny or ask written for either tool still wins', () => {
      const { rules } = buildSessionRuleset(
        input({
          permissions: perms({
            deny: ['mcp__claudeui__enter_worktree'],
            ask: ['mcp__claudeui__exit_worktree']
          })
        })
      )
      expect(evaluateV2Call(withBaseline(rules), ENTER_WORKTREE_ACTION, ['*'], 'linux')).toBe(
        'deny'
      )
      expect(evaluateV2Call(withBaseline(rules), EXIT_WORKTREE_ACTION, ['*'], 'linux')).toBe('ask')
    })

    it('plan mode denies both, hidden, whatever the user allowed', () => {
      const { rules } = buildSessionRuleset(
        input({ mode: 'plan', permissions: perms({ allow: ['mcp__claudeui'] }) })
      )
      for (const tool of TOOLS) {
        expect(evaluateV2Call(withBaseline(rules), tool, ['*'], 'linux'), tool).toBe('deny')
        expect(v2ToolHidden(rules, tool, 'linux'), tool).toBe(true)
      }
      expect(planEnforcement()).toEqual(expect.arrayContaining([...WORKTREE_TOOLS_DENY_RULES]))
      // The other hosted tools are not hidden with them.
      expect(v2ToolHidden(rules, 'claudeui_render_mermaid', 'linux')).toBe(false)
    })

    // The transition ruleset (D5): the user's deny/ask rules for the NEW base, right after the
    // user's own rules, so the trailing asks and whole-category denies keep their place.
    it('transition rules sit after the user rules and before the trailing asks and denies; the session-tools ask stays the last non-deny', () => {
      const transition = [r('edit', 'deny', 'secrets/**'), r('shell', 'ask', 'rm *')]
      for (const [mode, autoMode] of [
        ['default', false],
        ['plan', false],
        ['auto', true]
      ] as const) {
        const { rules } = buildSessionRuleset(
          input({
            mode,
            autoMode,
            permissions: perms({ ask: ['Bash(ls:*)'] }),
            transitionRules: transition
          })
        )
        const at = (rule: V2Rule): number =>
          rules.findIndex(
            (x) =>
              x.action === rule.action && x.resource === rule.resource && x.effect === rule.effect
          )
        const userAsk = rules.findIndex((x) => x.action === 'shell' && x.resource.startsWith('ls'))
        expect(userAsk, mode).toBeGreaterThanOrEqual(0)
        // The user's non-denies, then the transition asks, then the transition denies.
        expect(at(transition[1]), mode).toBeGreaterThan(userAsk)
        expect(at(transition[0]), mode).toBeGreaterThan(at(transition[1]))
        expect(at(transition[0]), mode).toBeLessThan(rules.indexOf(DISPATCH_ASK_RULE))
        expect(at(transition[0]), mode).toBeLessThan(rules.indexOf(SESSION_TOOLS_ASK_RULE))
        expect(nonDeny(rules).at(-1), mode).toEqual(SESSION_TOOLS_ASK_RULE)
        // Whole-category denies (and only those) are still last.
        const firstWhole = rules.findIndex((x) => x.effect === 'deny' && x.resource === '*')
        expect(
          rules.slice(firstWhole).every((x) => x.effect === 'deny' && x.resource === '*'),
          mode
        ).toBe(true)
      }
    })

    it('a broad new-base ask cannot override a narrow old-base deny (deny stays after every ask)', () => {
      const repo = '/work/repo'
      const worktree = `${repo}/.claude/worktrees/x`
      const permissions = perms({ deny: [`Edit(/${repo}/secrets/**)`] })
      const base = { cwd: worktree, worktree, permissions, platform: 'linux' as const }
      const target = '../../../secrets/a.txt'
      const before = buildSessionRuleset(input(base)).rules
      expect(evaluateV2Call(before, 'edit', [target], 'linux')).toBe('deny')
      // The user's new-base rules: a blanket `Edit` ask.
      const transitionRules = compileClaudeRulesV2(perms({ ask: ['Edit'] }), {
        mcpServers: ['claudeui'],
        cwd: repo,
        worktree: repo,
        home: HOME,
        platform: 'linux'
      })
      expect(transitionRules).toContainEqual(r('edit', 'ask'))
      const during = buildSessionRuleset(input({ ...base, transitionRules })).rules
      expect(evaluateV2Call(during, 'edit', [target], 'linux')).toBe('deny')
      // …while an edit the old base never denied now asks (the new base's rule applies).
      expect(evaluateV2Call(during, 'edit', ['src/a.ts'], 'linux')).toBe('ask')
    })

    it('without transition rules the ruleset is unchanged', () => {
      expect(buildSessionRuleset(input({ transitionRules: [] })).rules).toEqual(
        buildSessionRuleset(input()).rules
      )
    })

    it('exit example: from <repo>/.claude/worktrees/x back to <repo>, an absolute user deny reaches the new base', () => {
      const repo = '/work/repo'
      const worktree = `${repo}/.claude/worktrees/x`
      const permissions = perms({ deny: [`Edit(/${repo}/secrets/**)`] })
      // What the ruleset for the worktree carries: the deny does not name `secrets/**` relative to the repo.
      const fromWorktree = buildSessionRuleset(
        input({ cwd: worktree, worktree, permissions, platform: 'linux' })
      ).rules
      expect(fromWorktree).not.toContainEqual(r('edit', 'deny', 'secrets/**'))
      const transitionRules = compileClaudeRulesV2(permissions, {
        mcpServers: ['claudeui'],
        cwd: repo,
        worktree: repo,
        home: HOME,
        platform: 'linux'
      }).filter((rule) => rule.effect !== 'allow')
      expect(transitionRules).toContainEqual(r('edit', 'deny', 'secrets/**'))
      const transition = buildSessionRuleset(
        input({ cwd: worktree, worktree, permissions, platform: 'linux', transitionRules })
      ).rules
      expect(transition).toContainEqual(r('edit', 'deny', 'secrets/**'))
      // The old base's rules stay (both bases are governed during the window).
      for (const rule of fromWorktree) expect(transition).toContainEqual(rule)
      // …and the transition adds no allow.
      const allows = (rules: V2Rule[]) => rules.filter((x) => x.effect === 'allow')
      expect(allows(transition)).toEqual(allows(fromWorktree))
    })
  })

  it('a user allow for the dispatch tool cannot un-gate it', () => {
    const { rules } = buildSessionRuleset(
      input({ permissions: perms({ allow: ['mcp__claudeui__dispatch_agent'] }) })
    )
    expect(evaluateV2Call(rules, 'claudeui_dispatch_agent', ['*'], 'linux')).toBe('ask')
  })

  it('auto: user allows are withheld from the server but kept in `userRules`', () => {
    const permissions = perms({ allow: ['Bash(git:*)'], deny: ['Bash(rm:*)'] })
    const { rules, userRules } = buildSessionRuleset(
      input({ mode: 'auto', autoMode: true, permissions, mcpServers: ['claudeui', 'jira'] })
    )
    expect(rules.filter((x) => x.effect === 'allow')).toEqual([r('claudeui_*', 'allow')])
    expect(userRules.some((x) => x.effect === 'allow')).toBe(true)
    expect(evaluateV2Call(rules, 'shell', ['git status'], 'linux')).toBe('ask')
    expect(evaluateV2Call(rules, 'jira_create', ['*'], 'linux')).toBe('ask')
    expect(evaluateV2Call(rules, 'shell', ['rm x'], 'linux')).toBe('deny')
  })

  it('auto: a spawn, a web search and a skill ask; a user deny still wins, a user allow never reaches the server', () => {
    const { rules } = buildSessionRuleset(
      input({
        mode: 'auto',
        autoMode: true,
        permissions: perms({ allow: ['Task', 'WebSearch', 'Skill(demo)'], deny: ['Task(general)'] })
      })
    )
    // An explicit ask (no match would also read as ask, but opencode's baseline allow would win then).
    expect(lastMatchingV2Rule('subagent', 'explore', rules, 'linux')).toEqual(r('subagent', 'ask'))
    expect(lastMatchingV2Rule('websearch', 'rust news', rules, 'linux')).toEqual(
      r('websearch', 'ask')
    )
    expect(lastMatchingV2Rule('skill', 'demo', rules, 'linux')).toEqual(r('skill', 'ask'))
    expect(evaluateV2Call(rules, 'subagent', ['general'], 'linux')).toBe('deny')
    expect(rules.filter((x) => x.effect === 'allow')).toEqual([r('claudeui_*', 'allow')])
  })

  it('auto: a subagent child keeps the spawn ask unless its agent wholly denies it (explore: hidden websearch/subagent)', () => {
    const { rules } = buildSessionRuleset(input({ mode: 'auto', autoMode: true }))
    const explore = [r('*', 'deny'), r('read', 'allow'), r('grep', 'allow'), r('shell', 'allow')]
    const child = childSessionRuleset(rules, explore, 'linux')
    expect(v2ToolHidden(child, 'subagent', 'linux')).toBe(true)
    expect(v2ToolHidden(child, 'websearch', 'linux')).toBe(true)
    const general = childSessionRuleset(rules, [r('*', 'allow')], 'linux')
    expect(lastMatchingV2Rule('subagent', 'explore', general, 'linux')).toEqual(
      r('subagent', 'ask')
    )
  })

  it('auto with the classifier off is gated like default (never allow-all)', () => {
    const { rules } = buildSessionRuleset(input({ mode: 'full', autoMode: false }))
    expect(evaluateV2Call(rules, 'edit', ['a.ts'], 'linux')).toBe('ask')
  })

  it('plan: the plan agent, edit wholly denied, `general` denied — a user rule cannot re-open them', () => {
    const permissions = perms({
      allow: ['Edit', 'Bash(git:*)', 'Task(general)', 'Read'],
      ask: ['Edit(docs/**)', 'Task']
    })
    const { rules, agent } = buildSessionRuleset(input({ mode: 'plan', permissions }))
    expect(agent).toBe('plan')
    expect(v2ToolHidden(rules, 'edit', 'linux')).toBe(true)
    expect(evaluateV2Call(rules, 'edit', ['docs/a.md'], 'linux')).toBe('deny')
    expect(evaluateV2Call(rules, 'subagent', ['general'], 'linux')).toBe('deny')
    expect(evaluateV2Call(rules, 'subagent', ['explore'], 'linux')).toBe('ask')
    // Shell asks; the host judges read-only-ness per command (and applies the git allow there).
    expect(evaluateV2Call(rules, 'shell', ['git status'], 'linux')).toBe('ask')
    expect(evaluateV2Call(rules, 'read', ['a.ts'], 'linux')).toBe('allow')
  })

  it('equal input → equal output (the caller can skip an unchanged PATCH)', () => {
    const a = buildSessionRuleset(input({ permissions: perms({ deny: ['Bash(rm:*)'] }) }))
    const b = buildSessionRuleset(input({ permissions: perms({ deny: ['Bash(rm:*)'] }) }))
    expect(JSON.stringify(a.rules)).toBe(JSON.stringify(b.rules))
  })

  it('every mode: `execute` (Code Mode, ungated fetch) is hidden; no narrow deny became an ask', () => {
    const permissions = perms({ deny: ['Bash(git push --force:*)', 'Edit(secrets/**)'] })
    for (const [mode, autoMode] of [
      ['default', false],
      ['acceptEdits', false],
      ['plan', false],
      ['auto', true],
      ['auto', false]
    ] as const) {
      const { rules } = buildSessionRuleset(input({ mode, autoMode, permissions }))
      expect(v2ToolHidden(rules, 'execute', 'linux')).toBe(true)
      expect(rules).toContainEqual(r('shell', 'deny', 'git push --force*'))
      expect(evaluateV2Call(rules, 'shell', ['git push origin main --force'], 'linux')).toBe('deny')
    }
  })
})

// `execute` hidden (every mode, above) no longer removes the Code Mode tools: 2.2.0 offers them
// as DIRECT tools instead (`core/src/tool.ts` `snapshot`), and most of them run with no
// permission check of their own. So the families ClaudeUI does not want a model to reach are
// wholly denied, last, which is also what hides them (`whollyDisabled`).
describe('the direct opencode_* tools (reachable since 2.2.0)', () => {
  const build = (mode: string, p: Partial<ClaudePermissions> = {}, autoMode?: boolean) =>
    buildSessionRuleset({
      mode,
      autoMode: autoMode ?? mode === 'auto',
      permissions: perms(p),
      mcpServers: ['claudeui', 'opencode'],
      home: HOME
    }).rules

  // `tool/plugin/opencode.ts` at v2.2.6: these carry no permission check (`worktree_remove` is
  // the exception — it asks `edit`, below; `session_move` asks `external_directory` for a
  // destination outside the project), so only a deny can stop them.
  const direct = [
    'classify',
    'cancel',
    'wait',
    'request_secret',
    'opencode_session_create',
    'opencode_session_prompt',
    'opencode_session_interrupt',
    'opencode_session_rename',
    'opencode_session_move',
    'opencode_worktree_create',
    'opencode_worktree_list',
    'opencode_artifact_create',
    'opencode_artifact_read',
    'opencode_artifact_update',
    'opencode_artifact_delete',
    // 2.3.2 renamed the schedules to automations (`tool/plugin/automation.ts`); an older
    // server's schedule tools stay denied.
    'opencode_automation_create',
    'opencode_automation_list',
    'opencode_automation_pause',
    'opencode_automation_resume',
    'opencode_automation_delete',
    'opencode_schedule_create',
    'opencode_schedule_list',
    'opencode_schedule_pause',
    'opencode_schedule_resume',
    'opencode_schedule_delete',
    // 2.4.0 moved the automations to top-level ids (on by default), dropped
    // `opencode_watch_mcp_event` for `opencode_list_mcp_events` and added `machine_list`.
    'automation_create',
    'automation_update',
    'automation_list',
    'automation_pause',
    'automation_resume',
    'automation_delete',
    'opencode_list_mcp_events',
    // The flagged machines tools (2.4.3): exact ids, `cd` has no `_` for auto mode's `*_*` to catch.
    'machine_list',
    'machine_copy',
    'machine_move',
    'machine_forward',
    'machine_unforward',
    'cd',
    // Console watches wake the session on outside events with nothing from the user.
    'console_watch_watch',
    'console_watch_unwatch',
    'console_watch_watches',
    'console_watch_events'
  ]

  it.each([
    ['default', undefined],
    ['acceptEdits', undefined],
    ['auto', true],
    ['auto', false],
    ['plan', undefined],
    ['bypassPermissions', undefined]
  ] as const)(
    '%s (autoMode %s): every session/worktree/artifact/automation/schedule tool is denied and hidden, whatever the user allows',
    (mode, autoMode) => {
      // Even a user allow/ask naming the exact tool action cannot re-open them: the deny is last.
      const rules = build(
        mode,
        {
          allow: [
            'mcp__opencode__session_rename',
            'mcp__opencode__worktree_create',
            'mcp__opencode__automation_create'
          ],
          ask: ['mcp__opencode__schedule_create', 'mcp__opencode__automation_list']
        },
        autoMode
      )
      for (const tool of direct) {
        expect(evaluateV2Call(rules, tool, ['*'], 'linux')).toBe('deny')
        expect(v2ToolHidden(rules, tool, 'linux')).toBe(true)
      }
      // ... and the user's allow was never even emitted for a built-in action (its ask is).
      expect(rules.some((x) => x.action.startsWith('opencode_') && x.effect === 'allow')).toBe(
        false
      )
    }
  )

  it('`opencode_worktree_remove` is an `edit` call, so the edit ladder decides it (not the family rule)', () => {
    // `tool/plugin/opencode.ts`: `options.permission: "edit"`, and it asserts `edit` itself, so
    // `whollyDisabled("edit")` is the visibility check the engine runs for it.
    expect(v2ToolHidden(build('default'), 'edit', 'linux')).toBe(false)
    expect(evaluateV2Call(build('default'), 'edit', ['../wt'], 'linux')).toBe('ask')
    expect(v2ToolHidden(build('plan'), 'edit', 'linux')).toBe(true)
  })

  it('leaves the read-only tools alone: `opencode_models`, the MCP resource tools', () => {
    for (const mode of ['default', 'acceptEdits', 'plan', 'auto']) {
      const rules = build(mode)
      for (const tool of [
        'opencode_models',
        'opencode_list_mcp_resources',
        'opencode_read_mcp_resource'
      ]) {
        expect(v2ToolHidden(rules, tool, 'linux')).toBe(false)
        expect(evaluateV2Call(rules, tool, ['*'], 'linux')).not.toBe('deny')
      }
    }
  })

  it('a dispatch target gets the same denies (its own ruleset is built the same way)', () => {
    const { rules } = buildSessionRuleset({
      mode: 'default',
      autoMode: false,
      permissions: perms({}),
      mcpServers: ['claudeui'],
      home: HOME,
      handBackTarget: true
    })
    for (const tool of direct) expect(v2ToolHidden(rules, tool, 'linux')).toBe(true)
  })

  it('the names are in V2_BUILTIN_ACTIONS, so a server-level MCP allow cannot grant them', () => {
    for (const tool of [
      ...direct,
      'opencode_worktree_remove',
      'opencode_models',
      'experimental_image_generate'
    ])
      expect(V2_BUILTIN_ACTIONS).toContain(tool)
  })
})

// `experimental_image_generate` (`tool/plugin/image-generate.ts`, on by default since 2.2.2) is a
// DIRECT tool that asks `experimental_image_generate` with the `provider/model` it bills: a paid
// model call the model may start on its own, so it is gated exactly like `webfetch`.
describe('experimental_image_generate (a paid model call, gated like webfetch)', () => {
  const build = (mode: string, p: Partial<ClaudePermissions> = {}, autoMode?: boolean) =>
    buildSessionRuleset({
      mode,
      autoMode: autoMode ?? mode === 'auto',
      permissions: perms(p),
      mcpServers: ['claudeui', 'opencode'],
      home: HOME
    }).rules

  it.each([
    ['default', false],
    ['acceptEdits', false],
    ['auto', true],
    ['auto', false],
    ['bypassPermissions', false]
  ] as const)('%s (autoMode %s): asks, like webfetch', (mode, autoMode) => {
    // Webfetch's own verdict for the same mode, so the two cannot drift apart.
    expect(
      evaluateV2Call(
        build(mode, {}, autoMode),
        'experimental_image_generate',
        ['openai/gpt-image-2'],
        'linux'
      )
    ).toBe(
      evaluateV2Call(build(mode, {}, autoMode), 'webfetch', ['https://example.com/x'], 'linux')
    )
    expect(
      evaluateV2Call(
        build(mode, {}, autoMode),
        'experimental_image_generate',
        ['openai/gpt-image-2'],
        'linux'
      )
    ).toBe('ask')
    expect(v2ToolHidden(build(mode, {}, autoMode), 'experimental_image_generate', 'linux')).toBe(
      false
    )
  })

  it('plan: wholly denied and hidden after the user rules, so a user allow cannot re-open it', () => {
    const rules = build('plan', { allow: ['mcp__experimental__image_generate'] })
    expect(planEnforcement()).toContainEqual(r('experimental_image_generate', 'deny'))
    expect(
      evaluateV2Call(rules, 'experimental_image_generate', ['openai/gpt-image-2'], 'linux')
    ).toBe('deny')
    expect(v2ToolHidden(rules, 'experimental_image_generate', 'linux')).toBe(true)
  })

  it('a user deny wins in every other mode; a user ask keeps it asking', () => {
    for (const mode of ['default', 'acceptEdits', 'plan', 'auto']) {
      expect(
        evaluateV2Call(
          build(mode, { deny: ['mcp__experimental__image_generate'] }),
          'experimental_image_generate',
          ['openai/gpt-image-2'],
          'linux'
        )
      ).toBe('deny')
      expect(
        evaluateV2Call(
          build(mode, { ask: ['mcp__experimental__image_generate'] }),
          'experimental_image_generate',
          ['openai/gpt-image-2'],
          'linux'
        )
      ).toBe(mode === 'plan' ? 'deny' : 'ask')
    }
  })
})

// 2.4.0 renamed `experimental_image_generate` to `generate_image` (config files only map the old
// name, so a session rule naming it is inert) and added `generate_video`: same gating for all three.
describe('generate_image / generate_video (2.4.0 media tools, gated like the old image tool)', () => {
  // The build agent's `{*: allow}` baseline goes first, as on the server: without it an
  // unmatched call already evaluates to `ask`, and the ask case could not fail.
  const build = (mode: string, autoMode?: boolean) => [
    r('*', 'allow'),
    ...buildSessionRuleset({
      mode,
      autoMode: autoMode ?? mode === 'auto',
      permissions: perms({}),
      mcpServers: ['claudeui'],
      home: HOME
    }).rules
  ]

  it.each([
    ['default', false],
    ['acceptEdits', false],
    ['auto', true],
    ['auto', false],
    ['bypassPermissions', false]
  ] as const)('%s (autoMode %s): asks and stays visible', (mode, autoMode) => {
    for (const tool of ['generate_image', 'generate_video']) {
      expect(evaluateV2Call(build(mode, autoMode), tool, ['openai/gpt-image-2'], 'linux')).toBe(
        'ask'
      )
      expect(v2ToolHidden(build(mode, autoMode), tool, 'linux')).toBe(false)
    }
  })

  it('plan: denied and hidden', () => {
    for (const tool of ['generate_image', 'generate_video']) {
      expect(evaluateV2Call(build('plan'), tool, ['openai/gpt-image-2'], 'linux')).toBe('deny')
      expect(v2ToolHidden(build('plan'), tool, 'linux')).toBe(true)
    }
  })

  it('both are built-in actions, so a server-level MCP allow cannot grant them', () => {
    expect(V2_BUILTIN_ACTIONS).toEqual(expect.arrayContaining(['generate_image', 'generate_video']))
  })
})

describe('2.4.0 direct tools are hidden by exact id, never by glob', () => {
  it('a user MCP server named `automation` or `machine` keeps its own tools visible', () => {
    for (const mode of ['default', 'auto', 'plan']) {
      const { rules } = buildSessionRuleset({
        mode,
        autoMode: mode === 'auto',
        permissions: perms({}),
        mcpServers: ['claudeui', 'automation', 'machine'],
        home: HOME
      })
      for (const tool of [
        'automation_search',
        'automation_update_status',
        'automation_run',
        'machine_status',
        'request_status',
        'cancel_job',
        'wait_job',
        'classify_text'
      ])
        expect(v2ToolHidden(rules, tool, 'linux')).toBe(false)
      expect(v2ToolHidden(rules, 'automation_create', 'linux')).toBe(true)
      for (const id of [
        'machine_list',
        'machine_copy',
        'machine_forward',
        'machine_unforward',
        'cd'
      ])
        expect(v2ToolHidden(rules, id, 'linux')).toBe(true)
    }
  })

  it('a server-level allow for a server named `automation` is not emitted (collision guard)', () => {
    const { rules } = buildSessionRuleset({
      mode: 'default',
      autoMode: false,
      permissions: perms({ allow: ['mcp__automation'] }),
      mcpServers: ['claudeui', 'automation'],
      home: HOME
    })
    expect(rules.some((x) => x.effect === 'allow' && x.action.startsWith('automation_'))).toBe(
      false
    )
  })
})

describe('the wholly-denied decision table', () => {
  const build = (p: Partial<ClaudePermissions>, mode = 'default', mcpServers = ['claudeui']) =>
    buildSessionRuleset({
      mode,
      autoMode: mode === 'auto',
      permissions: perms(p),
      mcpServers,
      home: HOME
    }).rules

  it.each([
    ['Bash', 'shell'],
    ['Edit', 'edit'],
    ['Write', 'edit'],
    ['WebFetch', 'webfetch'],
    ['WebSearch', 'websearch'],
    ['Read', 'read'],
    ['Glob', 'glob'],
    ['Grep', 'grep'],
    ['Task', 'subagent'],
    ['Skill', 'skill'],
    ['mcp__lsphub__delete_all', 'lsphub_delete_all'],
    ['mcp__lsphub', 'lsphub_find_refs']
  ])('a user deny on the whole tool `%s` hides `%s` (Claude Code parity)', (claude, toolId) => {
    // A later narrow ask or allow on the same tool must not keep it visible.
    for (const mode of ['default', 'acceptEdits', 'plan', 'auto'])
      expect(
        v2ToolHidden(
          build({ deny: [claude], ask: [`${claude}(x)`], allow: [`${claude}(y)`] }, mode, [
            'claudeui',
            'lsphub'
          ]),
          toolId,
          'linux'
        )
      ).toBe(true)
  })

  it('a NARROW user deny keeps the tool visible and denies the call server-side (not an ask)', () => {
    for (const mode of ['default', 'acceptEdits', 'plan', 'auto']) {
      const rules = build({ deny: ['Bash(rm:*)', 'WebFetch(domain:evil.example)'] }, mode)
      expect(v2ToolHidden(rules, 'shell', 'linux')).toBe(false)
      expect(evaluateV2Call(rules, 'shell', ['rm -rf x'], 'linux')).toBe('deny')
      expect(v2ToolHidden(rules, 'webfetch', 'linux')).toBe(false)
      expect(evaluateV2Call(rules, 'webfetch', ['https://evil.example/x'], 'linux')).toBe('deny')
    }
  })

  it('mode gates never hide a tool; plan mode hides edit/write/patch only', () => {
    for (const mode of ['default', 'acceptEdits', 'auto']) {
      const rules = build({}, mode)
      for (const tool of ['shell', 'edit', 'webfetch', 'read', 'subagent', 'question'])
        expect(v2ToolHidden(rules, tool, 'linux')).toBe(false)
    }
    const plan = build({}, 'plan')
    expect(v2ToolHidden(plan, 'edit', 'linux')).toBe(true)
    for (const tool of ['shell', 'webfetch', 'read', 'subagent', 'question'])
      expect(v2ToolHidden(plan, tool, 'linux')).toBe(false)
  })

  it('the throwaway ruleset hides every tool', () => {
    for (const tool of ['shell', 'edit', 'read', 'question', 'subagent', 'execute', 'x_y'])
      expect(v2ToolHidden(THROWAWAY_RULESET, tool, 'linux')).toBe(true)
  })
})

describe('agentPermissionOverlay (the S2 `agents.<name>.permissions` seam)', () => {
  it('only the built-in `plan` agent, denying the `general` subagent (kept out of its list)', () => {
    expect(agentPermissionOverlay()).toEqual({ plan: [r('subagent', 'deny', 'general')] })
  })
})

describe('asHostPrecheckRules', () => {
  it('is the same rule in the host pre-check shape, matched by the same globs', () => {
    const rules = [r('shell', 'deny', 'rm *'), r('edit', 'ask')]
    const host = asHostPrecheckRules(rules)
    expect(host).toEqual([
      { permission: 'shell', pattern: 'rm *', action: 'deny' },
      { permission: 'edit', pattern: '*', action: 'ask' }
    ])
    expect(lastMatchingV2Rule('shell', 'rm -rf x', rules, 'linux')).toEqual(rules[0])
  })
})

// ── Review fixes (2026-10-06) ────────────────────────────────────────────────

describe('path deny/ask rules cover every spelling 2.x asks with (review #1)', () => {
  // What the engine evaluates: the agent's defaults, then the session's rules.
  const AGENT = [r('*', 'allow'), r('external_directory', 'ask'), r('read', 'ask', '*.env')]
  const evalIn = (
    p: Partial<ClaudePermissions>,
    action: string,
    resource: string,
    cwd: string,
    extra: Partial<SessionRulesetInput> = {}
  ) =>
    evaluateV2Call(
      [
        ...AGENT,
        ...buildSessionRuleset({
          mode: 'acceptEdits',
          autoMode: false,
          permissions: perms(p),
          mcpServers: ['claudeui'],
          home: HOME,
          cwd,
          ...extra
        }).rules
      ],
      action,
      [resource],
      'darwin'
    )

  // The review probe's cases (`.cache/review-s4s6/probe-paths.ts`): each was `allow` before.
  it.each([
    ['Read(//repo/secrets/**)', 'read', '../secrets/k.pem', '/repo/pkg'],
    ['Edit(//repo/secrets/**)', 'edit', '../secrets/k.pem', '/repo/pkg'],
    ['Read(/secrets/**)', 'read', 'secrets/k.pem', '/repo'],
    ['Read(**/creds.json)', 'read', 'creds.json', '/repo'],
    ['Edit(//**/prod.yaml)', 'edit', 'cfg/prod.yaml', '/repo'],
    ['Read(//repo/secrets/**)', 'read', 'secrets/k.pem', '/repo']
  ])('deny %s blocks %s %s with cwd %s', (rule, action, resource, cwd) => {
    expect(evalIn({ deny: [rule] }, action, resource, cwd)).toBe('deny')
  })

  it('a worktree two levels up, an absolute or settings-relative rule, and the absolute form itself', () => {
    const cwd = '/repo/apps/web'
    expect(evalIn({ deny: ['Edit(//repo/secrets/**)'] }, 'edit', '../../secrets/k', cwd)).toBe(
      'deny'
    )
    expect(evalIn({ deny: ['Edit(//repo/secrets/**)'] }, 'edit', '/repo/secrets/k', cwd)).toBe(
      'deny'
    )
    // `/x` is relative to the project: the worktree root, when the caller knows it.
    expect(
      evalIn({ deny: ['Read(/secrets/**)'] }, 'read', '../../secrets/k', cwd, { worktree: '/repo' })
    ).toBe('deny')
    // …and the session directory either way.
    expect(evalIn({ deny: ['Read(/local/**)'] }, 'read', 'local/x', cwd)).toBe('deny')
  })

  it('`**/` also matches zero directories, at the start or in the middle', () => {
    expect(evalIn({ deny: ['Read(**/creds.json)'] }, 'read', 'a/b/creds.json', '/repo')).toBe(
      'deny'
    )
    expect(evalIn({ deny: ['Edit(src/**/gen.ts)'] }, 'edit', 'src/gen.ts', '/repo')).toBe('deny')
    expect(evalIn({ deny: ['Edit(//**/prod.yaml)'] }, 'edit', 'prod.yaml', '/repo/pkg')).toBe(
      'deny'
    )
    expect(
      evalIn({ deny: ['Edit(//**/prod.yaml)'] }, 'edit', '../cfg/prod.yaml', '/repo/pkg')
    ).toBe('deny')
    expect(evalIn({ deny: ['Edit(//**/prod.yaml)'] }, 'edit', '/etc/prod.yaml', '/repo/pkg')).toBe(
      'deny'
    )
  })

  it('ask rules are just as conservative', () => {
    expect(evalIn({ ask: ['Read(//repo/secrets/**)'] }, 'read', '../secrets/k', '/repo/pkg')).toBe(
      'ask'
    )
  })

  it('the extra forms deny nothing else: a same-named dir under the cwd is not the repo’s', () => {
    expect(evalIn({ deny: ['Edit(//repo/secrets/**)'] }, 'edit', 'secrets/x', '/repo/pkg')).toBe(
      'allow'
    )
  })

  it('a Windows drive path: backslashes, drive root, case folded on win32', () => {
    const resources = pathResources(
      'C:\\Repo\\secrets\\**',
      { cwd: 'c:/repo/pkg', caseInsensitive: true },
      true
    )
    expect(resources).toEqual(expect.arrayContaining(['C:/Repo/secrets/**', '../secrets/**']))
    expect(
      evaluateV2Call(
        resources.map((x) => r('edit', 'deny', x)),
        'edit',
        ['../secrets/k'],
        'win32'
      )
    ).toBe('deny')
  })

  it('allows stay precise: never widened to `../` forms, zero-dir forms or a resolved `/x`', () => {
    expect(
      compileClaudeRulesV2(perms({ allow: ['Edit(//repo/src/**)', 'Read(**/x)', 'Read(/y)'] }), {
        cwd: '/repo/pkg',
        home: HOME,
        worktree: '/repo'
      })
    ).toEqual([
      r('edit', 'allow', '/repo/src/**'),
      r('read', 'allow', '**/x'),
      r('read', 'allow', '/y')
    ])
  })
})

describe('MCP allows never land on a built-in action (review #9)', () => {
  it('a tool-level allow whose action is a built-in is refused; its deny is kept', () => {
    expect(
      compileClaudeRulesV2(
        perms({ allow: ['mcp__external__directory', 'mcp__opencode__models'] }),
        {
          mcpServers: ['external', 'opencode']
        }
      )
    ).toEqual([])
    expect(compileClaudeRulesV2(perms({ deny: ['mcp__external__directory'] }))).toEqual([
      r('external_directory', 'deny')
    ])
    // An ordinary tool-level allow is unaffected.
    expect(compileClaudeRulesV2(perms({ allow: ['mcp__lsphub__find'] }))).toEqual([
      r('lsphub_find', 'allow')
    ])
  })
})

describe('auto mode (review #10)', () => {
  // What the engine evaluates: the agent's own baseline first, then the session's rules.
  const BASELINE = [r('*', 'allow'), r('external_directory', 'ask')]
  const auto = (p: Partial<ClaudePermissions> = {}, extra: Partial<SessionRulesetInput> = {}) => [
    ...BASELINE,
    ...buildSessionRuleset({
      mode: 'auto',
      autoMode: true,
      permissions: perms(p),
      mcpServers: ['claudeui'],
      home: HOME,
      ...extra
    }).rules
  ]

  it('(a) the additionalDirectories allows survive the allow strip', () => {
    const rules = auto({ additionalDirectories: ['/extra'], allow: ['Read'] })
    expect(evaluateV2Call(rules, 'external_directory', ['/extra/sub/*'], 'linux')).toBe('allow')
    expect(evaluateV2Call(rules, 'external_directory', ['/other/*'], 'linux')).toBe('ask')
  })

  it('(b) an MCP server unknown when the rules were built asks; claudeui tools stay allowed, dispatch asks', () => {
    const rules = auto()
    expect(evaluateV2Call(rules, 'late_server_tool', ['*'], 'linux')).toBe('ask')
    expect(evaluateV2Call(rules, 'my-srv_do', ['*'], 'linux')).toBe('ask')
    expect(evaluateV2Call(rules, 'claudeui_render_mermaid', ['*'], 'linux')).toBe('allow')
    expect(evaluateV2Call(rules, 'claudeui_dispatch_agent', ['*'], 'linux')).toBe('ask')
    // A user MCP deny still wins; built-ins without `_` are untouched by the catch-all.
    expect(evaluateV2Call(auto({ deny: ['mcp__late'] }), 'late_x', ['*'], 'linux')).toBe('deny')
    expect(evaluateV2Call(rules, 'read', ['a.ts'], 'linux')).toBe('allow') // the agent's baseline
  })

  it("(b) opencode's own directories stay allowed when their allows are passed in", () => {
    const own = opencodeOwnDirAllows({ data: '/data/opencode', tmp: ['/tmp/opencode'] }, 'linux')
    const rules = auto({}, { externalDirAllows: own })
    expect(
      evaluateV2Call(rules, 'external_directory', ['/data/opencode/tool-output/*'], 'linux')
    ).toBe('allow')
    expect(evaluateV2Call(rules, 'external_directory', ['/etc/*'], 'linux')).toBe('ask')
  })
})

describe('external_directory since opencode 2.0.25 (ADR-097 §3, 2026-10-10 amendment)', () => {
  // 2.0.25+ agents carry NO external_directory rule (`{*: allow}` covers it); `explore` ends with an explicit allow.
  const AGENT = [r('*', 'allow'), r('read', 'ask', '*.env')]
  const EXPLORE = [
    r('*', 'deny'),
    r('read', 'allow'),
    r('shell', 'allow'),
    r('subagent', 'deny'),
    r('external_directory', 'allow')
  ]
  const OWN = opencodeOwnDirAllows(
    { data: '/h/.local/share/opencode', config: '/h/.config/opencode', tmp: ['/tmp/opencode'] },
    'linux'
  )
  const OWN_CALLS = [
    '/h/.local/share/opencode/shell/proj_1/*',
    '/h/.local/share/opencode/tool-output/*',
    '/tmp/opencode/*',
    '/h/.config/opencode/*'
  ]
  const MODES: [string, boolean][] = [
    ['default', false],
    ['ask', false],
    ['bypassPermissions', false],
    ['acceptEdits', false],
    ['autoEdit', false],
    ['plan', false],
    ['auto', false],
    ['full', false],
    ['auto', true],
    ['full', true]
  ]
  const session = (mode: string, autoMode: boolean, p: Partial<ClaudePermissions> = {}) =>
    buildSessionRuleset({
      mode,
      autoMode,
      permissions: perms(p),
      mcpServers: ['claudeui'],
      home: HOME,
      externalDirAllows: OWN
    })

  it.each(MODES)(
    '%s (autoMode %s): an outside path asks; additionalDirectories and own dirs do not',
    (mode, autoMode) => {
      const { rules } = session(mode, autoMode, { additionalDirectories: ['/extra'] })
      const engine = [...AGENT, ...rules]
      expect(evaluateV2Call(engine, 'external_directory', ['/outside/*'], 'linux')).toBe('ask')
      expect(evaluateV2Call(engine, 'external_directory', ['/extra/sub/*'], 'linux')).toBe('allow')
      for (const call of OWN_CALLS)
        expect(evaluateV2Call(engine, 'external_directory', [call], 'linux'), call).toBe('allow')
      // One outside directory among several resources still asks.
      expect(
        evaluateV2Call(engine, 'external_directory', ['/extra/*', '/outside/*'], 'linux')
      ).toBe('ask')
    }
  )

  it.each(MODES)(
    '%s (autoMode %s): ordering is ask, then the own-dir allows, then the additionalDirectories allows',
    (mode, autoMode) => {
      const { rules } = session(mode, autoMode, { additionalDirectories: ['/extra'] })
      const at = (effect: string, resource: string) =>
        rules.findIndex(
          (x) => x.action === 'external_directory' && x.effect === effect && x.resource === resource
        )
      const ask = at('ask', '*')
      expect(ask).toBeGreaterThanOrEqual(0)
      const ownAt = OWN.map((o) => at('allow', o.resource))
      for (const index of ownAt) expect(index).toBeGreaterThan(ask)
      expect(at('allow', '/extra/*')).toBeGreaterThan(Math.max(...ownAt))
    }
  )

  it('an explore agent allows everything itself: the session ask still wins, for it and for its child', () => {
    const { rules } = session('default', false, { additionalDirectories: ['/extra'] })
    const direct = [...EXPLORE, ...rules]
    expect(evaluateV2Call(direct, 'external_directory', ['/outside/*'], 'linux')).toBe('ask')
    expect(evaluateV2Call(direct, 'external_directory', ['/extra/x/*'], 'linux')).toBe('allow')
    // What the host PATCHes onto the child: the parent's rules, then the agent's holding denies.
    const child = childSessionRuleset(rules, EXPLORE, 'linux')
    const engine = [...EXPLORE, ...child]
    expect(evaluateV2Call(engine, 'external_directory', ['/outside/*'], 'linux')).toBe('ask')
    expect(evaluateV2Call(engine, 'external_directory', ['/extra/x/*'], 'linux')).toBe('allow')
    for (const call of OWN_CALLS)
      expect(evaluateV2Call(engine, 'external_directory', [call], 'linux'), call).toBe('allow')
  })

  it('without the ask (the 2.0.26 agent baseline alone) an outside path is silent — the regression this restores', () => {
    expect(evaluateV2Call(AGENT, 'external_directory', ['/outside/*'], 'linux')).toBe('allow')
    expect(evaluateV2Call(EXPLORE, 'external_directory', ['/outside/*'], 'linux')).toBe('allow')
  })

  it('a user external_directory deny still wins over the ask and the own-dir allows', () => {
    const { rules } = session('default', false, { deny: ['mcp__external__directory'] })
    const engine = [...AGENT, ...rules]
    expect(evaluateV2Call(engine, 'external_directory', ['/outside/*'], 'linux')).toBe('deny')
  })

  it('externalDirectoryGates keeps only external_directory allows after the ask', () => {
    expect(
      externalDirectoryGates([
        r('external_directory', 'allow', '/a/*'),
        r('shell', 'allow'),
        r('external_directory', 'deny', '/b/*')
      ])
    ).toEqual([r('external_directory', 'ask'), r('external_directory', 'allow', '/a/*')])
    expect(externalDirectoryGates()).toEqual([r('external_directory', 'ask')])
  })

  it('the Windows own-dir allows match the resources 2.x asks with (slashed, case-folded)', () => {
    const own = opencodeOwnDirAllows(
      {
        data: 'C:\\Users\\Dev\\.local\\share\\opencode',
        config: 'C:\\Users\\Dev\\.config\\opencode',
        tmp: ['C:\\Users\\Dev\\AppData\\Local\\Temp\\opencode']
      },
      'win32'
    )
    const { rules } = buildSessionRuleset({
      mode: 'default',
      autoMode: false,
      permissions: perms({}),
      mcpServers: ['claudeui'],
      home: HOME,
      platform: 'win32',
      externalDirAllows: own
    })
    const engine = [...AGENT, ...rules]
    for (const call of [
      'c:/users/dev/.local/share/opencode/shell/p/*',
      'C:/Users/Dev/.local/share/opencode/tool-output/*',
      'C:/Users/Dev/AppData/Local/Temp/opencode/*',
      'C:/Users/Dev/.config/opencode/*'
    ])
      expect(evaluateV2Call(engine, 'external_directory', [call], 'win32'), call).toBe('allow')
    expect(evaluateV2Call(engine, 'external_directory', ['D:/other/*'], 'win32')).toBe('ask')
  })
})

describe('Windows absolute rules: `//c/x` is the canonical drive form (cli.js `ht`/`GSt`)', () => {
  const win = { cwd: 'C:/repo/pkg', worktree: 'C:/repo', home: HOME, platform: 'win32' } as const

  it.each(['//c/repo/secrets/**', '//C:/repo/secrets/**', 'C:\\repo\\secrets\\**'])(
    'win32: deny %s covers the drive form and the worktree-relative form',
    (spec) => {
      const resources = pathResources(spec, win, true)
      expect(resources).toEqual(expect.arrayContaining(['C:/repo/secrets/**', '../secrets/**']))
      // Nothing keeps the `/c/…` spelling that no 2.x ask can produce.
      expect(resources.some((x) => x.startsWith('/c/') || x.startsWith('/C:'))).toBe(false)
    }
  )

  it('win32: the bare drive `//c` is the drive root', () => {
    expect(absoluteSpecifier('//c', HOME, 'win32')).toBe('C:/')
    expect(absoluteSpecifier('//c/', HOME, 'win32')).toBe('C:/')
    expect(absoluteSpecifier('//d/x/y', HOME, 'win32')).toBe('D:/x/y')
  })

  it('win32: a multi-letter first segment is a POSIX-style path, not a drive', () => {
    expect(absoluteSpecifier('//cc/x', HOME, 'win32')).toBe('/cc/x')
  })

  it('POSIX: `//c/x` stays `/c/x`', () => {
    expect(absoluteSpecifier('//c/x', HOME, 'darwin')).toBe('/c/x')
    expect(absoluteSpecifier('//c/x', HOME, 'linux')).toBe('/c/x')
    expect(pathResources('//c/x', { ...win, platform: 'darwin', cwd: '/proj' }, true)).toContain(
      '/c/x'
    )
  })

  it('an allow keeps its own (drive) spelling plus the relative form under the cwd', () => {
    expect(pathResources('//c/repo/pkg/src/**', win, false)).toEqual([
      'C:/repo/pkg/src/**',
      'src/**'
    ])
  })

  it('buildSessionRuleset: the deny blocks the resources 2.x asks with on Windows', () => {
    const { rules } = buildSessionRuleset({
      mode: 'acceptEdits',
      autoMode: false,
      permissions: perms({ deny: ['Edit(//c/repo/secrets/**)'] }),
      mcpServers: ['claudeui'],
      ...win
    })
    const all = [r('*', 'allow'), ...rules]
    // Inside the worktree, outside the `C:/repo/pkg` session directory.
    expect(evaluateV2Call(all, 'edit', ['../secrets/k.pem'], 'win32')).toBe('deny')
    // Outside the worktree: asked by its absolute path (drive case does not matter).
    expect(evaluateV2Call(all, 'edit', ['C:/repo/secrets/k.pem'], 'win32')).toBe('deny')
    expect(evaluateV2Call(all, 'edit', ['c:/repo/secrets/k.pem'], 'win32')).toBe('deny')
    expect(evaluateV2Call(all, 'edit', ['../src/k.ts'], 'win32')).toBe('allow')
  })

  it('compileClaudeRulesV2: additionalDirectories accept `//c/x` on win32', () => {
    expect(
      compileClaudeRulesV2(perms({ additionalDirectories: ['//c/shared'] }), {
        platform: 'win32'
      })
    ).toEqual([r('external_directory', 'allow', 'C:/shared/*')])
  })
})

describe('ClaudeUI media tools on opencode (claudeui_generate_image / claudeui_generate_video)', () => {
  const build = (
    mode: string,
    over: Partial<SessionRulesetInput> = {}
  ): ReturnType<typeof buildSessionRuleset>['rules'] => [
    r('*', 'allow'),
    ...buildSessionRuleset({
      mode,
      autoMode: mode === 'auto',
      permissions: perms({}),
      mcpServers: ['claudeui'],
      home: HOME,
      media: { image: true, video: true },
      ...over
    }).rules
  ]
  const OURS = ['claudeui_generate_image', 'claudeui_generate_video']
  const ask = (rules: V2Rule[], tool: string) => evaluateV2Call(rules, tool, ['*'], 'linux')

  it.each(['default', 'acceptEdits', 'auto'])('%s: ours ask and stay visible', (mode) => {
    for (const tool of OURS) {
      expect(ask(build(mode), tool)).toBe('ask')
      expect(v2ToolHidden(build(mode), tool, 'linux')).toBe(false)
    }
  })

  it('plan: ours are denied and hidden, even with a user allow rule', () => {
    const rules = build('plan', {
      permissions: perms({
        allow: ['mcp__claude-ui-media__generate_image', 'mcp__claude-ui-media']
      })
    })
    for (const tool of OURS) {
      expect(ask(rules, tool)).toBe('deny')
      expect(v2ToolHidden(rules, tool, 'linux')).toBe(true)
    }
  })

  it('a user allow in Claude spelling compiles to the hosted action and is honoured outside plan mode', () => {
    const user = perms({ allow: ['mcp__claude-ui-media__generate_image'] })
    expect(compileClaudeRulesV2(user, { home: HOME })).toEqual([
      r('claudeui_generate_image', 'allow')
    ])
    for (const mode of ['default', 'acceptEdits']) {
      const rules = build(mode, { permissions: user })
      expect(ask(rules, 'claudeui_generate_image')).toBe('allow')
      expect(ask(rules, 'claudeui_generate_video')).toBe('ask')
    }
    // A server-level allow covers both tools.
    expect(
      compileClaudeRulesV2(perms({ allow: ['mcp__claude-ui-media__*'] }), { home: HOME })
    ).toEqual([r('claudeui_generate_image', 'allow'), r('claudeui_generate_video', 'allow')])
  })

  it('auto mode: a user allow does not skip the ask (the judge or the host allow-rule skip decides)', () => {
    const rules = build('auto', {
      permissions: perms({ allow: ['mcp__claude-ui-media__generate_image'] })
    })
    expect(ask(rules, 'claudeui_generate_image')).toBe('ask')
  })

  it('hides ours when off or unusable for that kind, per kind', () => {
    const rules = build('default', { media: { image: true } })
    expect(v2ToolHidden(rules, 'claudeui_generate_image', 'linux')).toBe(false)
    expect(v2ToolHidden(rules, 'claudeui_generate_video', 'linux')).toBe(true)
    expect(
      v2ToolHidden(build('default', { media: undefined }), 'claudeui_generate_image', 'linux')
    ).toBe(true)
  })

  it("hides opencode's own tool only while ours is offered for that kind", () => {
    const rules = build('default', { media: { image: true } })
    expect(v2ToolHidden(rules, 'generate_image', 'linux')).toBe(true)
    expect(v2ToolHidden(rules, 'generate_video', 'linux')).toBe(false)
    expect(ask(rules, 'generate_video')).toBe('ask')
    const none = build('default', { media: {} })
    expect(v2ToolHidden(none, 'generate_image', 'linux')).toBe(false)
    expect(ask(none, 'generate_image')).toBe('ask')
  })
})

// A rule's tool is user text: an inherited Object.prototype key once compiled to a rule whose
// `action` was a function or `{}`, which broke the host pre-check for every call and the ruleset
// opencode decodes.
describe('compileClaudeRulesV2 — Object.prototype keys as tools', () => {
  it.each(['constructor', '__proto__', 'toString', 'hasOwnProperty(x)', 'valueOf'])(
    '%j compiles to no rule',
    (rule) => {
      expect(compileClaudeRulesV2(perms({ allow: [rule], deny: [rule], ask: [rule] }))).toEqual([])
    }
  )
})
