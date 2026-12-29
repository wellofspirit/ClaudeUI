/**
 * ADR-085 §4 — the shared engine glue in front of the auto-mode judge for the
 * allow-rule skip. `allow-rule-skip.ts` owns WHICH rule covers what (its own
 * suite); this suite owns the gate: the auto-mode switch, the fresh
 * `classifyAllShell` read, and the log lines — the info line names the RULE
 * (the user's own text) and never the command, url or query.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { mockLogger, mockLoadFlags, mockLoadPermissions, mockTrust, mockShell } = vi.hoisted(() => ({
  mockLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  mockLoadFlags: vi.fn(() => ({ classifyAllShell: false })),
  mockLoadPermissions: vi.fn(() => ({
    allow: [] as string[],
    ask: [] as string[],
    deny: [] as string[],
    additionalDirectories: [] as string[]
  })),
  mockTrust: vi.fn<() => { trusted: boolean } | null>(() => ({ trusted: true })),
  mockShell: vi.fn(() => 'powershell')
}))
vi.mock('../../services/logger', () => ({ logger: mockLogger }))
vi.mock('../../services/claude-settings', () => ({
  loadClaudeAutoModeFlags: mockLoadFlags,
  loadClaudePermissions: mockLoadPermissions
}))
vi.mock('../../services/claude-workspace-trust', () => ({ getWorkspaceTrust: mockTrust }))
vi.mock('../action-meta', () => ({ opencodeShellFor: mockShell }))
vi.mock('../../services/ui-config', () => ({ loadSharedAutoModeConfig: vi.fn(() => ({})) }))

import { allowRuleGate, type AllowRuleGateInput } from '../allow-rule-gate'
import { loadSharedAutoModeConfig } from '../../services/ui-config'

function input(
  command: string,
  allow: string[],
  extra: Partial<AllowRuleGateInput> = {}
): AllowRuleGateInput {
  return {
    action: { kind: 'shell', command },
    toolName: 'bash',
    cwd: '/repo',
    permissions: { allow, ask: [], deny: [], additionalDirectories: [] },
    autoModeActive: () => true,
    logSource: 'TestSession',
    platform: 'linux',
    realpath: (p) => p,
    ...extra
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mockLoadFlags.mockReturnValue({ classifyAllShell: false })
  mockTrust.mockReturnValue({ trusted: true })
  mockLoadPermissions.mockReturnValue({ allow: [], ask: [], deny: [], additionalDirectories: [] })
  mockShell.mockReturnValue('powershell')
})

describe('allowRuleGate — shell trust', () => {
  it.each([false, null])('requires user grants when workspace trust is %s', (trusted) => {
    mockTrust.mockReturnValue(trusted === null ? null : { trusted })
    expect(allowRuleGate(input('git status', ['Bash(git:*)']))).toEqual({
      allow: false,
      reason: 'rule:none-usable'
    })
    mockLoadPermissions.mockReturnValue({
      allow: ['Bash(git:*)', 'Bash(rm:*)'],
      ask: [],
      deny: [],
      additionalDirectories: []
    })
    expect(allowRuleGate(input('git status', ['Bash(git:*)']))).toMatchObject({ allow: true })
    // Fresh user grants cannot widen the already-filtered dispatch allow set.
    expect(allowRuleGate(input('git status', ['Bash(rm:*)']))).toMatchObject({ allow: false })
    expect(mockLoadPermissions).toHaveBeenCalledWith('user')
    mockLoadPermissions.mockReturnValue({ allow: [], ask: [], deny: [], additionalDirectories: [] })
    expect(allowRuleGate(input('git status', ['Bash(git:*)']))).toMatchObject({ allow: false })
  })

  it('does not inherit untrusted additional directories or change deny/ask', () => {
    mockTrust.mockReturnValue({ trusted: false })
    mockLoadPermissions.mockReturnValue({
      allow: ['Bash(rm:*)'],
      ask: [],
      deny: [],
      additionalDirectories: []
    })
    const call = input('rm /extra/file', ['Bash(rm:*)'], {
      permissions: {
        allow: ['Bash(rm:*)'],
        ask: [],
        deny: [],
        additionalDirectories: ['/extra']
      }
    })
    expect(allowRuleGate(call)).toEqual({ allow: false, reason: 'write:path:out-of-scope' })
    mockLoadPermissions.mockReturnValue({
      allow: ['Bash(rm:*)'],
      ask: [],
      deny: [],
      additionalDirectories: ['/extra', '/not-in-merged']
    })
    expect(allowRuleGate(call)).toMatchObject({ allow: true })
    expect(
      allowRuleGate({ ...call, action: { kind: 'shell', command: 'rm /not-in-merged/file' } })
    ).toEqual({ allow: false, reason: 'write:path:out-of-scope' })
    call.permissions.deny = ['Bash(rm:*)']
    expect(allowRuleGate(call)).toEqual({ allow: false, reason: 'hit:deny Bash(rm:*)' })
  })

  it('keeps non-shell behavior unchanged even without workspace trust', () => {
    mockTrust.mockReturnValue(null)
    expect(
      allowRuleGate({
        ...input('', ['WebSearch']),
        action: { kind: 'websearch' }
      })
    ).toMatchObject({ allow: true })
    expect(mockTrust).not.toHaveBeenCalled()
    expect(mockLoadPermissions).not.toHaveBeenCalled()
  })
})

describe('allowRuleGate — verified PowerShell literal stdin', () => {
  const receiver = 'uv run --no-project --with requests python -'
  const body = 'import sys\nprint("literal-body-marker")'
  const command = `@'\n${body}\n'@ | ${receiver}`
  function literal(
    text = command,
    resources: readonly string[] | null = [receiver]
  ): AllowRuleGateInput {
    return input(text, ['Bash(uv:*)'], {
      action: {
        kind: 'shell',
        command: text,
        ...(resources ? { opencodeResources: resources } : {})
      },
      cwd: 'C:/repo',
      platform: 'win32'
    })
  }

  it.each(['\n', '\r\n'])(
    'covers the proven multiline shape (%j), without logging its body',
    (eol) => {
      const call = literal(command.replace(/\n/g, eol))
      expect(allowRuleGate(call)).toMatchObject({ allow: true, rule: 'Bash(uv:*)' })
      expect(call.action).toMatchObject({ command: command.replace(/\n/g, eol) })
      expect(JSON.stringify(mockLogger.info.mock.calls)).not.toContain('literal-body-marker')
      expect(JSON.stringify(mockLogger.debug.mock.calls)).not.toContain('literal-body-marker')
      expect(mockLogger.debug).toHaveBeenCalledWith(
        'TestSession',
        `auto-mode allow-rule skip: ${receiver}`
      )
    }
  )

  it.each([null, [], ['uv run python -'], [receiver, receiver], ['*']])(
    'does not normalize without exact single engine resource evidence: %j',
    (resources) => {
      expect(allowRuleGate(literal(command, resources))).toMatchObject({ allow: false })
    }
  )

  it('requires the Windows PowerShell reading, not pi, POSIX or unknown dialect', () => {
    expect(allowRuleGate({ ...literal(), platform: 'linux' })).toMatchObject({ allow: false })
    mockShell.mockReturnValue('posix')
    expect(allowRuleGate(literal())).toMatchObject({ allow: false })
    mockShell.mockReturnValue('unknown')
    expect(allowRuleGate(literal())).toMatchObject({ allow: false })
    // A pi shell action has no engine permission resources.
    expect(allowRuleGate(literal(command, null))).toMatchObject({ allow: false })
  })

  it.each([
    ['deny', `@'\nrm -rf ..\n'@ | ${receiver}`, 'Bash(rm:*)'],
    ['ask', `@'\nrm -rf ..\n'@ | ${receiver}`, 'Bash(rm:*)'],
    ['deny', command, 'Bash(python:*)'],
    ['ask', command, 'Bash(python:*)']
  ] as const)('checks %s over the original body and receiver', (tier, text, rule) => {
    const call = literal(text)
    call.permissions[tier] = [rule]
    expect(allowRuleGate(call)).toEqual({ allow: false, reason: `hit:${tier} ${rule}` })
  })

  it.each([
    `Write-Output before\n${command}`,
    command.replace("@'\n", '@"\n'),
    command.replace("\n'@ |", "\n  '@ |"),
    command.replace("\n'@ |", "\n'@oops |"),
    command.replace(body, `${body}\n'@\nignored`),
    command.replace(body, 'print(“smart”)'),
    `${command}\n`,
    `${command}; git status`,
    `${command} && git status`,
    `${command} | cat`,
    command.replace(receiver, 'uv run --no-project python -evil'),
    command.replace(receiver, 'uv run --no-project python - $(whoami)')
  ])('leaves ambiguous or compound text on the judge', (text) => {
    const resources = [text.slice(text.lastIndexOf("'@ | ") + 5)]
    const call = literal(text, resources)
    call.permissions.allow?.push('Bash(git:*)', 'Bash(cat:*)')
    expect(allowRuleGate(call)).toMatchObject({ allow: false })
  })

  it('allows Python -B but enforces the length limit on the full command', () => {
    const noBytecode = receiver.replace('python -', 'python -B -')
    expect(allowRuleGate(literal(command.replace(receiver, noBytecode), [noBytecode])).allow).toBe(
      true
    )
    expect(allowRuleGate(literal(command.replace(body, 'a'.repeat(65536)))).allow).toBe(false)
  })

  const producer = 'uv run --no-project python fixture.py'
  const filter = 'Select-Object -Last 5'
  const env = "$env:PYTHONDONTWRITEBYTECODE='1'"
  it.each(['; ', '\n', '\r\n'])(
    'accepts a bounded literal flag before the granted producer (%j)',
    (sep) => {
      const call = literal(env + sep + producer, [producer])
      expect(allowRuleGate(call).allow).toBe(true)
      expect(allowRuleGate({ ...call, classifyAllShell: true }).allow).toBe(false)
      expect(allowRuleGate(literal(env + sep + producer, [env, producer])).allow).toBe(false)
      expect(
        allowRuleGate(literal(env + sep + producer + ' | ' + filter, [producer, filter])).allow
      ).toBe(true)
    }
  )
  it('requires additional shell evidence for a plain filter, checks restrictions, and respects read-only opt-out', () => {
    const call = literal(producer + ' | ' + filter, [producer, filter])
    expect(allowRuleGate(call).allow).toBe(false)
    if (call.action.kind !== 'shell') throw Error()
    call.action.defaultPowerShell = true
    expect(allowRuleGate(call).allow).toBe(true)
    vi.mocked(loadSharedAutoModeConfig).mockReturnValueOnce({ readOnlyBypass: false })
    expect(allowRuleGate(call).allow).toBe(false)
    call.permissions.ask = ['Bash(Select-Object:*)']
    expect(allowRuleGate(call).allow).toBe(false)
    call.permissions.deny = ['Bash(python:*)']
    expect(allowRuleGate(call)).toMatchObject({ allow: false, reason: 'hit:deny Bash(python:*)' })
  })
  it.each([
    "$env:PYTHONPATH='1'",
    "$env:PATH='1'",
    '$env:PYTHONUTF8=$x',
    "$env:PYTHONUTF8='1'; echo extra",
    "$env:PYTHONUTF8='1'; $env:PYTHONUTF8='1'",
    "$env:PYTHONUTF8='1' && echo",
    '$env:PYTHONUTF8="$(echo 1)"'
  ])('does not cover unsafe or ambiguous assignments: %s', (prefix) => {
    expect(allowRuleGate(literal(prefix + '; ' + producer, [producer])).allow).toBe(false)
  })
  it.each([
    'Select-Object -Last 5; echo extra',
    'Select-Object -Last $n',
    'Select-Object -Property Name',
    'Select-Object -Last 5 > out',
    'Select-Object -First 1 | other',
    'Where-Object { $_ }',
    'Select-Object -Last 1234567'
  ])('rejects unsupported filters: %s', (suffix) => {
    expect(
      allowRuleGate(literal(`${env}; ${producer} | ${suffix}`, [producer, suffix])).allow
    ).toBe(false)
  })
  it.each(['2>&1', '*', 'a,b', '?'])(
    'keeps ambiguous producer syntax on the judge: %s',
    (token) => {
      const ambiguous = `${producer} ${token}`
      expect(allowRuleGate(literal(`${env}; ${ambiguous}`, [ambiguous])).allow).toBe(false)
    }
  )
  it('never strips extra commands to fit the resource list', () => {
    expect(
      allowRuleGate(literal(`${env}; ${producer}; echo new | ${filter}`, [producer, filter])).allow
    ).toBe(false)
    expect(allowRuleGate(literal(`${env}; ${producer} | ${filter}`, [producer])).allow).toBe(false)
    expect(
      allowRuleGate(literal(`${env}; ${producer} | ${filter}`, [filter, producer])).allow
    ).toBe(false)
    expect(
      allowRuleGate(literal(`${env}; ${producer} | ${filter}`, [producer, filter, 'other'])).allow
    ).toBe(false)
  })

  it('preserves word-boundary coverage and classifyAllShell', () => {
    const call = literal()
    call.permissions.allow = ['Bash(uv run --no:*)']
    expect(allowRuleGate(call)).toMatchObject({ allow: false })
    call.permissions.allow = ['Bash(uv:*)']
    expect(allowRuleGate({ ...call, classifyAllShell: true })).toEqual({
      allow: false,
      reason: 'rule:classify-all-shell'
    })
  })
})

describe('allowRuleGate — allow', () => {
  it('allows a covered call: info names the rule, the command follows at debug only', () => {
    const secret = 'sk-live-0123456789abcdef'
    const r = allowRuleGate(input(`git log --grep ${secret}`, ['Bash(git log:*)']))
    expect(r).toEqual({ allow: true, rule: 'Bash(git log:*)', rules: ['Bash(git log:*)'] })
    expect(mockLogger.info).toHaveBeenCalledTimes(1)
    expect(mockLogger.info).toHaveBeenCalledWith(
      'TestSession',
      'auto-mode allow (stage=rule) bash — Bash(git log:*)'
    )
    expect(JSON.stringify(mockLogger.info.mock.calls)).not.toContain(secret)
    expect(mockLogger.debug).toHaveBeenCalledWith(
      'TestSession',
      `auto-mode allow-rule skip: git log --grep ${secret}`
    )
  })

  it('never puts a url in the info line either', () => {
    const r = allowRuleGate({
      ...input('', ['WebFetch(domain:example.com)']),
      action: { kind: 'webfetch', url: 'https://api.example.com/private?token=abc' },
      toolName: 'webfetch'
    })
    expect(r).toMatchObject({ allow: true })
    expect(JSON.stringify(mockLogger.info.mock.calls)).not.toContain('token=abc')
  })

  it("names a task child's subagent on the info line", () => {
    allowRuleGate(input('git status', ['Bash(git:*)'], { subagent: 'explore' }))
    expect(mockLogger.info).toHaveBeenCalledWith(
      'TestSession',
      'auto-mode allow (stage=rule) bash — Bash(git:*) (subagent explore)'
    )
  })

  it('passes the MCP key form through', () => {
    const r = allowRuleGate({
      ...input('', ['mcp__lsp.hub__find.refs']),
      action: { kind: 'mcp', server: 'lsp.hub', tool: 'find_refs' },
      toolName: 'lsp_hub_find_refs',
      mcpToolKey: (t) => t.replace(/[^a-zA-Z0-9_-]/g, '_')
    })
    expect(r).toMatchObject({ allow: true, rule: 'mcp__lsp.hub__find.refs' })
  })
})

describe('allowRuleGate — refusals', () => {
  it('auto mode off: refused quietly, before any settings read', () => {
    const r = allowRuleGate(input('git status', ['Bash(git:*)'], { autoModeActive: () => false }))
    expect(r).toEqual({ allow: false, reason: 'auto-mode-off' })
    expect(mockLoadFlags).not.toHaveBeenCalled()
    expect(mockLogger.debug).not.toHaveBeenCalled()
    expect(mockLogger.info).not.toHaveBeenCalled()
  })

  it('no usable rule: refused quietly (the common case for a user with no rules)', () => {
    expect(allowRuleGate(input('git status', []))).toEqual({
      allow: false,
      reason: 'rule:none-usable'
    })
    expect(mockLogger.debug).not.toHaveBeenCalled()
  })

  it('any other refusal goes to debug with its reason, never to info', () => {
    const r = allowRuleGate(input('rm -rf ..', ['Bash(rm:*)']))
    expect(r).toEqual({ allow: false, reason: 'write:path:out-of-scope' })
    expect(mockLogger.info).not.toHaveBeenCalled()
    expect(mockLogger.debug).toHaveBeenCalledWith(
      'TestSession',
      'auto-mode allow-rule skip refused (write:path:out-of-scope)'
    )
  })

  it('classifyAllShell is read FRESH per call from the user settings by default', () => {
    mockLoadFlags.mockReturnValue({ classifyAllShell: true })
    expect(allowRuleGate(input('git status', ['Bash(git:*)']))).toEqual({
      allow: false,
      reason: 'rule:classify-all-shell'
    })
    mockLoadFlags.mockReturnValue({ classifyAllShell: false })
    expect(allowRuleGate(input('git status', ['Bash(git:*)']))).toMatchObject({ allow: true })
    expect(mockLoadFlags).toHaveBeenCalledTimes(2)
    // An explicit value wins and skips the read.
    mockLoadFlags.mockClear()
    expect(
      allowRuleGate(input('git status', ['Bash(git:*)'], { classifyAllShell: true }))
    ).toMatchObject({ allow: false })
    expect(mockLoadFlags).not.toHaveBeenCalled()
  })

  it('never throws: a failing settings read is `internal`', () => {
    mockLoadFlags.mockImplementation(() => {
      throw new Error('boom')
    })
    expect(allowRuleGate(input('git status', ['Bash(git:*)']))).toEqual({
      allow: false,
      reason: 'internal'
    })
  })
})
