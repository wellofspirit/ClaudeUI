/** agy persists passed MCP entries in plaintext and re-launches them on resume. Translate the
 * raw shared catalog, never expand a variable and never echo skipped values in diagnostics. */
import { lstatSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { claudeConfigDir } from '../services/claude-config-paths'
import { sanitize } from '../services/claude-plugins'
import type { AcpMcpServerStdio } from '../acp/acp-protocol'
import { isHousekeepingDir } from '../opencode/claude-mcp-bridge'
import { resolveClaudeMcpCatalog, type CatalogEntry } from '../services/claude-mcp-catalog'

export interface AgyMcpCatalog {
  servers: AcpMcpServerStdio[]
  /** Only actually passed names are persisted. */
  names: string[]
  /** Feed these into the live known list as origin `claudeui`, alongside the global `agy`
   * names. Even an exact same-name global collision must NOT resolve to a trusted server. */
  globalCollisions: string[]
  skipped: Array<{ name: string; reason: string }>
}

const spelling = (name: string): string => name.replace(/[^A-Za-z0-9_-]/g, '_')
// Deliberately conservative, not a secret detector. False positives skip one server rather
// than copying possible credentials into every resumed conversation's database.
const CREDENTIAL_PREFIX = /(?:^|[^a-z0-9])(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|ya29\.)[\w-]+/i
const SECRET_FLAG =
  /(?:^|\s)--?(?:[\w-]*(?:token|key|password|secret)(?:[-_][\w-]+)?|auth|pass|pat|bearer|credentials?)(?:[=:\s]|$)/i

function opaqueRun(value: string): boolean {
  // Allow either alphabet for an entire opaque value. For an embedded base64 run,
  // '/' (standard) and '-' (URL-safe) are not part of the same alphabet: don't turn
  // /Users/me/long-package-name/dist/index.js into a token by dropping its extension.
  return [/^[\w+/-]{40,}={0,2}$/, /[a-z\d+/]{40,}={0,2}/gi, /[\w-]{40,}={0,2}/g].some((pattern) =>
    (value.match(pattern) ?? []).some(
      (run) =>
        (/[a-z]/i.test(run) && /\d/.test(run)) ||
        (/[A-Z]/.test(run) && /[a-z]/.test(run)) ||
        /[+=]/.test(run)
    )
  )
}

function credentialLikeArg(arg: string, cwd: string): boolean {
  if (
    CREDENTIAL_PREFIX.test(arg) ||
    /[a-f\d]{32,}/i.test(arg) ||
    SECRET_FLAG.test(arg) ||
    /:\/\/[^\s/]+:[^\s/]+@|authorization:\s*\S+/i.test(arg)
  )
    return true
  for (const [, key] of arg.matchAll(/(?:^|[\s?&=;,])([a-z_][\w-]*)(?=\s*[=:])/gi)) {
    if (
      /token|key|password|secret|bearer|credential/i.test(key) ||
      /^(?:auth|pass|pat)$/i.test(key)
    )
      return true
  }
  const value = arg.replace(/^--?[\w-]+=/, '')
  if (!opaqueRun(value)) return false
  // Never exempt a credential-shaped component, even inside a real path or @scope/pkg.
  if (value.split(/[\\/]/).some(opaqueRun)) return true
  if (/^@[\w.-]+\/[\w.-]+(?:@[\w.-]+)?$/.test(value)) return false
  // A leading '/' can be part of a positional base64 credential. Only waive the
  // across-separators match for an actual local path, never a URL or UNC/network path.
  if (!value.includes('/') || /^(?:[a-z][\w+.-]*:\/\/|[/\\]{2})/i.test(value)) return true
  try {
    const file = resolve(cwd, value)
    return /^[/\\]{2}/.test(file) || !lstatSync(file, { throwIfNoEntry: false })
  } catch {
    return true
  }
}

/** The plugin can override even a catalog-injected env key. Compare literal values to the
 * paths from claude-plugin-mcp / pluginVariableFiller, not just their names. */
function injectedPath(entry: CatalogEntry, cwd: string, key: string, value: string): boolean {
  if (entry.source !== 'plugin' || !entry.plugin || value.includes('${')) return false
  switch (key) {
    case 'CLAUDE_PLUGIN_ROOT':
      return value === entry.plugin.root
    case 'CLAUDE_PROJECT_DIR':
      return value === resolve(cwd)
    case 'CLAUDE_PLUGIN_DATA': {
      const pluginsDir =
        process.env.CLAUDE_CODE_PLUGIN_CACHE_DIR || join(claudeConfigDir(), 'plugins')
      return value === join(pluginsDir, 'data', sanitize(entry.plugin.id))
    }
    default:
      return false
  }
}

function skipEntry(name: string, entry: CatalogEntry, cwd: string): string | null {
  const { config, disabled } = entry
  if (disabled) return 'disabled in the ClaudeUI catalog'
  if (!/^[A-Za-z0-9_.-]+$/.test(name)) return 'unsupported Antigravity server name'
  if (/^claude-?ui/i.test(spelling(name))) return 'reserved ClaudeUI server name'
  if (config.type !== undefined && config.type !== 'stdio')
    return 'Antigravity takes only local (stdio) MCP servers'
  if (
    Object.entries(config.env ?? {}).some(([key, value]) => !injectedPath(entry, cwd, key, value))
  )
    return 'has environment variables other than ClaudeUI-injected plugin paths'
  if (!config.command) return 'no literal command and arguments'
  const argv = [config.command, ...(config.args ?? [])]
  if (argv.some((v) => typeof v !== 'string' || v.includes('${')))
    return 'no literal command and arguments'
  if (argv.some((arg) => credentialLikeArg(arg, cwd)))
    return 'command or arguments may contain credentials'
  return null
}

/** Only verified injected plugin paths survive the catalog check. The hosted `claudeui` entry
 * with its process-lifetime transport credential is constructed separately. */
export function collectClaudeMcpForAgy(
  cwd: string,
  opts: {
    globalNames: readonly string[]
    resolve?: typeof resolveClaudeMcpCatalog
  }
): AgyMcpCatalog {
  const result: AgyMcpCatalog = { servers: [], names: [], globalCollisions: [], skipped: [] }
  if (isHousekeepingDir(cwd)) return result
  const catalog = (opts.resolve ?? resolveClaudeMcpCatalog)(cwd)
  result.skipped.push(...catalog.skipped)
  const globals = new Set(opts.globalNames.map(spelling))
  const taken = new Set<string>()
  for (const [name, entry] of Object.entries(catalog.servers)) {
    const key = spelling(name)
    let reason = skipEntry(name, entry, cwd)
    if (!reason && globals.has(key)) {
      reason = 'Antigravity already runs a server with this name'
      result.globalCollisions.push(name)
    }
    if (!reason && taken.has(key)) reason = 'same Antigravity spelling as an earlier passed server'
    if (reason) {
      result.skipped.push({ name, reason })
      continue
    }
    taken.add(key)
    result.servers.push({
      name,
      command: entry.config.command!,
      args: [...(entry.config.args ?? [])],
      env: Object.entries(entry.config.env ?? {}).map(([name, value]) => ({ name, value }))
    })
    result.names.push(name)
  }
  return result
}
