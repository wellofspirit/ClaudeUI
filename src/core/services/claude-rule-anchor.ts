/**
 * The user's Claude permission rules as a rule matcher reads them (#330): every session's ladder
 * (pi, Antigravity: `mergedClaudeRulesFor`; opencode: `mergedUserPermissions`) and every dispatch
 * target's rules read a scope through {@link loadClaudeRules}. `loadClaudePermissions` stays the
 * raw reader for the settings editor and for rule writes.
 *
 * A path rule written relative to its settings file (`Read(/secrets/**)`, ONE leading slash) means
 * `<settings root>/secrets/**`. cli.js's roots (2.1.334 `Clo` → `a4e` → `p9a`/`xcn`): project and
 * local settings → the session cwd; user settings → the Claude config dir (ClaudeUI reads the user
 * scope from `~/.claude/settings.json`, so `~/.claude`). ClaudeUI's own ladder reads a single-slash
 * specifier as a cwd-relative glob, which never matches; a Claude target gets its rules as inline
 * `--settings`, which cli.js roots in a temp directory (probed on 2.1.346). So the loader rewrites
 * such a rule into Claude's absolute form, `Tool(//<root>/secrets/**)`, which pi's ladder,
 * Antigravity's adapter, opencode's 2.x compiler (`permission-paths.ts` `absoluteSpecifier`) and
 * cli.js all read as absolute:
 *
 * - an ALLOW is anchored at its settings root only: precise, as an allow that misses costs an ask;
 * - a DENY or ASK keeps the rule as written and adds it anchored at the settings root and at the
 *   consuming directory (the directory the rules are applied in: a session's cwd, an opencode
 *   session's current location, a dispatch target's cwd). The written form keeps every reading a
 *   consumer already gave it (opencode's compiler resolves it against the session directory and
 *   the worktree root, the read-only gate reads it at any depth), so a deny or ask only ever gains
 *   reach: a main checkout's local deny still binds in a worktree the session moved into or an
 *   X-Agent runs in, and a user-scope `Read(/.env)` still binds in the project.
 *
 * Entries that are not strings are dropped, so one malformed entry cannot throw a whole read.
 */

import * as os from 'node:os'
import * as path from 'node:path'
import type { ClaudePermissions, PermissionScope } from '../../shared/types'
import { loadClaudePermissions } from './claude-settings'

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

/** The directory a scope's `/path` rules are relative to: the settings file's root. */
export function claudeSettingsRoot(scope: PermissionScope, dir: string): string {
  // ClaudeUI's loader reads the user scope from `~/.claude/settings.json` (`claude-settings.ts`).
  return scope === 'user' ? path.join(os.homedir(), '.claude') : dir
}

/**
 * A directory in Claude's absolute rule form, to be followed by `/<rest>`: `//` and the POSIX path
 * (`/repo` -> `//repo`; the filesystem root -> `/`, so `/x` becomes `//x`), or on Windows the drive
 * as a lowercase segment with no colon (`C:\work` -> `//c/work`), the only drive spelling cli.js
 * recognises (`permission-engine.ts` `windowsDriveRule`). No trailing slash.
 */
export function claudeAbsoluteRoot(root: string): string {
  const r = root.replace(/\\/g, '/').replace(/\/+$/, '')
  const drive = /^([A-Za-z]):(\/.*)?$/.exec(r)
  if (drive) return `//${drive[1].toLowerCase()}${drive[2] ?? ''}`
  if (r === '') return '/'
  return r.startsWith('/') ? `/${r}` : `//${r}`
}

/** A path-tool rule with a settings-relative specifier, split; null for anything else. */
function settingsRelative(rule: string): { tool: string; spec: string } | null {
  const m = /^([A-Za-z]+)\((.*)\)$/s.exec(rule)
  if (!m || !PATH_RULE_TOOLS.has(m[1])) return null
  const spec = m[2]
  if (!spec.startsWith('/') || spec.startsWith('//')) return null
  return { tool: m[1], spec }
}

/** `Tool(/x)` for a path tool as `Tool(//<root>/x)`; anything else unchanged. Non-strings: null. */
export function anchorRootRelativeRule(rule: unknown, root: string): string | null {
  if (typeof rule !== 'string') return null
  const rel = settingsRelative(rule)
  return rel ? `${rel.tool}(${claudeAbsoluteRoot(root)}${rel.spec})` : rule
}

/** A deny or ask rule: as written, plus anchored at the settings root and at the consumer. */
function denyAskForms(rule: string, root: string, consumer: string): string[] {
  const rel = settingsRelative(rule)
  if (!rel) return [rule]
  const at = (dir: string): string => `${rel.tool}(${claudeAbsoluteRoot(dir)}${rel.spec})`
  return [...new Set([rule, at(root), at(consumer)])]
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []
}

export interface LoadClaudeRulesOptions {
  /** Where the rules are applied (a deny/ask's second anchor). Default: `dir`. */
  consumer?: string
  /** Default `loadClaudePermissions`; tests inject. */
  load?: (scope: PermissionScope, dir: string) => ClaudePermissions
}

/**
 * One scope's permissions for `dir` as a matcher reads them: path rules anchored (allow at the
 * settings root; deny/ask as written plus both anchors), string entries only.
 */
export function loadClaudeRules(
  scope: PermissionScope,
  dir: string,
  opts: LoadClaudeRulesOptions = {}
): ClaudePermissions {
  const p = (opts.load ?? loadClaudePermissions)(scope, dir)
  const root = claudeSettingsRoot(scope, dir)
  const consumer = opts.consumer ?? dir
  return {
    ...p,
    allow: strings(p.allow).map((rule) => anchorRootRelativeRule(rule, root) as string),
    deny: strings(p.deny).flatMap((rule) => denyAskForms(rule, root, consumer)),
    ask: strings(p.ask).flatMap((rule) => denyAskForms(rule, root, consumer)),
    additionalDirectories: strings(p.additionalDirectories)
  }
}
