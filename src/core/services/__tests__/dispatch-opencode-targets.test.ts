/** @vitest-environment node */
import { describe, expect, it } from 'vitest'
import { asHostPrecheckRules } from '../../opencode/permission-v2'
import { hostPrecheck } from '../../opencode/host-precheck'
import { OpencodeSessionAllows } from '../../opencode/session-allows'
import { evaluateV2Call, v2ToolHidden } from '../../opencode/wildcard'
import { buildOpencodeTargetRuleset } from '../dispatch-opencode-targets'

describe('opencode target messaging (ADR-085, ADR-105)', () => {
  const action = 'claudeui_session_message'

  it.each([
    ['default', 'mcp__claudeui__session_message(session:origin)'],
    ['plan', 'mcp__claude-ui-sessions__*'],
    ['bypassPermissions', 'mcp__claudeui'],
    ['auto', 'mcp__claude-ui-sessions__session_message(message:deploy*)']
  ])('%s: %s survives the final wire rules and reaches the human', (mode, ask) => {
    const permissions = {
      allow: [],
      ask: [ask],
      deny: [],
      additionalDirectories: [],
      defaultMode: undefined
    }
    const { rules, userRules } = buildOpencodeTargetRuleset({
      mode,
      autoMode: mode === 'auto',
      canMessage: true,
      handBackTarget: true,
      permissions,
      mcpServers: ['claudeui']
    })
    expect(evaluateV2Call(rules, action, ['*'])).toBe('ask')
    expect(evaluateV2Call(rules, 'claudeui_hand_back', ['*'])).toBe('allow')
    expect(v2ToolHidden(rules, 'claudeui_session_read')).toBe(true)
    expect(
      hostPrecheck(
        {
          requestId: 'per_m',
          toolName: action,
          patterns: ['*'],
          input: { session: 'origin', message: 'deploy now' }
        },
        {
          mode,
          rules: permissions,
          userRules: asHostPrecheckRules(userRules),
          sessionAllows: new OpencodeSessionAllows()
        }
      )
    ).toEqual({ kind: 'user-ask' })
  })

  it('a Claude-form deny hides messaging despite an opencode ask, leaving the report available', () => {
    const { rules } = buildOpencodeTargetRuleset({
      mode: 'default',
      autoMode: false,
      canMessage: true,
      handBackTarget: true,
      permissions: {
        deny: ['mcp__claude-ui-sessions__session_message(session:origin)'],
        ask: ['mcp__claudeui__session_message'],
        allow: [],
        additionalDirectories: [],
        defaultMode: undefined
      },
      mcpServers: ['claudeui']
    })
    expect(v2ToolHidden(rules, action)).toBe(true)
    expect(evaluateV2Call(rules, 'claudeui_hand_back', ['*'])).toBe('allow')
  })
})
