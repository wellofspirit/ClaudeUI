/**
 * opencode's permission/policy matcher (`util/wildcard.ts`), shared by the
 * host's rule evaluation (`core/opencode/wildcard.ts`) and the config editors
 * (provider policies, tool rules), which evaluate config rules the same way.
 *
 * Shared code runs in the renderer and the web client too, where there is no
 * `process`: the platform is therefore an explicit argument here, never read
 * from the environment (the main side passes `process.platform`, the renderer
 * `window.api.platform`).
 */

/**
 * opencode's `Wildcard.match`: an anchored regex over the pattern.
 *
 * - both sides normalise `\` → `/` (so Windows paths match POSIX patterns)
 * - regex metacharacters are escaped, then `*` → `.*` and `?` → `.`
 * - a pattern ending in `" *"` also matches the bare prefix (`"ls *"` matches
 *   both `ls` and `ls -la`)
 * - dotall always; case-insensitive on win32, or when `ignoreCase` is set
 *
 * `platform` decides only the case-folding (`win32` folds); any other value,
 * `web` included, matches case-sensitively unless `ignoreCase` says otherwise
 * ({@link foldsResourceCase}).
 */
export function wildcardMatch(
  str: string,
  pattern: string,
  platform: string,
  ignoreCase = false
): boolean {
  if (str) str = str.replaceAll('\\', '/')
  if (pattern) pattern = pattern.replaceAll('\\', '/')
  let escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&') // escape special regex chars
    .replace(/\*/g, '.*') // * becomes .*
    .replace(/\?/g, '.') // ? becomes .

  // Pattern ending in " *" makes the trailing part optional, so "ls *" matches
  // both "ls" and "ls -la".
  if (escaped.endsWith(' .*')) escaped = escaped.slice(0, -3) + '( .*)?'

  const flags = platform === 'win32' || ignoreCase ? 'si' : 's'
  return new RegExp('^' + escaped + '$', flags).test(str)
}

const DARWIN_FOLDED_ACTIONS: ReadonlySet<string> = new Set(['external_directory', 'read', 'edit'])

/**
 * 2.4.x `permission.ts` `ignoresCase`: on darwin the RESOURCE of a `external_directory`,
 * `read` or `edit` call is matched case-insensitively (a case-insensitive volume); the
 * action match and every other action stay case-sensitive. Computed once from the call's
 * action and passed as `wildcardMatch`'s `ignoreCase` for the resource match only.
 */
export function foldsResourceCase(platform: string, action: string): boolean {
  return platform === 'darwin' && DARWIN_FOLDED_ACTIONS.has(action)
}

/** 2.4.3 `permission/policy.ts` `isUniversalPattern`: matches every string under `Wildcard.match`. */
const UNIVERSAL_RESOURCE = /^\*+(?: \*)?$/

/**
 * 2.4.3 tool hiding (`permission/policy.ts` `isActionDenied` over the flat
 * agent-then-session rules, `permission.ts` `configured`): the effects still
 * reachable for a tool whose permission id is `action` must be exactly `{deny}`.
 * Start from `{ask}` (no match = ask); a rule matching the action with a universal
 * resource (`*`, `**`, `* *`) resets the set to its own effect, any other matching
 * rule adds its effect. A narrow deny after a `*` deny keeps the tool hidden; a
 * narrow allow or ask after it keeps it offered. Both copies of the rule (the host's
 * `v2ToolHidden`, the Settings `whollyDisabled`) call this.
 */
export function actionHiddenByRules(
  rules: readonly { readonly action: string; readonly resource: string; readonly effect: string }[],
  action: string,
  platform: string
): boolean {
  let effects = new Set<string>(['ask'])
  for (const rule of rules) {
    if (!wildcardMatch(action, rule.action, platform)) continue
    if (UNIVERSAL_RESOURCE.test(rule.resource)) effects = new Set()
    effects.add(rule.effect)
  }
  return effects.size === 1 && effects.has('deny')
}
