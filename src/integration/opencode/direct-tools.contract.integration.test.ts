/**
 * opencode 2.x contract: the DIRECT tools of 2.2.0+ (ruling 1, ADR-097 §3).
 *
 * With `execute` wholly disabled — which every ClaudeUI session does
 * (`permission-v2.ts` `EXECUTE_DENY_RULE`) — opencode offers its Code Mode tools as DIRECT
 * tools instead (`packages/core/src/tool.ts` `snapshot`: "Without Code Mode its tools would be
 * unreachable, so expose them as direct tools instead.", 2.2.0+). Most of them run a call with
 * NO permission check of their own (`packages/core/src/tool/plugin/opencode.ts` at v2.2.5), and
 * the artifact family joins them when the user turns that feature on. The automations are on
 * by default since 2.4.0 (`tool/plugin/automation.ts`, top-level ids `automation_*`), so the
 * family is there to be hidden without any config.
 *
 * So the control below is "hide Code Mode only": the model is OFFERED those tools. ClaudeUI's
 * compiled ruleset must instead deny the families wholly, which is what makes the engine hide
 * them from the model (`tool.ts` `whollyDisabled`) — asserted on the tool list the MODEL was
 * sent, the same observable `ruleset.contract.integration.test.ts` uses.
 */
import { expect, it } from 'vitest'
import type { ClaudePermissions } from '../../shared/types'
import type { Permission_Rule } from '../../core/opencode/protocol-v2/openapi'
import { buildServerEnv } from '../../core/opencode/opencode-server-spawn'
import { buildSessionRuleset } from '../../core/opencode/permission-v2'
import { describeV2, fixtureConfig, nonce, useRig, type Rig } from './harness/host'

function perms(p: Partial<ClaudePermissions> = {}): ClaudePermissions {
  return { allow: [], deny: [], ask: [], additionalDirectories: [], defaultMode: undefined, ...p }
}

/** ClaudeUI's ruleset for one mode (no MCP servers: this rig has none). */
function session(mode: string, p: Partial<ClaudePermissions> = {}) {
  return buildSessionRuleset({
    mode,
    autoMode: mode === 'auto',
    permissions: perms(p),
    mcpServers: []
  })
}

/** The tool names the model was offered on the first request mentioning `tag`. */
function offered(rig: Rig, tag: string): readonly string[] {
  const [first] = rig.fixture.mentioning(tag)
  expect(first, `no model request mentioned ${tag}`).toBeDefined()
  return first.tools
}

/**
 * Session and worktree tools (`tool/plugin/opencode.ts`, `cross-session.ts`, `session-interrupt.ts`) visible
 * as direct tools only while Code Mode is hidden. (`opencode_worktree_remove` is not here: it
 * asks `edit`. `opencode_models` and the MCP resource tools stay available to ClaudeUI.)
 */
const UNCHECKED = [
  'opencode_session_create',
  'opencode_session_prompt',
  'opencode_session_interrupt',
  'opencode_session_rename',
  'opencode_session_move',
  'opencode_worktree_create',
  'opencode_worktree_list'
] as const

/**
 * 2.4.0's automations (`tool/plugin/automation.ts`, top-level ids, on by default), and the
 * MCP-event lister (`opencode_list_mcp_events`, always registered; its only use is an
 * automation's MCP-event trigger). 2.6.5 also lets the model update automations.
 */
const AUTOMATION = [
  'automation_create',
  'automation_update',
  'automation_list',
  'automation_pause',
  'automation_resume',
  'automation_delete',
  'opencode_list_mcp_events'
] as const

/** Code Mode hidden, nothing else: the state the 2.2.0 change exposes the tools in. */
const HIDE_CODE_MODE: readonly Permission_Rule[] = [
  { action: 'execute', resource: '*', effect: 'deny' }
]

