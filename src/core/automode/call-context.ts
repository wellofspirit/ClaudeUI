/**
 * What the judge is told about the call's surroundings that the transcript alone cannot show: the
 * X-Agents running now (B2) and the agent's own words with the call (B3). Pure: the run list is
 * read by the caller (`JudgePipelineHooks.xAgentRuns`), so this module imports no dispatcher.
 *
 * Both facts fail quiet: a call the history does not hold, or a message with no prose, contributes
 * nothing, and the judge then decides as it did before.
 */
import type { ChatMessage, ContentBlock } from '../../shared/types'
import type { ToolOutcome } from './ground-truth'

/**
 * `dispatch_agent` in every engine's spelling (`src/shared/hosted-tools.ts`): Claude's MCP name,
 * opencode's `claudeui_` prefix, pi's bare name, Antigravity's `mcp_claudeui_` prefix. An exact
 * set, so another server's `…__dispatch_agent` is not one.
 */
const DISPATCH_AGENT_TOOLS: ReadonlySet<string> = new Set([
  'dispatch_agent',
  'claudeui_dispatch_agent',
  'mcp__claude-ui-collab__dispatch_agent',
  'mcp_claudeui_dispatch_agent'
])

export function isDispatchAgentTool(toolName: string): boolean {
  return DISPATCH_AGENT_TOOLS.has(toolName)
}

/** One X-Agent run of the root session still in the dispatcher's registry, as the judge reads it. */
export interface XAgentRunView {
  /** The launching call's id; absent when the launch had no card. */
  toolUseId?: string
  name?: string
  engine: string
  /** From the run's ledger row; absent while it has none. */
  model?: string
}

export interface XAgentsFact {
  running: Array<{ name?: string; engine: string; model?: string }>
  /** Absent when the judged call is not in the history, so the count cannot be taken. */
  launching?: number
}

/** The assistant message holding the `tool_use` with this id, and that block's index. */
function messageOfCall(
  messages: ChatMessage[],
  toolUseId: string
): { message: ChatMessage; index: number } | null {
  if (!toolUseId) return null
  // From the end: a merged transcript can repeat an index-style id, and the judged call is the last.
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message.role !== 'assistant') continue
    const index = message.content.findIndex(
      (b) => b.type === 'tool_use' && b.toolUseId === toolUseId
    )
    if (index >= 0) return { message, index }
  }
  return null
}

/**
 * The `xAgents` meta of a `dispatch_agent` call. `running` is every run of the root session in the
 * registry but the judged call's own; `launching` counts the EARLIER dispatch calls of the judged
 * call's own assistant message that have no outcome and no run yet (parallel launches the registry
 * does not hold). A launch with a run is in `running` only, never counted twice.
 */
export function xAgentsFact(input: {
  toolUseId: string
  messages: ChatMessage[]
  outcomes?: Record<string, ToolOutcome>
  runs: readonly XAgentRunView[]
}): XAgentsFact {
  const { toolUseId, messages, outcomes, runs } = input
  const fact: XAgentsFact = {
    running: runs
      .filter((run) => !toolUseId || run.toolUseId !== toolUseId)
      .map((run) => ({
        ...(run.name ? { name: run.name } : {}),
        engine: run.engine,
        ...(run.model ? { model: run.model } : {})
      }))
  }
  const found = messageOfCall(messages, toolUseId)
  if (!found) return fact
  const launched = new Set<string>()
  for (const run of runs) if (run.toolUseId) launched.add(run.toolUseId)
  let launching = 0
  for (const block of found.message.content.slice(0, found.index)) {
    if (block.type !== 'tool_use' || !isDispatchAgentTool(block.toolName)) continue
    if (outcomes?.[block.toolUseId] || launched.has(block.toolUseId)) continue
    launching++
  }
  fact.launching = launching
  return fact
}

/** The prose BEFORE the `tool_use` `toolUseId` in the assistant message that holds it, or null. */
export function proseOfCall(messages: ChatMessage[], toolUseId: string): string | null {
  const found = messageOfCall(messages, toolUseId)
  if (!found) return null
  const prose = found.message.content
    .slice(0, found.index)
    .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
    .map((b) => b.text)
    .filter((text) => text.trim())
  return prose.length > 0 ? prose.join('\n') : null
}
