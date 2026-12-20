/**
 * @vitest-environment node
 *
 * The one-shot `/hosted-tool` grants (SECURITY, A1) and, since the session tools, whose
 * call each grant was minted for.
 */
import { describe, expect, it } from 'vitest'
import { HostedGrants, MAX_HOSTED_GRANTS } from '../hosted-grants'

describe('HostedGrants', () => {
  const call = (toolCallId: string) => ({
    toolCallId,
    toolName: 'session_list',
    input: { scope: 'project' }
  })

  it('a grant is one-shot and bound to its exact id, tool name and input snapshot', () => {
    const grants = new HostedGrants()
    const payload = call('c1')
    grants.mint(payload)
    expect(grants.consume({ ...payload, toolName: 'session_stop' })).toBe(false)
    payload.input.scope = 'all'
    expect(grants.consume(payload)).toBe(false)
    expect(grants.consume(call('c1'))).toBe(true)
    expect(grants.consume(call('c1'))).toBe(false)
  })

  it('says whose call it was minted for: the root agent by default, a subagent when told', () => {
    const grants = new HostedGrants()
    grants.mint(call('root-call'))
    grants.mint(call('child-call'), 'subagent')
    expect(grants.consumeOwner(call('root-call'))).toBe('root')
    expect(grants.consumeOwner(call('child-call'))).toBe('subagent')
    // Consumed once, whoever it was for; a mismatch or an absent grant is null, never a default owner.
    expect(grants.consumeOwner(call('child-call'))).toBeNull()
    grants.mint(call('c2'), 'subagent')
    expect(grants.consumeOwner({ ...call('c2'), toolName: 'session_stop' })).toBeNull()
    expect(grants.consumeOwner(call('nobody'))).toBeNull()
  })

  it('a withheld (abandoned) mint, eviction and clear still apply', () => {
    const grants = new HostedGrants()
    grants.abandon('late')
    expect(grants.mint(call('late'))).toBe(false)
    expect(grants.consumeOwner(call('late'))).toBeNull()
    for (let i = 0; i <= MAX_HOSTED_GRANTS; i++) grants.mint(call(`c${i}`))
    expect(grants.consumeOwner(call('c0'))).toBeNull()
    expect(grants.consumeOwner(call(`c${MAX_HOSTED_GRANTS}`))).toBe('root')
    grants.mint(call('x'))
    grants.clear()
    expect(grants.consume(call('x'))).toBe(false)
  })
})