describeV2('opencode 2.x contract: the direct opencode_* tools', () => {
  const rig = useRig('direct-tools', { config: (fixture) => fixtureConfig(fixture) })

  it('hiding Code Mode alone offers them to the model (the 2.2.0 fact this slice rules on)', async () => {
    const r = rig()
    const id = await r.createSession({ permissions: [...HIDE_CODE_MODE] })
    const tag = nonce('direct-control')
    await r.turn(id, tag)
    const tools = offered(r, tag)
    // Code Mode itself is gone; its tools are not.
    expect(tools).not.toContain('execute')
    for (const tool of UNCHECKED) expect(tools, tool).toContain(tool)
    // On by default since 2.4.0: the automation tools are offered too.
    for (const tool of AUTOMATION) expect(tools, tool).toContain(tool)
    // `worktree_remove` asks `edit`, so it is offered whatever the families say.
    expect(tools).toContain('opencode_worktree_remove')
  })

  it.each([
    ['default', false],
    ['acceptEdits', false],
    ['plan', false],
    ['auto', true]
  ] as const)(
    '%s (classifier %s): the session/worktree/automation families are hidden, the read-only tools stay',
    async (mode, autoMode) => {
      const r = rig()
      const { rules, agent } = buildSessionRuleset({
        mode,
        autoMode,
        permissions: perms(),
        mcpServers: []
      })
      const id = await r.createSession({ permissions: rules, ...(agent ? { agent } : {}) })
      const tag = nonce(`direct-${mode}`)
      await r.turn(id, tag)
      const tools = offered(r, tag)
      for (const tool of UNCHECKED) expect(tools, tool).not.toContain(tool)
      for (const tool of AUTOMATION) expect(tools, tool).not.toContain(tool)
      // The artifact family is not registered in this rig (feature off), nor are the old
      // schedules / `opencode_automation_*` ids: a session that could reach them would still be
      // denied (permission-v2.test pins that).
      // What must stay available is the read-only lookup the model needs to name a model.
      expect(tools).toContain('opencode_models')
    }
  )

  it.each(['ask', 'deny'] as const)(
    'auto: the engine enforces a user %s over the hosted allow',
    async (effect) => {
      const r = rig()
      for (const restrictions of [
        [
          'mcp__claude-ui-mockup__create_mockup(html:*)',
          'mcp__claude-ui__*',
          'mcp__github__create_issue(title:red'
        ],
        ['mcp__*']
      ]) {
        const { rules } = buildSessionRuleset({
          mode: 'auto',
          autoMode: true,
          permissions: perms({ [effect]: restrictions }),
          mcpServers: ['github']
        })
        const sessionID = await r.createSession({ permissions: rules })
        for (const action of [
          'claudeui_create_mockup',
          'claudeui_render_mermaid',
          'github_create_issue',
          'claudeui_show_mockup'
        ]) {
          const { data } = await r.api.ok('session.permission.create', {
            params: { sessionID },
            body: { action, resources: ['*'] }
          })
          if (data.effect === 'ask') {
            await r.api.ok('session.permission.reply', {
              params: { sessionID, requestID: data.id },
              body: { decision: 'reject' }
            })
          }
          const sibling = action === 'claudeui_show_mockup' && !restrictions.includes('mcp__*')
          expect(data.effect, action).toBe(sibling ? 'allow' : effect)
        }
      }
    }
  )

  it('a user MCP server deny covers its resources and versioned skills (the engine’s own verdict)', async () => {
    const r = rig()
    // The 2.2.0 fact these two tools live on: `opencode_list_mcp_resources` asks with the
    // RAW server name and `opencode_read_mcp_resource` with `<server>:<uri>`
    // (`tool/plugin/mcp-resource.ts` at v2.2.5). A server-level user deny must reach both,
    // or the model could read the resources of a server the user denied.
    const { rules } = session('default', { allow: ['Skill'], deny: ['mcp__fx'] })
    const id = await r.createSession({ permissions: rules })
    for (const [action, resources] of [
      ['opencode_list_mcp_resources', ['fx']],
      ['opencode_read_mcp_resource', ['fx:file:///notes.txt']],
      ['skill', ['fx:guide', `fx:guide@sha256:${'a'.repeat(64)}`]]
    ] as const) {
      // `session.permission.create` is the engine's evaluation, without a model turn:
      // a deny comes back as the verdict, an ask would park a request.
      const verdict = await r.api.ok('session.permission.create', {
        params: { sessionID: id },
        body: { action, resources: [...resources] }
      })
      expect(verdict.data.effect, action).toBe('deny')
    }
  })

  it('a user allow naming the tool cannot re-open it (the deny is last, in every mode)', async () => {
    const r = rig()
    // `mcp__opencode__session_rename` compiles to the action `opencode_session_rename` — the one
    // a server-level MCP allow would also produce. It is a built-in action, so the compiler does
    // not emit the allow; and even a raw allow placed where it would sit (before the denies)
    // loses to them under last-match-wins.
    const { rules } = session('default', {
      allow: ['mcp__opencode__session_rename', 'mcp__opencode__worktree_create']
    })
    expect(
      rules.some((rule) => rule.effect === 'allow' && rule.action.startsWith('opencode_'))
    ).toBe(false)
    const id = await r.createSession({ permissions: rules })
    const tag = nonce('direct-allow')
    await r.turn(id, tag)
    const tools = offered(r, tag)
    expect(tools).not.toContain('opencode_session_rename')
    expect(tools).not.toContain('opencode_worktree_create')
  })
})

// waitOffered requires full Code Mode, explicit wait opt-in AND subagent_join off.
const experimental = {
  full_codemode: true,
  env_secrets: true,
  codemode_wait: true,
  subagent_join: false
}

