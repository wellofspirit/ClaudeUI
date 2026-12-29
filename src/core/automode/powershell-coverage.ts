import { denyAskHit, SHELL_RULES_MAX_ANALYSED_LENGTH } from '../permissions/shell-rules'
import { badCodePoint, lexShellStrict } from './shell-strict-lexer'

/**
 * The one OpenCode PowerShell stdin shape proved by its permission scanner.
 * The caller supplies host dialect evidence; resources are ENGINE metadata,
 * never a tool argument. Keep the original command everywhere except coverage.
 */
function powershellLiteralReceiver(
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

interface Pipeline {
  producer: string
  filter?: string
  needsShellCheck?: true
}

// One literal, process-local flag. Never accept paths, arbitrary variable
// names, expressions, inherited values or a sequence of assignments.
const PYTHON_FLAG =
  /^\$env:(?:PYTHONDONTWRITEBYTECODE|PYTHONUTF8|PYTHONUNBUFFERED)[ \t]*=[ \t]*(?:1|'1'|"1")[ \t]*(?:;|\r?\n)[ \t]*/i
const OUTPUT_FILTER = /^Select-Object[ \t]+-(?:First|Last|Skip)[ \t]+[0-9]{1,6}$/i

/** OpenCode reports the assignment as another command under Bash. A bare
 * pipeline, however, has identical resources under both shells. */
export function powershellCoverage(
  command: string,
  resources: readonly string[]
): Pipeline | undefined {
  if (command.length > SHELL_RULES_MAX_ANALYSED_LENGTH) return undefined
  if (command.startsWith("@'")) {
    const producer = powershellLiteralReceiver(command, resources)
    return producer ? { producer } : undefined
  }
  const prefix = PYTHON_FLAG.exec(command)?.[0]
  const filter = resources[1]
  if (!prefix && !filter) return undefined
  if (resources.length !== (filter ? 2 : 1) || (filter && !OUTPUT_FILTER.test(filter)))
    return undefined
  const producer = resources[0]
  if (!/^uv[ \t]+run[ \t]+/.test(producer) || producer.includes('2>&1')) return undefined
  const body = command.slice(prefix?.length ?? 0)
  if (!body.startsWith(producer)) return undefined
  const rest = body.slice(producer.length)
  if (
    filter
      ? !/^[ \t]*\|[ \t]*$/.test(rest.slice(0, -filter.length)) || !rest.endsWith(filter)
      : rest !== ''
  )
    return undefined
  const parsed = lexShellStrict(producer)
  if (
    !parsed.ok ||
    parsed.segments.length !== 1 ||
    parsed.segments[0].tokens.some((t) => t.uglob || t.ucomma || t.win !== t.posix)
  )
    return undefined
  return { producer, filter, ...(!prefix ? { needsShellCheck: true } : {}) }
}

/** Check the original text and each extracted program before any grant. */
export function pipelineRestriction(
  command: string,
  pipeline: Pipeline | undefined,
  rules: Parameters<typeof denyAskHit>[1]
) {
  let hit = denyAskHit(command, rules)
  if (!pipeline || hit?.tier === 'deny') return hit
  for (const segment of [pipeline.producer, pipeline.filter]) {
    if (!segment) continue
    const match = denyAskHit(segment, rules)
    if (match?.tier === 'deny') return match
    hit ??= match
  }
  return hit
}
