import { describe, expect, it } from 'vitest'
import { opencodeAllowRuleAction } from '../allow-rule-action'

describe('opencodeAllowRuleAction shell evidence', () => {
  const receiver = 'uv run --no-project python -'
  const command = `@'\nprint("hello")\n'@ | ${receiver}`

  it('copies the engine permission resources and preserves the whole command', () => {
    const patterns = [receiver]
    const result = opencodeAllowRuleAction(
      { toolName: 'bash', input: { command, workdir: 'C:/repo' }, patterns },
      null
    )
    expect(result).toEqual({
      action: {
        kind: 'shell',
        command,
        workdir: 'C:/repo',
        opencodeResources: [receiver]
      }
    })
    patterns[0] = '*'
    expect(result?.action).toMatchObject({ opencodeResources: [receiver] })
  })

  it('never takes resource or dialect evidence from tool input', () => {
    expect(
      opencodeAllowRuleAction(
        {
          toolName: 'bash',
          input: {
            command,
            shell: 'powershell',
            opencodeResources: [receiver],
            patterns: [receiver]
          }
        },
        null
      )
    ).toEqual({ action: { kind: 'shell', command, opencodeResources: [] } })
  })

  it('keeps ordinary shell and non-shell actions unchanged', () => {
    expect(
      opencodeAllowRuleAction(
        { toolName: 'bash', input: { command: 'git status' }, patterns: ['git status'] },
        null
      )
    ).toEqual({ action: { kind: 'shell', command: 'git status' } })
    expect(
      opencodeAllowRuleAction(
        { toolName: 'webfetch', input: {}, patterns: ['https://example.com'] },
        null
      )
    ).toEqual({ action: { kind: 'webfetch', url: 'https://example.com' } })
  })
})
