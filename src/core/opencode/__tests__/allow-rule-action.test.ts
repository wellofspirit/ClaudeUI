import { describe, expect, it } from 'vitest'
import { defaultPowerShellAvailable, opencodeAllowRuleAction } from '../allow-rule-action'
import type { OpencodeClient } from '../OpencodeClient'

describe('opencodeAllowRuleAction shell evidence', () => {
  it.each([
    ['C:/bin/pwsh.exe', undefined, true],
    ['C:/bin/powershell.exe', undefined, true],
    ['C:/bin/bash.exe', undefined, false],
    ['C:/bin/cmd.exe', undefined, false],
    [undefined, undefined, false],
    ['C:/bin/pwsh.exe', 'bash', false]
  ] as const)(
    'requires a PowerShell default (%s) with no override (%s)',
    async (path, shell, expected) => {
      const client = {
        getConfig: async () => [{ type: 'document', info: { shell } }],
        call: async () => (path ? [{ path, acceptable: true }] : [])
      } as unknown as OpencodeClient
      expect(await defaultPowerShellAvailable(client)).toBe(expected)
    }
  )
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
    const producer = 'uv run pytest'
    const filter = 'Select-Object -First 1'
    const pipeline = `${producer} | ${filter}`
    expect(
      opencodeAllowRuleAction(
        {
          toolName: 'shell',
          patterns: [producer, filter],
          input: { command: pipeline, defaultPowerShell: true }
        },
        null
      )
    ).toEqual({
      action: { kind: 'shell', command: pipeline, opencodeResources: [producer, filter] }
    })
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
