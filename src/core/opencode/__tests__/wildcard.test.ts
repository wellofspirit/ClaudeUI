/**
 * Tests for the host-side port of opencode's permission matcher (auto-mode G9).
 *
 * The port has to be behaviourally identical to opencode's
 * `packages/core/src/util/wildcard.ts` + `packages/core/src/permission.ts`
 * evaluation (last match wins), because a divergence means we either miss a
 * user `ask` (auto mode silently downgrades a permission the user singled out)
 * or invent one (auto mode stops working).
 */
import { describe, it, expect } from 'vitest'
import {
  wildcardMatch,
  evaluateOpencodeRules,
  lastMatchingRule,
  matchesUserAskRule,
  evaluateV2Call,
  v2ToolHidden
} from '../wildcard'
import type { OpencodePermissionRule } from '../permission-compiler'

const rule = (
  permission: string,
  pattern: string,
  action: OpencodePermissionRule['action']
): OpencodePermissionRule => ({ permission, pattern, action })

describe('wildcardMatch', () => {
  it('anchors the pattern (no substring matches)', () => {
    expect(wildcardMatch('bash', 'bash', 'linux')).toBe(true)
    expect(wildcardMatch('bashful', 'bash', 'linux')).toBe(false)
    expect(wildcardMatch('rebash', 'bash', 'linux')).toBe(false)
  })

  it('maps * → .* and ? → .', () => {
    expect(wildcardMatch('git push --force', 'git *', 'linux')).toBe(true)
    expect(wildcardMatch('cat', 'c?t', 'linux')).toBe(true)
    expect(wildcardMatch('coat', 'c?t', 'linux')).toBe(false)
    expect(wildcardMatch('anything', '*', 'linux')).toBe(true)
  })

  it('a pattern ending in " *" also matches the bare prefix', () => {
    // "git *" must match a bare `git`, not just `git <something>`.
    expect(wildcardMatch('git', 'git *', 'linux')).toBe(true)
    expect(wildcardMatch('git status', 'git *', 'linux')).toBe(true)
    expect(wildcardMatch('gitk', 'git *', 'linux')).toBe(false)
  })

  it('escapes regex metacharacters in the pattern', () => {
    expect(wildcardMatch('a.b', 'a.b', 'linux')).toBe(true)
    expect(wildcardMatch('axb', 'a.b', 'linux')).toBe(false)
    expect(wildcardMatch('src/(x)', 'src/(x)', 'linux')).toBe(true)
  })

  it('normalises backslashes to slashes on BOTH sides', () => {
    expect(wildcardMatch('D:\\repo\\src\\a.ts', 'D:/repo/src/*', 'linux')).toBe(true)
    expect(wildcardMatch('D:/repo/src/a.ts', 'D:\\repo\\src\\*', 'linux')).toBe(true)
  })

  it('matches dotall — a newline in the subject does not stop `*`', () => {
    expect(wildcardMatch('echo a\necho b', 'echo *', 'linux')).toBe(true)
  })

  it('is case-INsensitive on win32 and case-sensitive elsewhere', () => {
    expect(wildcardMatch('GIT push', 'git *', 'win32')).toBe(true)
    expect(wildcardMatch('GIT push', 'git *', 'linux')).toBe(false)
  })
})

describe('evaluateOpencodeRules (last match wins)', () => {
  it('returns undefined when nothing matches (no invented fallthrough ask)', () => {
    expect(evaluateOpencodeRules('bash', 'ls', [rule('edit', '*', 'ask')], 'linux')).toBeUndefined()
    expect(evaluateOpencodeRules('bash', 'ls', [], 'linux')).toBeUndefined()
  })

  it('a LATER rule outranks an earlier one on the same pattern', () => {
    const rules = [rule('bash', 'git *', 'ask'), rule('bash', 'git *', 'allow')]
    expect(evaluateOpencodeRules('bash', 'git push', rules, 'linux')).toBe('allow')
    expect(evaluateOpencodeRules('bash', 'git push', [...rules].reverse(), 'linux')).toBe('ask')
  })

  it('matches the permission category with wildcards too', () => {
    expect(evaluateOpencodeRules('bash', 'anything', [rule('*', '*', 'ask')], 'linux')).toBe('ask')
  })
})

describe('matchesUserAskRule (G9 — user ask outranks the classifier)', () => {
  const askGit = [rule('bash', 'git *', 'ask')]

  it('matches when any of the event patterns hits a user ask rule', () => {
    expect(matchesUserAskRule(askGit, 'bash', ['git push'], 'linux')).toBe(true)
    expect(matchesUserAskRule(askGit, 'bash', ['ls -la', 'git push'], 'linux')).toBe(true)
    expect(matchesUserAskRule(askGit, 'bash', ['ls -la'], 'linux')).toBe(false)
  })

  it('a later user ALLOW on the same pattern un-matches it', () => {
    const rules = [...askGit, rule('bash', 'git *', 'allow')]
    expect(matchesUserAskRule(rules, 'bash', ['git push'], 'linux')).toBe(false)
  })

  it('a later user DENY on the same pattern also un-matches it (opencode denies before asking)', () => {
    const rules = [...askGit, rule('bash', 'git *', 'deny')]
    expect(matchesUserAskRule(rules, 'bash', ['git push'], 'linux')).toBe(false)
  })

  it('an absent/empty pattern list degrades to the whole-category "*"', () => {
    const askAllBash = [rule('bash', '*', 'ask')]
    expect(matchesUserAskRule(askAllBash, 'bash', undefined, 'linux')).toBe(true)
    expect(matchesUserAskRule(askAllBash, 'bash', [], 'linux')).toBe(true)
    expect(matchesUserAskRule(askGit, 'bash', undefined, 'linux')).toBe(false)
  })

  it('no user rules at all → never matches (defaults are not user intent)', () => {
    expect(matchesUserAskRule([], 'bash', ['git push'], 'linux')).toBe(false)
  })

  it('honours win32 case-insensitivity end to end', () => {
    expect(matchesUserAskRule(askGit, 'bash', ['GIT PUSH'], 'win32')).toBe(true)
    expect(matchesUserAskRule(askGit, 'bash', ['GIT PUSH'], 'linux')).toBe(false)
  })
})

