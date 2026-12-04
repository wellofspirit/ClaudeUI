/**
 * agy conversation ids at ClaudeUI's perimeter (S6 §4.2). agy names every conversation with a
 * canonical lowercase uuid (every capture, caps 01–172), and ClaudeUI accepts nothing else: a
 * value that reaches agy (`session/load`, `conversations clean` argv) or a path under
 * `antigravity-cli/brain/` must be one. Exact, not a prefix: agy's CLI accepts unique prefixes
 * (P-D5), and a 36-character uuid cannot be a proper prefix of another. A leaf: no imports.
 */

/** A canonical lowercase uuid, nothing before or after it. */
export const AGY_CONVERSATION_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export function isAgyConversationId(value: unknown): value is string {
  return typeof value === 'string' && AGY_CONVERSATION_ID_RE.test(value)
}

/** Throws for anything that is not an agy conversation id (a refusal, never a lookup). */
export function assertAgyConversationId(value: unknown, label = 'sessionId'): string {
  if (!isAgyConversationId(value)) {
    throw new Error(`Invalid ${label}: not an Antigravity conversation id`)
  }
  return value
}
