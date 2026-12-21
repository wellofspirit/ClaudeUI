/**
 * Registry lookup: engineId → EngineToolMap.
 */

import type { EngineId } from '../../../../../shared/types'
import type { EngineToolMap } from '../../../../../shared/tool-kinds'
import { AntigravityEngineToolMap } from './AntigravityEngineToolMap'
import { ClaudeEngineToolMap } from './ClaudeEngineToolMap'
import { OpencodeEngineToolMap } from './OpencodeEngineToolMap'
import { PiEngineToolMap } from './PiEngineToolMap'

// `satisfies Record<EngineId, …>` makes a new engine a compile error until its
// tool map is added (rather than silently falling back to Claude's).
const ENGINE_TOOL_MAP = {
  claude: ClaudeEngineToolMap,
  opencode: OpencodeEngineToolMap,
  pi: PiEngineToolMap,
  antigravity: AntigravityEngineToolMap
} satisfies Record<EngineId, EngineToolMap>

export function engineToolMap(engineId: EngineId): EngineToolMap {
  return ENGINE_TOOL_MAP[engineId]
}

/** The engine's shell tool (`command` kind): Claude's `Bash`, opencode's `shell`/`bash`, … */
export function isShellTool(engineId: EngineId, toolName: string): boolean {
  return engineToolMap(engineId).kindOf(toolName) === 'command'
}
