/**
 * The allow rules a dispatch target (an X-Agent, any engine) follows: `targetAllowRules`, the
 * default `loadTargetAllowRules` of the dispatcher's `targetRules`. The target's deny and ask rules
 * and its scope come from `mergedClaudeRulesFor` (the dispatcher's default `loadUserRules`), which
 * reads every scope through `claude-rule-anchor.ts`: a settings-relative path rule
 * (`Read(/secrets/**)`) is anchored as Claude's absolute form (`Read(//<root>/secrets/**)`), since a
 * Claude target receives its rules as inline `--settings`, which cli.js roots in a temp directory
 * (probed on 2.1.346: `Read(/secret.txt)` read the file; `//<abs>` refused it). pi's ladder,
 * Antigravity's adapter and opencode's 2.x compiler (`permission-paths.ts` `absoluteSpecifier`) read
 * the `//` form as absolute too.
 *
 * The allows (the owner's ruling of 2026-12-14: an X-Agent follows the user's allow rules, as a
 * native subagent does on every engine) are the dispatcher's own allows in the target's project:
 *   - user-scope allows always;
 *   - the project and local allows of each rule directory (the parent's, the origin's, the
 *     target's) that is in the TARGET's project (`claudeProjectKey`), and only while that project
 *     is trusted (`hasTrustDialogAccepted`, the one key cli.js gates allows on). A worktree shares
 *     its main checkout's key; a target in another repository gets none of the dispatching
 *     repository's allows (an MCP rule matches by server name, so a parent repo's `mcp__foo` would
 *     approve the other repo's different `foo`). Local allows of an untrusted project are dropped
 *     even when cli.js would keep them (an untracked `settings.local.json`): stricter, at worst one
 *     card;
 *   - never a rule naming one of ClaudeUI's own servers (the X-Agent's report and its message to
 *     the dispatcher stay under the classifier in auto, ADR-105 §3/§4; dispatch stays impossible,
 *     ADR-033 §4), nor an MCP rule whose server part is a wildcard (it would cover those). Passed
 *     verbatim otherwise: each engine's own rule reader decides what it means.
 *
 * Deny and ask rules keep the union of every rule directory (ADR-108); only allows are narrowed.
 */

import type { ClaudePermissions, PermissionScope } from '../../shared/types'
import { loadClaudeRules } from './claude-rule-anchor'
import { claudeProjectKey } from './claude-config-paths'
import { bridgedServerName, isClaudeUiServerName } from './claude-mcp-catalog'
import { logger } from './logger'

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
  const load = deps.load
  const projectKey = deps.projectKey ?? claudeProjectKey
  const allowsOf = (scope: PermissionScope, dir: string): string[] =>
    loadClaudeRules(scope, dir, load ? { load } : {}).allow
  try {
    const rules: string[] = [...allowsOf('user', targetCwd)]
    const key = projectKey(targetCwd)
    const sameProject = dirs.filter((dir) => projectKey(dir) === key)
    const candidates: string[] = []
    for (const dir of sameProject) {
      candidates.push(...allowsOf('project', dir), ...allowsOf('local', dir))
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
