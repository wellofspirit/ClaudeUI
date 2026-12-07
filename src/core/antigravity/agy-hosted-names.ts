/**
 * The names of ClaudeUI's hosted tools as Antigravity sees them (S8 Part B, F3). agy runs the
 * per-session stdio shim under the server name `claudeui` and names each of its tools
 * `mcp_claudeui_<bare>` (agy's sanitizer keeps `[a-z_]`, so a bare name is unchanged).
 *
 * One constant per hosted profile drives both the server builder (`agy-hosted-tools.ts`: it
 * registers exactly these) and the ladder mapping (`agy-ladder-adapter.ts`: a hosted name outside
 * the session's profile is refused), so the two cannot drift (R5 / minor 4).
 *
 * Pure: no imports beyond the shared tables.
 */
import { MEDIA_TOOL_NAMES } from '../../shared/media-generation'
import { AGY_HOSTED_TOOL_PREFIX, SESSION_TOOL_NAMES } from '../../shared/session-tools-description'
import { HAND_BACK_TOOL } from '../../shared/dispatch-agent-description'
import { X_AGENT_MESSAGE_TOOL } from '../../shared/x-agent-message'

/** The `mcpServers` name of ClaudeUI's hosted server on agy. */
export const AGY_HOSTED_SERVER = 'claudeui'

/**
 * The tools each hosted profile offers.
 * - `session`: an interactive agy session. Not offered: `hand_back` (targets only), the worktree
 *   tools (opencode's), `list_models` (agy subagents take no model).
 * - `target`: an agy dispatch target (R8 T4): its report, and `session_message` when the entry may
 *   message (the target's builder decides that; the ladder still refuses it when not offered).
 */
export const AGY_HOSTED_TOOL_NAMES: { session: readonly string[]; target: readonly string[] } = {
  session: Object.freeze([
    'render_mermaid',
    'create_mockup',
    'show_mockup',
    MEDIA_TOOL_NAMES.image,
    MEDIA_TOOL_NAMES.video,
    ...SESSION_TOOL_NAMES,
    'dispatch_agent'
  ]),
  target: Object.freeze([HAND_BACK_TOOL, X_AGENT_MESSAGE_TOOL])
}

const ALL_BARE: ReadonlySet<string> = new Set([
  ...AGY_HOSTED_TOOL_NAMES.session,
  ...AGY_HOSTED_TOOL_NAMES.target
])

/**
 * The bare hosted name of an agy tool name that is exactly `mcp_claudeui_<bare>` for a tool of
 * either profile, else null. Whether the call really reached OUR server (and not a global agy
 * server also named `claudeui`) is the known-server list's question, not this function's.
 */
export function agyHostedBareName(name: string): string | null {
  if (typeof name !== 'string' || !name.startsWith(AGY_HOSTED_TOOL_PREFIX)) return null
  const bare = name.slice(AGY_HOSTED_TOOL_PREFIX.length)
  return ALL_BARE.has(bare) ? bare : null
}
