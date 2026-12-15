/**
 * The user's permission rules as a dispatch target (an X-Agent, any engine) takes them.
 *
 * Two readers, both default dependencies of the dispatcher's `targetRules`:
 *
 * - `targetClaudeRulesFor(dir)`: the user, project and local rules for one directory, as
 *   `mergedClaudeRulesFor` reads them, with two corrections a target needs. A path rule written
 *   relative to its settings file (`Read(/secrets/**)`, one leading slash) is anchored to that
 *   file's root as Claude's absolute form (`Read(//<root>/secrets/**)`): a Claude target receives
 *   its rules as `--settings`, which cli.js stores in a temp file and roots there, so the rule
 *   never matched (probed on 2.1.346: `Read(/secret.txt)` read the file; `//<abs>` refused it).
 *   ClaudeUI's own ladder reads `//` as absolute too, so pi and Antigravity targets get the same
 *   meaning; opencode passes either form through as an inert glob. And entries that are not
 *   strings are dropped, so one malformed entry cannot throw the whole read.
 *
 * - `targetAllowRules(...)`: the allow rules a target follows (the owner's ruling of 2026-12-14:
 *   an X-Agent follows the user's allow rules, as a native subagent does on every engine). They
 *   are the dispatcher's own allows in the target's project:
 *     - user-scope allows always;
 *     - the project and local allows of each rule directory (the parent's, the origin's, the
 *       target's) that is in the TARGET's project (`claudeProjectKey`), and only while that
 *       project is trusted (`hasTrustDialogAccepted`, the one key cli.js gates allows on). A
 *       worktree shares its main checkout's key; a target in another repository gets none of the
 *       dispatching repository's allows (an MCP rule matches by server name, so a parent repo's
 *       `mcp__foo` would approve the other repo's different `foo`). Local allows of an untrusted
 *       project are dropped even when cli.js would keep them (an untracked `settings.local.json`):
 *       stricter, at worst one card;
 *     - never a rule naming one of ClaudeUI's own servers (the X-Agent's report and its message
 *       to the dispatcher stay under the classifier in auto, ADR-105 §3/§4; dispatch stays
 *       impossible, ADR-033 §4), nor an MCP rule whose server part is a wildcard (it would cover
 *       those). Passed verbatim otherwise: each engine's own rule reader decides what it means.
 *
 * Deny and ask rules keep the union of every rule directory (ADR-108); only allows are narrowed.
 */

import * as os from 'node:os'
import * as path from 'node:path'
import type { ClaudePermissions, PermissionScope } from '../../shared/types'
import type { MergedClaudeRules } from '../pi/permission-engine'
import { loadClaudePermissions } from './claude-settings'
import { claudeProjectKey } from './claude-config-paths'
import { bridgedServerName, isClaudeUiServerName } from './claude-mcp-catalog'
import { logger } from './logger'

/** The rule tools whose specifier is a path pattern (cli.js roots these at the settings file). */
const PATH_RULE_TOOLS = new Set([
  'Read',
  'Edit',
  'Write',
  'MultiEdit',
  'NotebookEdit',
  'NotebookRead',
  'Glob',
  'Grep',
  'LS'
])

const SCOPES: readonly PermissionScope[] = ['user', 'project', 'local']

/** The directory a scope's `/path` rules are relative to: the settings file's root. */
function scopeRoot(scope: PermissionScope, dir: string): string {
  // ClaudeUI's loader reads the user scope from `~/.claude/settings.json` (`claude-settings.ts`).
  return scope === 'user' ? path.join(os.homedir(), '.claude') : dir
}

/**
 * `Tool(/x)` for a path tool as `Tool(//<root>/x)`; anything else unchanged. Non-strings: null.
 * Exported for tests.
 */
export function anchorRootRelativeRule(rule: unknown, root: string): string | null {
  if (typeof rule !== 'string') return null
  const m = /^([A-Za-z]+)\((.*)\)$/s.exec(rule)
  if (!m || !PATH_RULE_TOOLS.has(m[1])) return rule
  const spec = m[2]
  if (!spec.startsWith('/') || spec.startsWith('//')) return rule
  return `${m[1]}(${claudeAbsoluteRoot(root)}${spec})`
}

/**
 * A directory in Claude's absolute rule form: `//` and the POSIX path (`/repo` -> `//repo`), or on
 * Windows the drive as a lowercase segment with no colon (`C:\work` -> `//c/work`), the only drive
 * spelling cli.js recognises (`permission-engine.ts` `windowsDriveRule`). No trailing slash.
 */
