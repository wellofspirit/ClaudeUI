import type { JudgeContext } from '../automode/classifier'
import { findSessionRef, getSessionLink } from '../services/db'

/** Only a recorded start edge confers authorship. Grouping and text are irrelevant. */
export function handoffContext(sessionId: string): JudgeContext['handoff'] {
  try {
    let ref = findSessionRef(sessionId)?.ref
    if (!ref) return undefined
    const seen = new Set<string>()
    for (let depth = 0; depth < 32; depth++) {
      seen.add(ref)
      const link = getSessionLink(ref)
      if (!link || link.state === 'failed' || seen.has(link.parentRef)) {
        return depth ? {} : undefined
      }
      if (link.kind === 'started') return depth ? { author: link.parentRef } : undefined
      ref = link.parentRef
    }
    return {}
  } catch {
    return undefined
  }
}
