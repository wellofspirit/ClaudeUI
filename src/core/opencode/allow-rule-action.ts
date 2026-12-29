/**
 * What ADR-085 §4's allow-rule skip checks for one opencode ask: the shell command (with its
 * `workdir`), the URL, the search, the skill, or the MCP server and tool. `undefined` means the
 * judge decides. Shared by the interactive session (`OpencodeSession`) and the dispatcher's
 * opencode target, so a target follows the user's allow rules exactly as a session does.
 */

import type { PendingApproval } from '../../shared/types'
import type { AllowSkipAction } from '../automode/allow-rule-skip'
import { isShellToolName } from '../automode/shell-lexical'
import { opencodeMcpKey, sanitizeMcpName } from './permission-compiler'
import { isV2BuiltinAction } from './permission-keys'
import type { OpencodeClient } from './OpencodeClient'

/** The bare filter has the same scanner resources on Bash. Windows falls back
 * to Git Bash or cmd when PowerShell is unavailable (shell/select.ts). */
export async function defaultPowerShellAvailable(
  client: Pick<OpencodeClient, 'call' | 'getConfig'>
): Promise<boolean> {
  const opts = { timeoutMs: 1500 }
  const [entries, shells] = await Promise.all([
    client.getConfig(opts),
    client.call('config.shells', opts)
  ])
  const docs = entries.filter((d) => d.type === 'document')
  const first = shells[0]
  return (
    docs.length > 0 &&
    docs.every((d) => d.info.shell === undefined) &&
    first?.acceptable === true &&
    /[\\/](?:pwsh|powershell)\.exe$/i.test(first.path)
  )
}

export function opencodeAllowRuleAction(
  approval: Pick<PendingApproval, 'toolName' | 'patterns' | 'input'>,
  /** The session's MCP server names (`resolveMcpServers`); null while unknown: no MCP skip. */
  knownMcpServers: readonly string[] | null
): { action: AllowSkipAction; mcpToolKey?: (ruleTool: string) => string } | undefined {
  const category = approval.toolName
  const patterns = approval.patterns ?? []
  const input = (approval.input ?? {}) as Record<string, unknown>
  const str = (v: unknown): string | undefined =>
    typeof v === 'string' && v !== '' ? v : undefined
  if (isShellToolName(category)) {
    const command = input.command
    if (typeof command !== 'string') return undefined
    const workdir = input.workdir
    if (workdir !== undefined && workdir !== null && typeof workdir !== 'string') return undefined
    const dir = str(workdir)
    return {
      action: {
        kind: 'shell',
        command,
        ...(dir ? { workdir: dir } : {}),
        // Only the permission event's resources are evidence. In particular,
        // input.shell/input.opencodeResources cannot select a shell reading.
        ...(/^(?:@'\r?\n|\$env:|uv[ \t]+run[ \t]+)/i.test(command)
          ? { opencodeResources: [...patterns] }
          : {})
      }
    }
  }
  switch (category) {
    case 'webfetch': {
      const url = str(input.url) ?? str(patterns[0])
      return url ? { action: { kind: 'webfetch', url } } : undefined
    }
    case 'websearch':
      return { action: { kind: 'websearch' } }
    case 'skill': {
      const name = str(patterns[0])
      return name ? { action: { kind: 'skill', name } } : undefined
    }
  }
  // An MCP tool asks under `<server>_<tool>` (2.x `tool/mcp.ts`).
  if (isV2BuiltinAction((key) => key === category) || !knownMcpServers) return undefined
  const servers = knownMcpServers.filter((s) => category.startsWith(opencodeMcpKey(s).slice(0, -1)))
  if (servers.length !== 1) return undefined
  const server = servers[0]
  const tool = category.slice(opencodeMcpKey(server).length - 1)
  return tool ? { action: { kind: 'mcp', server, tool }, mcpToolKey: sanitizeMcpName } : undefined
}
