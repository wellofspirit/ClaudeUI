/**
 * ADR-085: after the MCP name matches, only a known string mismatch can lift
 * a restriction. A parameter-scoped allow never grants, even on an exact hit.
 */
export function mcpInputMatches(
  specifier: string | undefined,
  input: unknown,
  tier: 'allow' | 'deny' | 'ask'
): boolean {
  if (specifier === undefined || specifier === '*') return true
  if (tier === 'allow') return false

  const colon = specifier.indexOf(':')
  if (colon <= 0 || colon === specifier.length - 1) return true
  const field = specifier.slice(0, colon)
  if (!/^[\w-]+$/.test(field) || !input || typeof input !== 'object' || Array.isArray(input)) {
    return true
  }
  // JSON data fields only. Never consult the prototype or invoke an accessor.
  const value: unknown = Object.getOwnPropertyDescriptor(input, field)?.value
  if (typeof value !== 'string') return true
  return matchesPattern(value, specifier.slice(colon + 1))
}

/** Anchored, case-sensitive, only `*` is special. No path rewriting or regex backtracking. */
function matchesPattern(value: string, pattern: string): boolean {
  const parts = pattern.split('*')
  if (parts.length === 1) return value === pattern
  const prefix = parts[0]
  const suffix = parts[parts.length - 1]
  if (!value.startsWith(prefix) || !value.endsWith(suffix)) return false
  const end = value.length - suffix.length
  let offset = prefix.length
  for (let i = 1; i < parts.length - 1; i++) {
    const part = parts[i]
    if (!part) continue
    const index = value.indexOf(part, offset)
    if (index < 0) return false
    offset = index + part.length
  }
  return offset <= end
}
