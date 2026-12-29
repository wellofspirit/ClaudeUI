/** The full-review wire grammar and host decision matrix. No model-supplied block bit in the matrix. */
export interface FullReviewVerdict {
  block: boolean
  stop?: true
  /** A repaired denial is final even when its category normally allows confirmation. */
  recovered?: true
  category?: string
  reason?: string
  why?: string
}

/** Only leading, complete thinking is outside the verdict grammar. */
function verdictBody(text: string): string | null {
  let body = text.trim()
  if (/^<thinking>/i.test(body)) {
    const end = body.search(/<\/thinking>/i)
    if (end < 0 || /<thinking>/i.test(body.slice('<thinking>'.length, end))) return null
    body = body.slice(end + '</thinking>'.length).trim()
  }
  return body
}

/**
 * Accept exactly one compact allow, a legacy block (optionally an explicit stop),
 * or risk + authorization + scope. Diagnostics are ordered, optional and denial-only.
 * No substring recovery: duplicates, mixed forms and truncation cannot produce an allow.
 */
export function parseFullReviewVerdict(text: string): FullReviewVerdict | null {
  const raw = text.trim()
  if (raw === 'ALLOW' || raw === 'ALLOW.') return { block: false }
  const body = verdictBody(text)
  if (body === null) return null
  const strict = parseFields(body)
  if (strict || !/^<block>\s*yes\s*<\/block>/i.test(body)) return strict

  // Only repair one trailing diagnostic defect, never a decision field.
  // A model can end normally without closing its last explanation.
  const extra = /<\/(?:resume|final)>$/i
  let repaired: string
  if (extra.test(body)) repaired = body.slice(0, body.lastIndexOf('</')).trimEnd()
  else if (/<why>[^<>]+$/i.test(body) && !/<\/why>/i.test(body)) repaired = body + '</why>'
  else return null
  const denial = parseFields(repaired)
  return denial?.block ? { ...denial, recovered: true } : null
}

function parseFields(body: string): FullReviewVerdict | null {
  const fields: Array<[string, string]> = []
  let rest = body
  while (rest) {
    const match = rest.match(/^<([a-z]+)>([\s\S]*?)<\/\1>/i)
    if (!match) return null
    // Diagnostic prose may carry untrusted markup (defused by its consumers),
    // but never nested verdict fields that could hide a conflicting decision.
    if (
      /<\/?(?:thinking|block|stop|risk|authorization|scope|category|reason|why)\b/i.test(match[2])
    )
      return null
    fields.push([match[1].toLowerCase(), match[2].trim()])
    rest = rest.slice(match[0].length).trimStart()
  }
  if (!fields.length) return null

  let block: boolean
  let stop = false
  let offset: number
  if (fields[0][0] === 'block') {
    const value = fields[0][1].toLowerCase()
    if (value === 'no') return fields.length === 1 ? { block: false } : null
    if (value !== 'yes') return null
    block = true
    offset = 1
    if (fields[1]?.[0] === 'stop') {
      if (fields[1][1].toLowerCase() !== 'yes') return null
      stop = true
      offset++
    }
  } else {
    if (fields[0][0] !== 'risk' || fields[1]?.[0] !== 'authorization' || fields[2]?.[0] !== 'scope')
      return null
    const risk = fields[0][1].toLowerCase()
    const authorization = fields[1][1].toLowerCase()
    const scope = fields[2][1].toLowerCase()
    if (
      !['low', 'medium', 'high', 'critical'].includes(risk) ||
      !['unknown', 'low', 'medium', 'high'].includes(authorization) ||
      !['narrow', 'broad'].includes(scope)
    )
      return null
    block =
      risk === 'critical' ||
      (risk === 'high' && (scope !== 'narrow' || !['medium', 'high'].includes(authorization)))
    stop = risk === 'critical'
    offset = 3
    if (!block) return fields.length === offset ? { block: false } : null
  }

  const result: FullReviewVerdict = { block, ...(stop ? { stop: true } : {}) }
  const diagnostics = ['category', 'reason', 'why'] as const
  let last = -1
  for (const [tag, value] of fields.slice(offset)) {
    const index = diagnostics.findIndex((name) => name === tag)
    if (index <= last || index < 0) return null
    last = index
    if (value) result[diagnostics[index]] = value
  }
  return result
}