describe('lastMatchingRule', () => {
  const rules: OpencodePermissionRule[] = [
    rule('*', '*', 'allow'),
    rule('bash', '*', 'ask'),
    rule('bash', 'git *', 'allow'),
    rule('bash', 'git push *', 'deny')
  ]

  it('lastMatchingRule names the rule evaluateOpencodeRules decides by', () => {
    expect(lastMatchingRule('bash', 'git push x', rules, 'linux')).toEqual(
      rule('bash', 'git push *', 'deny')
    )
    expect(lastMatchingRule('bash', 'ls', [], 'linux')).toBeUndefined()
  })
})

// 2.4.x `permission.ts` `ignoresCase`: darwin folds the RESOURCE of external_directory|read|edit only.
describe('darwin resource case-fold', () => {
  const rules = [
    { action: 'external_directory', resource: '/Users/Me/*', effect: 'allow' as const },
    { action: 'read', resource: '/Users/Me/*', effect: 'allow' as const },
    { action: 'edit', resource: '/Users/Me/*', effect: 'deny' as const },
    { action: 'shell', resource: 'Git *', effect: 'allow' as const }
  ]
  const verdict = (action: string, resource: string, platform: NodeJS.Platform) =>
    evaluateV2Call(rules, action, [resource], platform)

  it('folds the resource on darwin for the three actions', () => {
    expect(verdict('external_directory', '/users/me/x', 'darwin')).toBe('allow')
    expect(verdict('read', '/users/me/x', 'darwin')).toBe('allow')
    expect(verdict('edit', '/users/me/x', 'darwin')).toBe('deny')
  })

  it('leaves other actions and the action match case-sensitive on darwin', () => {
    expect(verdict('shell', 'git status', 'darwin')).toBe('ask')
    expect(evaluateV2Call(rules, 'READ', ['/Users/Me/x'], 'darwin')).toBe('ask')
    expect(
      v2ToolHidden([{ action: 'Edit', resource: '*', effect: 'deny' }], 'edit', 'darwin')
    ).toBe(false)
  })

  it('2.4.3 hiding (`PermissionPolicy.isActionDenied`): hidden iff the effects left after the last universal rule are {deny}', () => {
    const hidden = (
      rules: { action: string; resource: string; effect: 'allow' | 'ask' | 'deny' }[]
    ) => v2ToolHidden(rules, 'shell', 'linux')
    const d = (resource: string) => ({ action: 'shell', resource, effect: 'deny' as const })
    const a = (resource: string) => ({ action: 'shell', resource, effect: 'allow' as const })
    const k = (resource: string) => ({ action: 'shell', resource, effect: 'ask' as const })
    expect(hidden([d('*')])).toBe(true)
    // `**` and `* *` are universal too (2.4.2 only knew a literal `*`).
    expect(hidden([d('**')])).toBe(true)
    expect(hidden([d('* *')])).toBe(true)
    // A narrow deny after the `*` deny keeps it hidden (old rule: offered).
    expect(hidden([d('*'), d('rm *')])).toBe(true)
    // A narrow allow or ask after it keeps it offered.
    expect(hidden([d('*'), a('git *')])).toBe(false)
    expect(hidden([d('*'), k('git *')])).toBe(false)
    // A later universal rule resets; an earlier one is overridden.
    expect(hidden([a('*'), d('rm *'), d('*')])).toBe(true)
    expect(hidden([d('*'), a('*')])).toBe(false)
    // No universal rule: the initial `ask` stays reachable, so a narrow deny alone never hides.
    expect(hidden([d('rm *')])).toBe(false)
    expect(hidden([])).toBe(false)
  })

  it('linux stays case-sensitive; win32 folds everything', () => {
    expect(verdict('read', '/users/me/x', 'linux')).toBe('ask')
    expect(verdict('shell', 'git status', 'linux')).toBe('ask')
    expect(verdict('read', '/users/me/x', 'win32')).toBe('allow')
    expect(verdict('shell', 'git status', 'win32')).toBe('allow')
  })

  it('the 1.x evaluator folds the same way', () => {
    const v1 = [{ permission: 'read', pattern: '/Users/Me/*', action: 'deny' as const }]
    expect(evaluateOpencodeRules('read', '/users/me/x', v1, 'darwin')).toBe('deny')
    expect(evaluateOpencodeRules('read', '/users/me/x', v1, 'linux')).toBeUndefined()
  })
})
