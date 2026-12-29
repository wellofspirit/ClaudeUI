import { SHELL_RULES_MAX_ANALYSED_LENGTH } from '../permissions/shell-rules'
import { badCodePoint, lexShellStrict } from './shell-strict-lexer'

/**
 * The one OpenCode PowerShell stdin shape proved by its permission scanner.
 * The caller supplies host dialect evidence; resources are ENGINE metadata,
 * never a tool argument. Keep the original command everywhere except coverage.
 */
export function powershellLiteralReceiver(
  command: string,
  resources: readonly string[]
): string | undefined {
  if (command.length > SHELL_RULES_MAX_ANALYSED_LENGTH) return undefined
  const normalized = command.replace(/\r\n/g, '\n')
  if (!normalized.startsWith("@'\n")) return undefined
  const lines = normalized.split('\n')
  if (lines.some((line) => badCodePoint(line) !== undefined)) return undefined
  // First possible terminator wins. Even an indented/ambiguous one refuses;
  // never search past it for a more convenient closing delimiter.
  const end = lines.findIndex((line, i) => i > 0 && /^[ \t]*'@/.test(line))
  if (end < 1 || end !== lines.length - 1) return undefined
  const closing = /^'@[ \t]+\|[ \t]+(.+)$/.exec(lines[end])
  if (!closing) return undefined
  const receiver = closing[1]
  if (resources.length !== 1 || resources[0] !== receiver) return undefined
  const parsed = lexShellStrict(receiver)
  if (!parsed.ok || parsed.segments.length !== 1) return undefined
  const tokens = parsed.segments[0].tokens
  if (
    tokens.length < 4 ||
    tokens[0].raw !== 'uv' ||
    tokens[1].raw !== 'run' ||
    tokens.at(tokens.at(-2)?.raw === '-B' ? -3 : -2)?.raw !== 'python' ||
    tokens.at(-1)?.raw !== '-' ||
    tokens.some((t) => t.uglob || t.ucomma || t.posix !== t.win)
  ) {
    return undefined
  }
  return receiver
}
