/**
 * @vitest-environment node
 *
 * The rules a dispatch target takes: settings-relative path rules anchored to their settings
 * file's root (a Claude target receives them as `--settings`, which cli.js roots in a temp
 * directory), and the allow rules it follows: user scope always, project/local only from its own
 * trusted project, never ClaudeUI's own servers. Loaders are injected, so nothing is read.
 */
import { describe, expect, it, vi } from 'vitest'
import * as os from 'node:os'
import * as path from 'node:path'
import type { ClaudePermissions, PermissionScope } from '../../../shared/types'
import {
  anchorRootRelativeRule,
  claudeAbsoluteRoot,
  targetAllowRules,
  targetClaudeRulesFor
} from '../dispatch-target-rules'

const perms = (over: Partial<ClaudePermissions> = {}): ClaudePermissions => ({
  allow: [],
  deny: [],
  ask: [],
  additionalDirectories: [],
  defaultMode: undefined,
  ...over
})

/** A loader over a table `scope -> dir -> permissions` (user ignores the dir). */
function loader(
  table: Partial<Record<PermissionScope, Record<string, Partial<ClaudePermissions>>>>
): (scope: PermissionScope, dir: string) => ClaudePermissions {
  return (scope, dir) => perms((scope === 'user' ? table.user?.['*'] : table[scope]?.[dir]) ?? {})
}

describe('claudeAbsoluteRoot', () => {
  it.each([
    ['/repo', '//repo'],
    ['/repo/', '//repo'],
    ['C:\\Users\\me\\.claude', '//c/Users/me/.claude'],
    ['D:/', '//d']
  ])('%s is %s', (root, want) => {
    expect(claudeAbsoluteRoot(root)).toBe(want)
  })
})

describe('anchorRootRelativeRule', () => {
  it.each([
    ['Read(/secrets/**)', '/repo', 'Read(//repo/secrets/**)'],
    ['Edit(/src/a.ts)', '/repo/', 'Edit(//repo/src/a.ts)'],
    ['Read(/x)', 'C:\\work\\repo', 'Read(//c/work/repo/x)'],
    ['Edit(/x/**)', 'D:/', 'Edit(//d/x/**)']
  ])('%s under %s is %s', (rule, root, want) => {
    expect(anchorRootRelativeRule(rule, root)).toBe(want)
  })

  it.each([
    'Read(//etc/shadow)', // already absolute
    'Read(~/.ssh/**)', // home
    'Read(.env)', // bare: matches at any depth
    'Read(src/**)', // middle slash: enforced as written (probed)
    'Read(./a)',
    'Bash(/usr/bin/rm:*)', // a command, not a path
    'WebFetch(domain:example.com)',
    'mcp__github__get_issue',
    'Read'
  ])('%s is left as written', (rule) => {
    expect(anchorRootRelativeRule(rule, '/repo')).toBe(rule)
  })

  it('a non-string entry is dropped', () => {
    expect(anchorRootRelativeRule(42, '/repo')).toBeNull()
    expect(anchorRootRelativeRule({ rule: 'Read' }, '/repo')).toBeNull()
  })
})

describe('targetClaudeRulesFor', () => {
  it('anchors each scope at its own root: the directory, or ~/.claude for the user', () => {
    const rules = targetClaudeRulesFor(
      '/repo',
      loader({
        user: { '*': { deny: ['Read(/u.txt)'] } },
        project: { '/repo': { deny: ['Read(/.env)'], ask: ['Edit(/infra/**)'] } },
        local: { '/repo': { allow: ['Edit(/scratch/**)'] } }
      })
    )
    // The user's root in Claude's absolute form, on any platform (`//c/Users/…` on Windows).
    const home = claudeAbsoluteRoot(path.join(os.homedir(), '.claude'))
    expect(rules.deny).toEqual([`Read(${home}/u.txt)`, 'Read(//repo/.env)'])
    expect(rules.ask).toEqual(['Edit(//repo/infra/**)'])
    expect(rules.allow).toEqual(['Edit(//repo/scratch/**)'])
  })

  it('drops non-string entries instead of throwing, and keeps provenance of added directories', () => {
    const rules = targetClaudeRulesFor(
      '/repo',
      loader({
        user: { '*': { additionalDirectories: ['/u'] } },
        project: {
          '/repo': {
            deny: [7, 'Bash(rm:*)'] as unknown as string[],
            additionalDirectories: ['/p', 3] as unknown as string[]
          }
        }
      })
    )
    expect(rules.deny).toEqual(['Bash(rm:*)'])
    expect(rules.additionalDirectories).toEqual(['/u', '/p'])
    expect(rules.nonProjectAdditionalDirectories).toEqual(['/u'])
  })

  it('a throwing loader is no rules, not a throw', () => {
    const rules = targetClaudeRulesFor('/repo', () => {
      throw new Error('EACCES')
    })
    expect(rules).toMatchObject({ allow: [], deny: [], ask: [] })
  })
})

