/**
 * What cli.js's `get_context_usage` says about the window, reduced to the two figures ClaudeUI
 * uses. Since Claude Code 2.1.334 a session that enrols on its first request gets a 400K
 * auto-compact window on every 1M model: `maxTokens` drops to 400000 and
 * `autoCompactThreshold` (maxTokens minus a 33k buffer) follows it. With auto-compact off
 * the reply has `isAutoCompactEnabled: false` and no threshold. Older or system builds
 * omit these fields, so every field here is validated and the caller keeps its model mirror
 * (`getContextWindowSize`) on null.
 */

export interface CliContextWindow {
  /** The window the engine meters against, in tokens. */
  size: number
  /** Tokens at which the engine compacts by itself; null = auto-compact is off; undefined = unknown. */
  compactAt: number | null | undefined
}

const isPositiveInt = (v: unknown): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v > 0

export function parseCliContextWindow(raw: unknown): CliContextWindow | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  if (!isPositiveInt(r.maxTokens)) return null
  const size = r.maxTokens
  if (r.isAutoCompactEnabled === false) return { size, compactAt: null }
  const t = r.autoCompactThreshold
  return { size, compactAt: isPositiveInt(t) && t <= size ? t : undefined }
}
