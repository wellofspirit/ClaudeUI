/**
 * ADR-085 §4's allow-rule skip input for a pi call. Shared by the interactive pi session and the
 * dispatcher's pi target (an X-Agent follows the user's allow rules as a session does); a leaf, so
 * the dispatcher can import it without reaching `PiSession`.
 */

import type { AllowSkipAction } from '../automode/allow-rule-skip'
import { claudeServerForPi } from './pi-mcp-bridge'

/**
 * What ADR-085 §4's allow-rule skip checks for one pi tool call, or
 * `undefined` (no skip — the judge decides): `bash` → its command (pi's bash
 * has no `workdir`: an input carrying one — or a `cwd` — says the call runs
 * somewhere this check cannot tell, as the read-only gate refuses it); an
 * `mcp__<server>__<tool>` name → that server and tool (split at the FIRST `__`
 * after the prefix; the server mapped back to its Claude-form name when
 * `knownMcpServers` names exactly one, the tool compared in pi's form via
 * `mcpToolKey: piMcpName`). Every other pi
 * tool (edit/write/read/find/ls/grep, the hosted tools, exit_plan, unknown):
 * no skip.
 */
export function allowRuleActionFor(
  toolName: string,
  input: Record<string, unknown>,
  knownMcpServers: readonly string[] = []
): AllowSkipAction | undefined {
  if (toolName === 'bash') {
    const has = (v: unknown): boolean => v !== undefined && v !== null && v !== ''
    if (has(input.workdir) || has(input.cwd)) return undefined
    return { kind: 'shell', command: typeof input.command === 'string' ? input.command : '' }
  }
  if (!toolName.startsWith('mcp__')) return undefined
  const rest = toolName.slice('mcp__'.length)
  const sep = rest.indexOf('__')
  const piServer = sep < 0 ? rest : rest.slice(0, sep)
  if (!piServer) return undefined
  const tool = sep < 0 ? '' : rest.slice(sep + 2)
  // pi sanitizes server names (`my-server` → `my_server`, ADR-096): the skip
  // compares the rule's server in Claude's form, so map back when exactly one
  // known server (the bridged catalog + pi's own mcp.json) stands for it. The
  // tool part stays pi's; the caller's `mcpToolKey` spells the rule's the same.
  const server = claudeServerForPi(piServer, knownMcpServers)
  return { kind: 'mcp', server, ...(tool ? { tool } : {}) }
}
