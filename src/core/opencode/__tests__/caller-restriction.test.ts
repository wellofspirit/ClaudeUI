/**
 * A subagent child's restriction carried into its dispatch (ADR-097 S9,
 * option a): the agent's own rules alone are a floor, mapped to Claude-form
 * deny/ask rules; only ever tighter; a deny with no exact equivalent becomes
 * the whole category.
 */
import { describe, expect, it } from 'vitest'
import { decide } from '../../pi/permission-engine'
import { piMcpRuleKey } from '../../pi/pi-mcp-bridge'
import {
  callerRestrictionFromAgent,
  type CallerRestriction,
  mergeRestrictions,
  restrictionCovers,
  restrictionNote
} from '../caller-restriction'
import { claudeAgentDenyRules } from '../claude-agent-shim'
import { compileClaudeRulesV2 } from '../permission-v2'
import type { Permission_Rule } from '../protocol-v2/openapi'
import { evaluateChildCall } from '../subagent-permissions'

const ALLOW_ALL: Permission_Rule = { action: '*', resource: '*', effect: 'allow' }
const rule = (
  action: string,
  effect: Permission_Rule['effect'],
  resource = '*'
): Permission_Rule => ({
  action,
  resource,
  effect
})
const of = (permissions: Permission_Rule[], id = 'custom') =>
  callerRestrictionFromAgent({ id, permissions }, '/repo/pkg', 'darwin')

// An explicit allow distinguishes an inherited ask from pi's default prompt.
const targetRules = ({ deny, ask }: CallerRestriction, allow: string[] = []) => ({
  allow,
  deny: [...deny],
  ask: [...ask],
  additionalDirectories: [],
  defaultMode: undefined
})
const piDecision = (restriction: CallerRestriction, tool: string) =>
  decide(
    tool,
    {},
    {
      mode: 'default',
      sessionAllows: new Set(),
      mcpRuleKey: piMcpRuleKey,
      rules: targetRules(restriction, [tool])
    }
  )