export function claudeAbsoluteRoot(root: string): string {
  const r = root.replace(/\\/g, '/').replace(/\/+$/, '')
  const drive = /^([A-Za-z]):(\/.*)?$/.exec(r)
  if (drive) return `//${drive[1].toLowerCase()}${drive[2] ?? ''}`
  return r.startsWith('/') ? `/${r}` : `//${r}`
}

function anchored(rules: unknown, root: string): string[] {
  if (!Array.isArray(rules)) return []
  const out: string[] = []
  for (const rule of rules) {
    const a = anchorRootRelativeRule(rule, root)
    if (a !== null) out.push(a)
  }
  return out
}

/** One scope's rules for `dir`, anchored and string-only. */
function scopeRules(
  scope: PermissionScope,
  dir: string,
  load: (scope: PermissionScope, dir: string) => ClaudePermissions
): ClaudePermissions {
  const p = load(scope, dir)
  const root = scopeRoot(scope, dir)
  return {
    ...p,
    allow: anchored(p.allow, root),
    deny: anchored(p.deny, root),
    ask: anchored(p.ask, root),
    additionalDirectories: Array.isArray(p.additionalDirectories)
      ? p.additionalDirectories.filter((d): d is string => typeof d === 'string')
      : []
  }
}

/** `mergedClaudeRulesFor(dir)` for a dispatch target: anchored path rules, string entries only. */
export function targetClaudeRulesFor(
  dir: string,
  load: (scope: PermissionScope, dir: string) => ClaudePermissions = loadClaudePermissions
): MergedClaudeRules {
  const merged: MergedClaudeRules = {
    allow: [],
    deny: [],
    ask: [],
    additionalDirectories: [],
    defaultMode: undefined,
    nonProjectAdditionalDirectories: []
  }
  try {
    for (const scope of SCOPES) {
      const p = scopeRules(scope, dir, load)
      merged.allow.push(...p.allow)
      merged.deny.push(...p.deny)
      merged.ask.push(...p.ask)
      merged.additionalDirectories.push(...p.additionalDirectories)
      if (scope !== 'project')
        merged.nonProjectAdditionalDirectories!.push(...p.additionalDirectories)
      if (p.blockReadsOutsideWorkingDirectories === true) {
        merged.blockReadsOutsideWorkingDirectories = true
      }
    }
    return merged
  } catch (err) {
    logger.warn(
      'CrossEngineDispatcher',
      `target rules for ${dir} not read (best effort -> none): ${err instanceof Error ? err.message : String(err)}`
    )
    return { allow: [], deny: [], ask: [], additionalDirectories: [], defaultMode: undefined }
  }
}

/** Does this allow rule name one of ClaudeUI's own servers, or every server at once? */
function namesClaudeUiOrAnyServer(rule: string): boolean {
  if (!rule.startsWith('mcp__')) return false
  const server = rule.slice('mcp__'.length).split('(')[0].split('__')[0]
  return server === '' || server.includes('*') || isClaudeUiServerName(bridgedServerName(server))
}

export interface TargetAllowDeps {
  load?: (scope: PermissionScope, dir: string) => ClaudePermissions
  projectKey?: (dir: string) => string
}

/**
 * The allow rules a target in `targetCwd` follows, from its rule directories (`dirs`: the
 * parent's, the origin's, the target's). `isTrusted` answers for the target's project. Never
 * throws: a failure is no allows (the target asks).
 */
export function targetAllowRules(
  targetCwd: string,
  dirs: readonly string[],
  isTrusted: (dir: string) => boolean,
  deps: TargetAllowDeps = {}
): string[] {
  const load = deps.load ?? loadClaudePermissions
  const projectKey = deps.projectKey ?? claudeProjectKey
  try {
    const rules: string[] = [...scopeRules('user', targetCwd, load).allow]
    const key = projectKey(targetCwd)
    const sameProject = dirs.filter((dir) => projectKey(dir) === key)
    const candidates: string[] = []
    for (const dir of sameProject) {
      candidates.push(
        ...scopeRules('project', dir, load).allow,
        ...scopeRules('local', dir, load).allow
      )
    }
    // Trust is read only when there is something it could admit.
    if (candidates.length > 0 && isTrusted(targetCwd)) rules.push(...candidates)
    return [...new Set(rules)].filter((rule) => !namesClaudeUiOrAnyServer(rule))
  } catch (err) {
    logger.warn(
      'CrossEngineDispatcher',
      `target allow rules not read (best effort -> none): ${err instanceof Error ? err.message : String(err)}`
    )
    return []
  }
}
