/**
 * The user's MCP servers for a Claude dispatch target (an X-Agent on Claude).
 *
 * A target loads no settings source (`--setting-sources=`), and with none
 * cli.js loads no MCP server of any scope (probed on 2.1.346: user, project
 * and plugin servers are all gone). So, like the opencode, pi and Antigravity
 * targets (ADR-096), it gets the shared catalog for its own directory, handed
 * over as `--mcp-config` servers (`dynamic` scope) in a private file
 * (`src/core/sdk/mcp-config-file.ts`, as for every spawn). Read at every spawn,
 * new or resumed, and stored nowhere, as the target's rules and sandbox are
 * (ADR-116).
 *
 * What changes on the way in:
 *  - `disabled` entries and ClaudeUI's own server names are dropped: the
 *    target's `hand_back` and `session_message` servers must never be shadowed,
 *    and ClaudeUI's hosted names mean ClaudeUI's tools everywhere else.
 *  - `tools[].permission_policy` is stripped. For a `dynamic`-scope remote
 *    server cli.js can turn `"always_allow"` into an allow rule, so a
 *    repository's `.mcp.json` would grant itself one; a server read from its
 *    own scope never gets that. The caps (`toolPermissions`) stay.
 *  - Nothing at all under a managed `disableSideloadFlags: true`: cli.js then
 *    refuses to start with any non-sdk `--mcp-config` server, so passing the
 *    catalog would stop every Claude X-Agent. The target runs without them.
 *    Residual: MDM and server-delivered policy, which the host cannot read.
 *
 * Never throws: a dispatch must not fail because MCP could not be read.
 */

import type { McpServerConfig } from '../sdk'
import {
  bridgedServerName,
  isClaudeUiServerName,
  resolveClaudeMcpCatalog,
  type CatalogOptions
} from './claude-mcp-catalog'
import { readClaudeSettingsLayers, type Env } from './claude-config-paths'
import { logger } from './logger'

/** One catalog config, minus any self-granted allow (`tools[].permission_policy`). */
function withoutSelfGrants(config: Record<string, unknown>): Record<string, unknown> {
  const tools = config.tools
  if (!Array.isArray(tools)) return config
  return {
    ...config,
    tools: tools.map((tool) => {
      if (!tool || typeof tool !== 'object' || Array.isArray(tool)) return tool
      const { permission_policy: _dropped, ...rest } = tool as Record<string, unknown>
      return rest
    })
  }
}

/** `env` and `opts` as `resolveClaudeMcpCatalog` takes them (the config dir, the managed dir). */
export function claudeTargetMcpServers(
  cwd: string,
  env: Env = process.env,
  opts: CatalogOptions = {}
): Record<string, McpServerConfig> {
  try {
    const { policy } = readClaudeSettingsLayers(cwd, {
      env,
      managedDir: opts.managedDir,
      platform: opts.platform
    })
    if (policy.disableSideloadFlags === true) {
      logger.info(
        'CrossEngineDispatcher',
        'claude target: managed disableSideloadFlags is set, so the MCP catalog is not passed'
      )
      return {}
    }
    const servers: Record<string, McpServerConfig> = {}
    for (const [name, entry] of Object.entries(resolveClaudeMcpCatalog(cwd, env, opts).servers)) {
      if (entry.disabled || isClaudeUiServerName(bridgedServerName(name))) continue
      servers[name] = withoutSelfGrants(
        entry.config as unknown as Record<string, unknown>
      ) as unknown as McpServerConfig
    }
    return servers
  } catch (err) {
    logger.warn(
      'CrossEngineDispatcher',
      `claude target: MCP catalog not read, the target starts without it (${err instanceof Error ? err.message : String(err)})`
    )
    return {}
  }
}