describe('callerRestrictionFromAgent', () => {
  it("opencode's `general` with an explicit subagent deny carries both spawn aliases", () => {
    const r = of([ALLOW_ALL, rule('question', 'deny'), rule('subagent', 'deny')], 'general')
    expect([...r.deny].sort()).toEqual(['Agent', 'AskUserQuestion', 'Task'])
    expect(r.ask).toEqual([])
    expect(r.agents).toEqual(['general'])
  })

  it('`edit: deny` → every Claude edit tool denied', () => {
    expect(of([ALLOW_ALL, rule('edit', 'deny')]).deny).toEqual(
      expect.arrayContaining(['Edit', 'MultiEdit', 'Write', 'NotebookEdit'])
    )
  })

  it('narrow shell, path and URL denies map exactly; asks too', () => {
    const r = of([
      ALLOW_ALL,
      rule('shell', 'deny', 'git push*'),
      rule('edit', 'deny', 'secrets/*'),
      rule('webfetch', 'deny', 'https://evil.example/*'),
      rule('read', 'ask', '/etc/*')
    ])
    expect(r.deny).toEqual(
      expect.arrayContaining([
        'Bash(git push*)',
        'Edit(//repo/pkg/secrets/**)',
        'Write(//repo/pkg/secrets/**)',
        'WebFetch(domain:evil.example)'
      ])
    )
    expect(r.ask).toEqual(expect.arrayContaining(['Read(//etc/**)']))
    expect(r.deny).not.toContain('Bash')
  })

  it('a deny with no exact equivalent is the whole category, never dropped', () => {
    const r = of([
      ALLOW_ALL,
      rule('shell', 'deny', '* --force'),
      rule('webfetch', 'deny', 'https://*.evil/*'),
      rule('glob', 'deny', 'src/**'),
      rule('external_directory', 'deny')
    ])
    expect(r.deny).toEqual(expect.arrayContaining(['Bash', 'WebFetch', 'Glob', 'Read', 'Edit']))
  })

  it('a catch-all deny with carve-outs: the carved categories open, the rest denied whole', () => {
    // opencode's own `explore`.
    const r = of([
      rule('*', 'deny'),
      rule('shell', 'allow'),
      rule('read', 'allow'),
      rule('read', 'ask', '*.env'),
      rule('external_directory', 'ask')
    ])
    expect(r.deny).toEqual(expect.arrayContaining(['Edit', 'Write', 'WebFetch', 'Task']))
    expect(r.deny).not.toContain('Bash')
    expect(r.deny).not.toContain('Read')
    expect(r.ask).toContain('Read(//repo/pkg/**.env)')
  })

  it('no rule for a category is an ask (the floor: no match = ask)', () => {
    const r = of([rule('read', 'allow'), rule('claudeui_*', 'allow')])
    expect(r.ask).toEqual(expect.arrayContaining(['Bash', 'Edit', 'WebFetch']))
    expect(r.ask).not.toContain('Read')
  })

  it('excludes only the hosted server, not longer names with the same prefix', () => {
    const r = of([
      ALLOW_ALL,
      rule('github_create_issue', 'deny'),
      rule('claudeui_render_mermaid', 'deny')
    ])
    expect(r.deny).toContain('mcp__github')
    expect(r.deny).not.toContain('mcp__claudeui')
    expect(piDecision(r, 'mcp__claudeui_render__mermaid')).toBe('deny')
    expect(piDecision(r, 'mcp__other__mermaid')).toBe('allow')
    const glob = of([ALLOW_ALL, rule('claudeui_*_delete', 'deny')])
    expect(piDecision(glob, 'mcp__claudeui_prod__delete')).toBe('deny')
  })

  it.each(['my.docs', 'my_docs'])(
    'holds a carved %s deny through a nested dispatch to pi',
    (server) => {
      const denied = claudeAgentDenyRules(
        { tools: 'inherit', disallowedTools: [`mcp__${server}`], filePath: '/repo/limited.md' },
        [server],
        []
      )
      const parent = of([ALLOW_ALL, ...denied, rule('my_docs_list_public', 'allow')], 'limited')
      const child = of([ALLOW_ALL, rule('my_docs_search', 'ask')], 'general')
      const merged = mergeRestrictions(child, parent)!
      expect(merged.deny).toContain('mcp__my_docs')
      expect(merged.ask).not.toContain('mcp__my_docs')
      const old = { ...merged, deny: merged.deny.filter((d) => d !== 'mcp__*') }
      expect(restrictionCovers(old, merged)).toBe(false)
      expect(piDecision(merged, 'mcp__my_docs__search')).toBe('deny')
      expect(piDecision(merged, 'mcp__my__docs_search')).toBe('deny')
      expect(piDecision(merged, 'mcp__my_docs_archive__search')).toBe('deny')
      const target = compileClaudeRulesV2(targetRules(merged), { mcpServers: [server] })
      expect(target).toContainEqual(rule('opencode_list_mcp_resources', 'deny', server))
    }
  )

  it('keeps every possible server of a flattened tool id and normalizes dotted names', () => {
    const r = of([ALLOW_ALL, rule('my_docs_find_page', 'deny'), rule('team.wiki_search', 'ask')])
    expect(r.deny).toEqual(expect.arrayContaining(['mcp__my', 'mcp__my_docs', 'mcp__my_docs_find']))
    expect(r.ask).toContain('mcp__team_wiki')
    expect(piDecision(r, 'mcp__my_docs__find_page')).toBe('deny')
    expect(piDecision(r, 'mcp__team_wiki__search')).toBe('ask')
    expect(piDecision(r, 'mcp__other__search')).toBe('allow')
  })

  it.each(['deny', 'ask'] as const)(
    'carries a nested MCP glob %s across every possible server split',
    (tier) => {
      for (const glob of ['team_*_delete', 'team_????_delete', 'team_*', 'team_p*', '*_delete']) {
        const permissions = [ALLOW_ALL, rule(glob, tier), rule('team_demo_delete', 'allow')]
        expect(evaluateChildCall(permissions, 'team_prod_delete', '*'), glob).toBe(tier)
        expect(evaluateChildCall(permissions, 'team_demo_delete', '*'), glob).toBe('allow')
        const merged = mergeRestrictions(of([ALLOW_ALL], 'general'), of(permissions, 'limited'))!
        expect(piDecision(merged, 'mcp__team_prod__delete'), glob).toBe(tier)
        expect(piDecision(merged, 'mcp__team__prod_delete'), glob).toBe(tier)
        expect(piDecision(merged, 'mcp__other__search'), glob).toBe(tier)
        const target = compileClaudeRulesV2(targetRules(merged), { mcpServers: ['team.prod'] })
        expect(evaluateChildCall([ALLOW_ALL, ...target], 'team_prod_delete', '*'), glob).toBe(tier)
      }
    }
  )

  it('a fully superseded glob adds no blanket restriction', () => {
    const r = of([ALLOW_ALL, rule('team_*_delete', 'deny'), rule('team_*_delete', 'allow')])
    expect(piDecision(r, 'mcp__team_prod__delete')).toBe('allow')
    expect(piDecision(r, 'mcp__other__search')).toBe('allow')
  })

  it('a case-folded Windows action still binds a differently cased pi server', () => {
    const agent = { id: 'limited', permissions: [ALLOW_ALL, rule('TEAM_prod_delete', 'deny')] }
    expect(evaluateChildCall(agent.permissions, 'team_prod_delete', '*', 'win32')).toBe('deny')
    const r = callerRestrictionFromAgent(agent, 'D:/repo', 'win32')
    expect(piDecision(r, 'mcp__team_prod__delete')).toBe('deny')
  })

  it('retains the literal prefix on an opencode target even without MCP discovery', () => {
    const r = of([ALLOW_ALL, rule('team_*_delete', 'deny')])
    const rules = compileClaudeRulesV2(targetRules(r))
    expect(evaluateChildCall([ALLOW_ALL, ...rules], 'team_prod_delete', '*')).toBe('deny')
  })

  it('never an allow: a later allow only lifts the floor where the agent itself allows', () => {
    const r = of([ALLOW_ALL, rule('edit', 'deny'), rule('edit', 'allow', 'docs/*')])
    // Carved: not wholly denied, but the catch-all still denies → the whole category.
    expect(r.deny).toEqual(expect.arrayContaining(['Edit', 'Write']))
  })

  it('retains partially carved narrow restrictions, but drops fully superseded ones', () => {
    const r = of([
      ALLOW_ALL,
      rule('shell', 'deny', 'git *'),
      rule('shell', 'allow', 'git status'),
      rule('read', 'ask', 'private/*'),
      rule('read', 'allow', 'private/example'),
      rule('edit', 'deny', 'docs/*'),
      rule('edit', 'allow'),
      rule('github_*', 'deny'),
      rule('github_list', 'allow')
    ])
    expect(r.deny).toEqual(
      expect.arrayContaining(['Bash(git *)', 'PowerShell(git *)', 'mcp__github'])
    )
    expect(r.ask).toContain('Read(//repo/pkg/private/**)')
    expect(r.deny.some((d) => d.startsWith('Edit'))).toBe(false)
  })
})

