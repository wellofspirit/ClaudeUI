/**
 * @vitest-environment node
 *
 * Settings-relative path rules (`Read(/x)`, one leading slash) as every rule matcher reads them
 * (#330): an allow anchored at its settings root only; a deny or ask kept as written and also
 * anchored at the settings root and at the consuming directory, so it never loses reach. Loaders
 * are injected, so nothing is read.
 */
import { describe, expect, it } from 'vitest'
import * as os from 'node:os'
import * as path from 'node:path'
import type { ClaudePermissions, PermissionScope } from '../../../shared/types'
import {
  anchorRootRelativeRule,
  claudeAbsoluteRoot,
  claudeSettingsRoot,
  loadClaudeRules
} from '../claude-rule-anchor'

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

/** The user's root in Claude's absolute form, on any platform (`//c/Users/…` on Windows). */
const userRoot = (): string => claudeAbsoluteRoot(path.join(os.homedir(), '.claude'))

describe('claudeAbsoluteRoot', () => {
  it.each([
    ['/repo', '//repo'],
    ['/repo/', '//repo'],
    ['C:\\Users\\me\\.claude', '//c/Users/me/.claude'],
    ['D:/', '//d'],
    // The filesystem root: `/` + `/x` is `//x`, not `///x`.
    ['/', '/']
  ])('%s is %s', (root, want) => {
    expect(claudeAbsoluteRoot(root)).toBe(want)
  })
})

describe('claudeSettingsRoot', () => {
  it('is ~/.claude for the user scope and the directory itself for project and local', () => {
    expect(claudeSettingsRoot('user', '/repo')).toBe(path.join(os.homedir(), '.claude'))
    expect(claudeSettingsRoot('project', '/repo')).toBe('/repo')
    expect(claudeSettingsRoot('local', '/repo')).toBe('/repo')
  })
})

describe('anchorRootRelativeRule', () => {
  it.each([
    ['Read(/secrets/**)', '/repo', 'Read(//repo/secrets/**)'],
    ['Edit(/src/a.ts)', '/repo/', 'Edit(//repo/src/a.ts)'],
    ['Read(/x)', 'C:\\work\\repo', 'Read(//c/work/repo/x)'],
    ['Edit(/x/**)', 'D:/', 'Edit(//d/x/**)'],
    ['Read(/etc/hosts)', '/', 'Read(//etc/hosts)']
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

describe('loadClaudeRules', () => {
  const table = loader({
    user: { '*': { deny: ['Read(/.env)'], allow: ['Edit(/notes/**)'] } },
    project: {
      '/repo': {
        deny: ['Read(/secret.txt)', 'Bash(rm:*)'],
        ask: ['Edit(/infra/**)'],
        allow: ['Edit(/src/**)', 'Read(docs/**)']
      }
    }
  })

  it('an allow is anchored at its settings root only, never kept in its written form', () => {
    expect(loadClaudeRules('project', '/repo', { load: table }).allow).toEqual([
      'Edit(//repo/src/**)',
      'Read(docs/**)'
    ])
    expect(loadClaudeRules('user', '/repo', { load: table }).allow).toEqual([
      `Edit(${userRoot()}/notes/**)`
    ])
  })

  it('a deny or ask keeps its written form and adds the root anchor (root = consumer: one anchor)', () => {
    const p = loadClaudeRules('project', '/repo', { load: table })
    expect(p.deny).toEqual(['Read(/secret.txt)', 'Read(//repo/secret.txt)', 'Bash(rm:*)'])
    expect(p.ask).toEqual(['Edit(/infra/**)', 'Edit(//repo/infra/**)'])
  })

  it('a user-scope deny binds at ~/.claude AND in the directory the rules are applied in', () => {
    expect(loadClaudeRules('user', '/repo', { load: table }).deny).toEqual([
      'Read(/.env)',
      `Read(${userRoot()}/.env)`,
      'Read(//repo/.env)'
    ])
  })

  it('a consumer elsewhere (a worktree) gets the deny anchored there too; the allow does not move', () => {
    const p = loadClaudeRules('project', '/repo', { load: table, consumer: '/repo/.wt/a' })
    expect(p.deny).toEqual([
      'Read(/secret.txt)',
      'Read(//repo/secret.txt)',
      'Read(//repo/.wt/a/secret.txt)',
      'Bash(rm:*)'
    ])
    expect(p.allow).toEqual(['Edit(//repo/src/**)', 'Read(docs/**)'])
  })

  it('drops non-string entries instead of throwing', () => {
    const p = loadClaudeRules('project', '/repo', {
      load: () =>
        perms({
          deny: [7, 'Read(/x)'] as unknown as string[],
          allow: [null] as unknown as string[],
          additionalDirectories: ['/p', 3] as unknown as string[]
        })
    })
    expect(p.deny).toEqual(['Read(/x)', 'Read(//repo/x)'])
    expect(p.allow).toEqual([])
    expect(p.additionalDirectories).toEqual(['/p'])
  })
})