describeV2('opencode 2.6.5: decision models, full Code Mode, wait and environment secrets', () => {
  const rig = useRig('direct-tools-265', {
    config: (fixture) => {
      const base = fixtureConfig(fixture)
      const provider = base.providers!.fixture
      return {
        ...base,
        experimental,
        providers: {
          fixture: {
            ...provider,
            models: {
              ...provider.models,
              classifier: { name: 'Fixture classifier', type: 'decision' }
            }
          }
        }
      }
    }
  })
  const gated = ['classify', 'cancel', 'wait', 'request_secret']

  it('positive control: hiding execute alone exposes all four', async () => {
    const r = rig()
    const id = await r.createSession({ permissions: [...HIDE_CODE_MODE] })
    const tag = nonce('decision-control')
    await r.turn(id, tag)
    expect(offered(r, tag)).toEqual(expect.arrayContaining(gated))
  })

  it.each(['default', 'acceptEdits', 'plan', 'auto'])('%s hides all four', async (mode) => {
    const r = rig()
    const { rules, agent } = session(mode)
    const id = await r.createSession({ permissions: rules, ...(agent ? { agent } : {}) })
    const tag = nonce(`decision-${mode}`)
    await r.turn(id, tag)
    const tools = offered(r, tag)
    expect(tools).toContain('opencode_models')
    for (const tool of gated) expect(tools).not.toContain(tool)
  })
})

describeV2('opencode 2.6.5: managed server flags override experimental config', () => {
  const rig = useRig('managed-flags', {
    config: (fixture) => ({
      ...fixtureConfig(fixture),
      experimental: { ...experimental, subagent_join: true }
    }),
    env: () => ({ OPENCODE_FLAGS: buildServerEnv({}, 'fixture', '{}').OPENCODE_FLAGS! })
  })

  it('keeps both child reports on the inbox and offers neither wait nor secret injection', async () => {
    const r = rig()
    // Only hide execute: the production deny rules must not mask a broken flag.
    const id = await r.createSession({ permissions: [...HIDE_CODE_MODE] })
    const tag = nonce('managed')
    const { from } = await r.turn(id, `[subshellbg] ${tag}`)
    const tools = offered(r, tag)
    expect(tools).toContain('cancel') // full_codemode is actually on
    expect(tools).not.toContain('wait')
    expect(tools).not.toContain('request_secret')
    // join suppresses the first report and would itself hide wait.
    const child = await r.feed.waitFor('session.created', {
      after: from,
      where: (event) => event.data.parentID === id
    })
    const childID = child.data.sessionID
    const running = await r.feed.waitForReport(id, childID, { after: from, read: false })
    expect(running.state).toBe('running')
    const done = await r.feed.waitForReport(id, childID, { after: running.at + 1 })
    expect(done.state).toBe('completed')
  })
})

/**
 * 2.4.3's flagged machines tools (`experimental.machines`, off in releases): `cd` (`tool/plugin/
 * cd.ts`) and `machine_{list,copy,move,forward,unforward}` (`tool/plugin/machine.ts`). Like the
 * direct tools above they are Code Mode tools, so hiding `execute` alone offers them; `cd` and
 * `machine_unforward` ask nothing, so only a whole-action deny stops them.
 */
const MACHINES = [
  'cd',
  'machine_list',
  'machine_copy',
  'machine_move',
  'machine_forward',
  'machine_unforward'
] as const

describeV2('opencode 2.x contract: the flagged machines tools', () => {
  const rig = useRig('direct-tools-machines', {
    config: (fixture) => ({ ...fixtureConfig(fixture), experimental: { machines: true } })
  })

  it('positive control: hiding Code Mode alone offers all six', async () => {
    const r = rig()
    const id = await r.createSession({ permissions: [...HIDE_CODE_MODE] })
    const tag = nonce('machines-control')
    await r.turn(id, tag)
    const tools = offered(r, tag)
    for (const tool of MACHINES) expect(tools, tool).toContain(tool)
  })

  it.each([
    ['default', false],
    ['acceptEdits', false],
    ['plan', false],
    ['auto', true]
  ] as const)('%s (classifier %s): none of the six is offered', async (mode, autoMode) => {
    const r = rig()
    const { rules, agent } = buildSessionRuleset({
      mode,
      autoMode,
      permissions: perms(),
      mcpServers: []
    })
    const id = await r.createSession({ permissions: rules, ...(agent ? { agent } : {}) })
    const tag = nonce(`machines-${mode}`)
    await r.turn(id, tag)
    const tools = offered(r, tag)
    for (const tool of MACHINES) expect(tools, tool).not.toContain(tool)
  })
})