describe('merging and covering', () => {
  const a = { agents: ['a'], deny: ['Edit'], ask: ['Bash'] }
  const b = { agents: ['b'], deny: ['Bash'], ask: ['WebFetch'] }

  it('merge is a union where a deny wins over an ask', () => {
    expect(mergeRestrictions(a, b)).toEqual({
      agents: ['a', 'b'],
      deny: ['Edit', 'Bash'],
      ask: ['WebFetch']
    })
  })

  it('covers: a held restriction must include every wanted rule (a deny cannot be met by an ask)', () => {
    expect(restrictionCovers(a, undefined)).toBe(true)
    expect(restrictionCovers(undefined, a)).toBe(false)
    expect(restrictionCovers(mergeRestrictions(a, b), a)).toBe(true)
    expect(restrictionCovers({ agents: [], deny: [], ask: ['Edit', 'Bash'] }, a)).toBe(false)
  })

  it('the judge note names the agent and what it may not do', () => {
    expect(restrictionNote(a)).toBe(
      'dispatched by the "a" subagent, which may not: Edit; must ask before: Bash'
    )
    expect(restrictionNote(undefined)).toBe('')
  })
})

describe('path rules on a Windows session (drive paths are bare `D:/…`, never settings-relative `/D:/…`)', () => {
  const win = (permissions: Permission_Rule[]) =>
    callerRestrictionFromAgent({ id: 'custom', permissions }, 'D:\\repo\\pkg', 'win32')

  it('a relative resource resolves against the drive cwd; the rule stays a drive path', () => {
    const r = win([ALLOW_ALL, rule('edit', 'deny', 'secrets/*'), rule('read', 'ask', '../cfg/*')])
    expect(r.deny).toEqual(
      expect.arrayContaining([
        'Edit(D:/repo/pkg/secrets/**)',
        'Write(D:/repo/pkg/secrets/**)',
        'MultiEdit(D:/repo/pkg/secrets/**)',
        'NotebookEdit(D:/repo/pkg/secrets/**)'
      ])
    )
    expect(r.ask).toContain('Read(D:/repo/cfg/**)')
  })

  it('an absolute resource (either slash style) keeps its drive', () => {
    const r = win([ALLOW_ALL, rule('edit', 'deny', 'C:\\Users\\me\\.ssh\\*')])
    expect(r.deny).toContain('Edit(C:/Users/me/.ssh/**)')
    const slashed = win([ALLOW_ALL, rule('external_directory', 'deny', 'E:/data/*')])
    expect(slashed.deny).toContain('Write(E:/data/**)')
  })

  it('no rule is a single-slash settings-relative `/D:/…`', () => {
    const r = win([ALLOW_ALL, rule('edit', 'deny', 'secrets/*'), rule('read', 'deny', 'C:\\x\\*')])
    expect(r.deny.filter((d) => /\(\/[A-Za-z]:/.test(d))).toEqual([])
  })

  it('a POSIX session keeps the `//abs` form, whatever the host platform', () => {
    const r = callerRestrictionFromAgent(
      { id: 'custom', permissions: [ALLOW_ALL, rule('edit', 'deny', 'secrets/*')] },
      '/repo/pkg',
      'win32'
    )
    expect(r.deny).toContain('Edit(//repo/pkg/secrets/**)')
  })
})

describe('2.4.3 baseline: skill *@sha256:* ask (versioned skills)', () => {
  // `Agent.Info.default` (schema/src/agent.ts) + the `general` plugin edit (core/src/plugin/agent.ts) at v2.4.3.
  const BASELINE = [
    ALLOW_ALL,
    rule('skill', 'ask', '*@sha256:*'),
    rule('read', 'ask', '*.env'),
    rule('read', 'ask', '*.env.*'),
    rule('read', 'allow', '*.env.example')
  ]
  const GENERAL = [...BASELINE, rule('question', 'deny'), rule('subagent', 'deny')]

  it('`general` and a custom agent carry no Skill ask from the baseline', () => {
    for (const agent of [of(GENERAL, 'general'), of(BASELINE)]) {
      expect(agent.ask).not.toContain('Skill')
      expect(agent.deny).not.toContain('Skill')
    }
    expect([...of(GENERAL, 'general').deny].sort()).toEqual(['Agent', 'AskUserQuestion', 'Task'])
  })

  it('a deny on a versioned or `@`-named skill still denies the whole Skill category', () => {
    expect(of([ALLOW_ALL, rule('skill', 'deny', 'foo@bar')]).deny).toContain('Skill')
    expect(of([...BASELINE, rule('skill', 'deny', '*@sha256:*')]).deny).toContain('Skill')
  })

  it('an ask on an `@`-named skill that is not a sha256 version keeps the whole category', () => {
    expect(of([ALLOW_ALL, rule('skill', 'ask', 'foo@bar')]).ask).toContain('Skill')
  })
})