describe('targetAllowRules', () => {
  const key = (dir: string): string => (dir.startsWith('/other') ? '/other' : '/repo')
  const table = loader({
    user: { '*': { allow: ['Bash(git status:*)', 'mcp__github'] } },
    project: {
      '/repo': { allow: ['Edit(/src/**)'] },
      '/other': { allow: ['Bash(make:*)'] }
    },
    local: {
      '/repo/.claude/worktrees/w': { allow: ['mcp__docs__search'] },
      '/repo': { allow: ['Bash(bun test:*)'] }
    }
  })
  const allows = (
    target: string,
    dirs: string[],
    trusted: (dir: string) => boolean = () => true
  ): string[] => targetAllowRules(target, dirs, trusted, { load: table, projectKey: key })

  it('user allows, plus the project and local allows of every rule directory in the target’s trusted project', () => {
    expect(allows('/repo/.claude/worktrees/w', ['/repo', '/repo/.claude/worktrees/w'])).toEqual([
      'Bash(git status:*)',
      'mcp__github',
      'Edit(//repo/src/**)',
      'Bash(bun test:*)',
      'mcp__docs__search'
    ])
  })

  it('a rule directory in another project lends none of its allows', () => {
    expect(allows('/other/x', ['/repo', '/other/x'])).toEqual(['Bash(git status:*)', 'mcp__github'])
  })

  it('an untrusted project keeps only the user’s allows', () => {
    const trusted = vi.fn(() => false)
    expect(allows('/repo', ['/repo'], trusted)).toEqual(['Bash(git status:*)', 'mcp__github'])
    expect(trusted).toHaveBeenCalledWith('/repo')
  })

  it('trust is not read when no project or local allow could be admitted', () => {
    const trusted = vi.fn(() => true)
    targetAllowRules('/empty', ['/empty'], trusted, { load: table, projectKey: () => '/empty' })
    expect(trusted).not.toHaveBeenCalled()
  })

  it.each([
    'mcp__claude-ui-sessions',
    'mcp__claude-ui-sessions__session_message',
    'mcp__claude-ui-handback__hand_back',
    'mcp__claude-ui-collab__dispatch_agent',
    'mcp__claudeui__*',
    'mcp__*',
    'mcp__git*__x'
  ])('never passes %s (ClaudeUI’s own server, or any server at once)', (rule) => {
    const got = targetAllowRules('/repo', ['/repo'], () => true, {
      load: loader({ user: { '*': { allow: [rule, 'mcp__github'] } } }),
      projectKey: key
    })
    expect(got).toEqual(['mcp__github'])
  })

  it('passes rules verbatim and once', () => {
    const got = targetAllowRules('/repo', ['/repo', '/repo'], () => true, {
      load: loader({
        user: { '*': { allow: ['Bash(npm run test:*)', 'mcp__s__t(x)'] } },
        project: { '/repo': { allow: ['Bash(npm run test:*)'] } }
      }),
      projectKey: key
    })
    expect(got).toEqual(['Bash(npm run test:*)', 'mcp__s__t(x)'])
  })

  it('a failing read is no allows (the target asks), not a throw', () => {
    expect(
      targetAllowRules('/repo', ['/repo'], () => true, {
        load: () => {
          throw new Error('boom')
        },
        projectKey: key
      })
    ).toEqual([])
  })
})
