/**
 * @vitest-environment node
 *
 * The allow rules a dispatch target follows: user scope always, project/local only from its own
 * trusted project, never ClaudeUI's own servers; settings-relative ones anchored at their root
 * (`claude-rule-anchor.test.ts` covers the anchoring). Loaders are injected, so nothing is read.
 */
import { describe, expect, it, vi } from 'vitest'
import type { ClaudePermissions, PermissionScope } from '../../../shared/types'
import { targetAllowRules } from '../dispatch-target-rules'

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
