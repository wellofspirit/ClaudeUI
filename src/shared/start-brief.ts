/**
 * The first prompt of a session another session started: who started it, the background
 * the starter gave and the task. ONE builder and ONE parser, because the auto-mode judge
 * (`slimTranscript`) reads the starter's ref back out of the text to know whose later
 * messages may lift a limit the brief set. A text that does not parse is never a brief.
 */
import { REF_SOURCE } from './session-links'

export interface StartBriefInput {
  /** The starter's ref (`callerRef`: a session ref, or an X-Agent's ledger id). */
  parentRef: string
  /** Already one line and free of `"` (the caller's `oneLine`). */
  parentTitle: string
  background: string
  prompt: string
}

export function buildStartBrief(input: StartBriefInput): string {
  return `Background (from session ${input.parentRef} "${input.parentTitle}" that started this one):\n${input.background}\n\nTask:\n${input.prompt}`
}

const BRIEF_HEAD = new RegExp(
  `^Background \\(from session (${REF_SOURCE}) "[^"\\r\\n]*" that started this one\\):\\n`
)
const REF_MENTION = new RegExp(`(?<![0-9A-Za-z-])${REF_SOURCE}(?![0-9A-Za-z-])`, 'g')

/** The starter's ref when `text` is exactly a brief {@link buildStartBrief} would write; else null. */
export function parseStartBrief(text: string): { ref: string } | null {
  const head = BRIEF_HEAD.exec(text)
  if (!head || !text.includes('\n\nTask:\n', head[0].length - 1)) return null
  return { ref: head[1] }
}

/** Every session ref `text` names, in order of first appearance. */
export function sessionRefsIn(text: string): string[] {
  return [...new Set(text.match(REF_MENTION) ?? [])]
}
