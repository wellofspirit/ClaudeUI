import { describe, expect, it } from 'vitest'
import type { ChatMessage, ContentBlock } from '../../../shared/types'
import { isDispatchAgentTool, proseOfCall, xAgentsFact } from '../call-context'

let seq = 0
const assistant = (...content: ContentBlock[]): ChatMessage => ({
  id: `m${seq++}`,
  role: 'assistant',
  content,
  timestamp: 0
})
const call = (toolUseId: string, toolName = 'dispatch_agent'): ContentBlock => ({
  type: 'tool_use',
  toolUseId,
  toolName,
  toolInput: {}
})
const text = (t: string): ContentBlock => ({ type: 'text', text: t })

describe('isDispatchAgentTool', () => {
  it.each([
    'dispatch_agent',
    'claudeui_dispatch_agent',
    'mcp__claude-ui-collab__dispatch_agent',
    'mcp_claudeui_dispatch_agent'
  ])('knows the %s spelling', (name) => {
    expect(isDispatchAgentTool(name)).toBe(true)
  })

  it.each(['subagent', 'send_message', 'mcp__other__dispatch_agent', 'Dispatch_Agent'])(
    'does not take %s',
    (name) => {
      expect(isDispatchAgentTool(name)).toBe(false)
    }
  )
})

describe('xAgentsFact', () => {
  it('lists the runs without the judged call’s own, name and model only when known', () => {
    const fact = xAgentsFact({
      toolUseId: 'c9',
      messages: [assistant(call('c9'))],
      runs: [
        { toolUseId: 'c1', name: 'alpha', engine: 'opencode', model: 'gpt-x' },
        { engine: 'pi' },
        { toolUseId: 'c9', name: 'self', engine: 'claude' }
      ]
    })
    expect(fact).toEqual({
      running: [{ name: 'alpha', engine: 'opencode', model: 'gpt-x' }, { engine: 'pi' }],
      launching: 0
    })
  })

  it('renders an empty list', () => {
    const fact = xAgentsFact({ toolUseId: 'c1', messages: [assistant(call('c1'))], runs: [] })
    expect(JSON.stringify({ xAgents: fact })).toBe('{"xAgents":{"running":[],"launching":0}}')
  })

  it('counts parallel launches of one message: the third call sees two launching', () => {
    const fact = xAgentsFact({
      toolUseId: 'c3',
      messages: [assistant(call('c1'), call('c2'), call('c3'), call('c4'))],
      runs: []
    })
    expect(fact.launching).toBe(2)
  })

  it('counts a launch once: with a run it is running, not launching', () => {
    const fact = xAgentsFact({
      toolUseId: 'c3',
      messages: [assistant(call('c1'), call('c2'), call('c3'))],
      runs: [{ toolUseId: 'c1', engine: 'pi' }]
    })
    expect(fact.running).toHaveLength(1)
    expect(fact.launching).toBe(1)
  })

  it('does not count a call with an outcome, another tool, or a call of another message', () => {
    const fact = xAgentsFact({
      toolUseId: 'c4',
      messages: [
        assistant(call('old1')),
        assistant(call('c1'), call('c2', 'bash'), call('c3', 'claudeui_dispatch_agent'), call('c4'))
      ],
      outcomes: { c1: 'ok' },
      runs: []
    })
    expect(fact.launching).toBe(1)
  })

  it('omits launching when the judged call is not in the history', () => {
    const fact = xAgentsFact({
      toolUseId: 'missing',
      messages: [assistant(call('c1'))],
      runs: [{ engine: 'pi' }]
    })
    expect(fact).toEqual({ running: [{ engine: 'pi' }] })
    expect(xAgentsFact({ toolUseId: '', messages: [], runs: [] }).launching).toBeUndefined()
  })
})

describe('proseOfCall', () => {
  it('joins the prose before the call in its own message, never what follows it', () => {
    const messages = [
      assistant(text('parent words')),
      assistant(text('first'), text('  '), text('second'), call('c1'), text('after'))
    ]
    expect(proseOfCall(messages, 'c1')).toBe('first\nsecond')
  })

  it('takes the LAST call of that id: a merged transcript can repeat one', () => {
    const messages = [
      assistant(text('announcing the launch'), call('c1')),
      assistant(text('quiet'), call('c1'))
    ]
    expect(proseOfCall(messages, 'c1')).toBe('quiet')
  })

  it('answers null when the call is absent or its message has no prose', () => {
    const messages = [assistant(text('elsewhere')), assistant(call('c1'))]
    expect(proseOfCall(messages, 'c1')).toBeNull()
    expect(proseOfCall(messages, 'nope')).toBeNull()
    expect(proseOfCall(messages, '')).toBeNull()
  })

  it('never takes the parent’s prose for a subagent’s call', () => {
    const messages = [assistant(text('parent says GO'), call('p1')), assistant(call('child1'))]
    expect(proseOfCall(messages, 'child1')).toBeNull()
  })
})
