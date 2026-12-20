/**
 * @vitest-environment node
 *
 * The opencode 2.x `claudeui-xeng` DIRECTORY plugin (ADR-097 §4):
 * `resources/opencode/claudeui-xeng/index.js`. It runs inside the EXTERNAL
 * opencode process, so it is loaded here the way opencode loads it — as a
 * plain ES module — against a fake plugin context.
 */
import { afterEach, describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const DIR = join(__dirname, '..', '..', '..', '..', 'resources', 'opencode', 'claudeui-xeng')

interface HookEvent {
  tool: string
  sessionID: string
  id?: string
  input: unknown
}
type Hook = (event: HookEvent) => Promise<void>
interface RpcDefinition {
  id: string
  methods: Record<string, { input: unknown; output: unknown }>
  events: Record<string, unknown>
}
interface Plugin {
  id: string
  setup: (ctx: unknown) => Promise<void>
}

interface Extra {
  options?: unknown
  session?: unknown
  agent?: unknown
  location?: unknown
  skill?: unknown
  model?: unknown
}

async function load(
  tools: string[] = [],
  extra: Extra = {}
): Promise<{
  plugin: Plugin
  hooks: Record<string, Hook>
  rpc: { definition: RpcDefinition; handlers: Record<string, (input: unknown) => Promise<unknown>> }
}> {
  const plugin = (await import(pathToFileURL(join(DIR, 'index.js')).href)).default as Plugin
  const hooks: Record<string, Hook> = {}
  let rpc: Awaited<ReturnType<typeof load>>['rpc'] | undefined
  await plugin.setup({
    skill: { transform: async () => ({ dispose: async () => {} }), reload: async () => {} },
    ...extra,
    tool: {
      hook: async (name: string, cb: Hook) => {
        hooks[name] = cb
        return { dispose: async () => {} }
      },
      list: async () => tools.map((id) => ({ id }))
    },
    // Exercised in claudeui-xeng-permission.test.ts.
    permission: { hook: async () => ({ dispose: async () => {} }) },
    mcp: { transform: async () => ({ dispose: async () => {} }) },
    rpc: {
      register: async (
        definition: RpcDefinition,
        handlers: Record<string, () => Promise<unknown>>
      ) => {
        rpc = { definition, handlers }
        return { dispose: async () => {}, events: { emit: async () => {} } }
      }
    }
  })
  return { plugin, hooks, rpc: rpc! }
}

describe('claudeui-xeng plugin (opencode 2.x directory plugin)', () => {
  it('requests Astra summaries without picking effort or replacing native settings', async () => {
    type Draft = { settings?: Record<string, string> }
    const rows: Record<string, Draft> = {
      'gpt-6.3-astra': {},
      'gpt-6.3-astra-fast': { settings: { reasoningSummary: 'detailed', serviceTier: 'fast' } },
      'gpt-6-luna': {}
    }
    const editor = {
      list: (providerID: string) => Object.keys(rows).map((id) => ({ providerID, id })),
      update: (provider: string, id: string, edit: (draft: Draft) => void) => {
        expect(provider).toBe('openai')
        edit(rows[id])
      }
    }
    await load([], {
      model: { transform: (apply: (models: typeof editor) => void) => apply(editor) }
    })
    expect(rows).toEqual({
      'gpt-6.3-astra': { settings: { reasoningSummary: 'auto' } },
      'gpt-6.3-astra-fast': { settings: { reasoningSummary: 'detailed', serviceTier: 'fast' } },
      'gpt-6-luna': {}
    })
  })

  it('is a directory plugin: index.js + a module package.json, import-free', () => {
    const pkg = JSON.parse(readFileSync(join(DIR, 'package.json'), 'utf8'))
    expect(pkg).toMatchObject({ type: 'module', main: 'index.js' })
    const source = readFileSync(join(DIR, 'index.js'), 'utf8')
    expect(source).not.toMatch(/^\s*import\s/m)
    expect(source).not.toMatch(/\brequire\(/)
  })

  it('exports { id, setup } — the Promise-API module shape', async () => {
    const { plugin } = await load()
    expect(plugin.id).toBe('claudeui-xeng')
    expect(typeof plugin.setup).toBe('function')
  })

  it('stamps the caller session and the call id into claudeui_dispatch_agent input', async () => {
    const { hooks } = await load()
    const original = { engine: 'claude', prompt: 'x' }
    const event: HookEvent = {
      tool: 'claudeui_dispatch_agent',
      sessionID: 'ses_1',
      id: 'call_1',
      input: original
    }
    await hooks['execute.before'](event)
    expect(event.input).toEqual({
      engine: 'claude',
      prompt: 'x',
      __xeng_caller_session: 'ses_1',
      __xeng_call_id: 'call_1'
    })
    // A replacement object: what opencode stores (the model's input) is untouched.
    expect(original).toEqual({ engine: 'claude', prompt: 'x' })
  })

  it('omits the call id when the event has none', async () => {
    const { hooks } = await load()
    const event: HookEvent = { tool: 'claudeui_dispatch_agent', sessionID: 'ses_1', input: {} }
    await hooks['execute.before'](event)
    expect(event.input).toEqual({ __xeng_caller_session: 'ses_1' })
  })

  it('stamps the caller session and the call id into the media tools too', async () => {
    const { hooks } = await load()
    for (const tool of ['claudeui_generate_image', 'claudeui_generate_video']) {
      const event: HookEvent = { tool, sessionID: 'ses_1', id: 'call_9', input: { prompt: 'p' } }
      await hooks['execute.before'](event)
      expect(event.input).toEqual({
        prompt: 'p',
        __xeng_caller_session: 'ses_1',
        __xeng_call_id: 'call_9'
      })
    }
  })

  it("leaves every other tool's input alone (incl. other hosted tools)", async () => {
    const { hooks } = await load()
    for (const tool of ['read', 'shell', 'claudeui_create_mockup', 'fx_dispatch_agent']) {
      const input = { path: '/etc/hosts' }
      const event: HookEvent = { tool, sessionID: 'ses_1', id: 'c', input }
      await hooks['execute.before'](event)
      expect(event.input).toBe(input)
    }
  })

  it('tolerates a missing or non-object input', async () => {
    const { hooks } = await load()
    const event: HookEvent = {
      tool: 'claudeui_dispatch_agent',
      sessionID: 's',
      id: 'c',
      input: null
    }
    await hooks['execute.before'](event)
    expect(event.input).toEqual({ __xeng_caller_session: 's', __xeng_call_id: 'c' })
  })

  it('registers the readiness RPC: claudeui-xeng.tools lists registered claudeui_* tools, sorted', async () => {
    const { rpc } = await load([
      'read',
      'claudeui_show_mockup',
      'claudeui_dispatch_agent',
      'fx_echo',
      'claudeui_create_mockup'
    ])
    expect(rpc.definition.id).toBe('claudeui-xeng')
    expect(Object.keys(rpc.definition.methods)).toEqual(['tools', 'guard', 'reloadSkills'])
    expect(rpc.definition.events).toEqual({})
    await expect(rpc.handlers.tools({})).resolves.toEqual({
      tools: ['claudeui_create_mockup', 'claudeui_dispatch_agent', 'claudeui_show_mockup']
    })
  })
})

// ── The subagent model gate (ADR-111) ───────────────────────────────────────

type Model = { providerID: string; id: string; variant?: string }
interface Scripted {
  /** `agent.get` answers by agent id (a missing id throws, like opencode's 404). */
  agents?: Record<string, { model?: Model }>
  /** `session.get` answers by session id. */
  sessions?: Record<string, { agent?: string; model?: Model }>
  options?: unknown
}

/** The plugin against a fake opencode whose agent/session reads are scripted and counted. */
async function gate(scripted: Scripted) {
  const reads: string[] = []
  const { hooks, rpc } = await load([], {
    options: scripted.options,
    agent: {
      get: async ({ agentID }: { agentID: string }) => {
        reads.push(`agent ${agentID}`)
        const agent = scripted.agents?.[agentID]
        if (!agent) throw new Error('Agent not found')
        return { data: agent }
      }
    },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => {
        reads.push(`session ${sessionID}`)
        const session = scripted.sessions?.[sessionID]
        if (!session) throw new Error('Session not found')
        return { data: session }
      }
    }
  })
  const call = (input: unknown, tool = 'subagent') => {
    const event: HookEvent = { tool, sessionID: 'ses_parent', id: 'call_1', input }
    return { event, run: () => hooks['execute.before'](event) }
  }
  return { call, reads, rpc }
}

const OPTIONS = { modelAllowlist: { openai: ['gpt-a', 'gpt-b'], anthropic: [] } }
const m = (providerID: string, id: string, variant?: string): Model => ({
  providerID,
  id,
  ...(variant ? { variant } : {})
})

describe('claudeui-xeng plugin: subagent model gate', () => {
  it('refuses an off-list call model with the allowed ids and the way out', async () => {
    const { call } = await gate({ options: OPTIONS })
    const { run } = call({ agent: 'general', prompt: 'x', model: 'openai/gpt-z#high' })
    await expect(run()).rejects.toThrow(
      'Model "openai/gpt-z" is not allowed by ClaudeUI\'s model allowlist. Allowed for "openai": gpt-a, gpt-b. ' +
        'Call claudeui_list_models to see the models you may use, or omit the model parameter to use your own model.'
    )
  })

  it('a provider restricted to nothing refuses every model of it', async () => {
    const { call } = await gate({ options: OPTIONS })
    await expect(call({ agent: 'general', model: 'anthropic/claude-x' }).run()).rejects.toThrow(
      'Allowed for "anthropic": (none).'
    )
  })

  it('passes an allowed call model (variant ignored) and a provider without an entry; the input is untouched', async () => {
    const { call, reads } = await gate({ options: OPTIONS })
    for (const model of ['openai/gpt-a', 'openai/gpt-b#high', 'local/anything']) {
      const input = { agent: 'general', prompt: 'x', model }
      const { event, run } = call(input)
      await run()
      expect(event.input).toBe(input)
    }
    // An explicit model needs no read from opencode.
    expect(reads).toEqual([])
  })

  it('an empty allowlist restricts nothing and reads nothing, with or without a model', async () => {
    const { call, reads } = await gate({
      options: { modelAllowlist: {} },
      agents: { general: { model: m('openai', 'gpt-z') } }
    })
    await call({ agent: 'general', model: 'openai/gpt-z' }).run()
    await call({ agent: 'general' }).run()
    expect(reads).toEqual([])
  })

  it('no model anywhere (the agent has none, no call model): inherits the gated parent model', async () => {
    const { call, reads } = await gate({ options: OPTIONS, agents: { general: {} } })
    await call({ agent: 'general', prompt: 'x' }).run()
    // opencode strips an empty model/sessionID before this hook, but be robust to both.
    await call({ agent: 'general', model: '', sessionID: '' }).run()
    expect(reads).toEqual(['agent general', 'agent general'])
  })

  it('refuses an agent pinned to an off-list model, allows an allowed or unrestricted one, reads the TARGET agent', async () => {
    const { call, reads } = await gate({
      options: OPTIONS,
      agents: {
        pinned: { model: m('openai', 'gpt-z', 'high') },
        fine: { model: m('openai', 'gpt-a') },
        free: { model: m('local', 'x') }
      }
    })
    await expect(call({ agent: 'pinned', prompt: 'x' }).run()).rejects.toThrow(
      'Agent "pinned" runs on model "openai/gpt-z", which ClaudeUI\'s model allowlist does not allow. ' +
        'Pass an allowed model with the model parameter (claudeui_list_models lists them), or choose another agent.'
    )
    await call({ agent: 'fine' }).run()
    await call({ agent: 'free' }).run()
    expect(reads).toEqual(['agent pinned', 'agent fine', 'agent free'])
  })

  it("an allowed call model wins over an off-list agent model (the agent's model is not consulted)", async () => {
    const { call, reads } = await gate({
      options: OPTIONS,
      agents: { pinned: { model: m('openai', 'gpt-z') } }
    })
    await call({ agent: 'pinned', model: 'openai/gpt-a' }).run()
    expect(reads).toEqual([])
  })

  it('resume with the SAME agent checks the child session model, not the agent model', async () => {
    const { call, reads } = await gate({
      options: OPTIONS,
      agents: { general: { model: m('openai', 'gpt-a') } },
      sessions: {
        ses_off: { agent: 'general', model: m('openai', 'gpt-z') },
        ses_ok: { agent: 'general', model: m('openai', 'gpt-b') }
      }
    })
    await expect(
      call({ agent: 'general', sessionID: 'ses_off', prompt: 'x' }).run()
    ).rejects.toThrow('runs on model "openai/gpt-z"')
    await call({ agent: 'general', sessionID: 'ses_ok', prompt: 'x' }).run()
    // The agent (allowed model) is never read for a same-agent resume.
    expect(reads).toEqual(['session ses_off', 'session ses_ok'])
  })

  it('resume with a DIFFERENT agent takes that agent model: an off-list session model is then irrelevant', async () => {
    const { call } = await gate({
      options: OPTIONS,
      agents: { good: { model: m('openai', 'gpt-a') }, bad: { model: m('openai', 'gpt-z') } },
      sessions: { ses_1: { agent: 'general', model: m('openai', 'gpt-z') } }
    })
    await call({ agent: 'good', sessionID: 'ses_1' }).run()
    await expect(call({ agent: 'bad', sessionID: 'ses_1' }).run()).rejects.toThrow(
      'Agent "bad" runs on model "openai/gpt-z"'
    )
  })

  it('resume with a DIFFERENT agent that has NO model: the child keeps its own stored model, which is checked', async () => {
    const { call, reads } = await gate({
      options: OPTIONS,
      agents: { plain: {}, good: { model: m('openai', 'gpt-a') } },
      sessions: {
        ses_off: { agent: 'general', model: m('openai', 'gpt-z') },
        ses_ok: { agent: 'general', model: m('openai', 'gpt-b') },
        ses_none: { agent: 'general' }
      }
    })
    await expect(call({ agent: 'plain', sessionID: 'ses_off' }).run()).rejects.toThrow(
      'Agent "plain" runs on model "openai/gpt-z"'
    )
    await call({ agent: 'plain', sessionID: 'ses_ok' }).run()
    // A child with no stored model either inherits (nothing to check).
    await call({ agent: 'plain', sessionID: 'ses_none' }).run()
    // An agent WITH a model still overrides the stored one.
    await call({ agent: 'good', sessionID: 'ses_off' }).run()
    expect(reads).toEqual([
      'session ses_off',
      'agent plain',
      'session ses_ok',
      'agent plain',
      'session ses_none',
      'agent plain',
      'session ses_off',
      'agent good'
    ])
  })

  it('an explicit call model wins over a resumed session (and reads nothing)', async () => {
    const { call, reads } = await gate({
      options: OPTIONS,
      sessions: { ses_1: { agent: 'general', model: m('openai', 'gpt-z') } }
    })
    await call({ agent: 'general', sessionID: 'ses_1', model: 'openai/gpt-a' }).run()
    expect(reads).toEqual([])
  })

  it('missing or malformed options + a model to check: refuse; an inheriting call passes', async () => {
    const unavailable =
      "ClaudeUI's model allowlist is unavailable; omit the model parameter to use your own model."
    for (const options of [
      undefined,
      {},
      { modelAllowlist: 'openai' },
      { modelAllowlist: [] },
      { modelAllowlist: { openai: 'gpt-a' } },
      { modelAllowlist: { openai: [1] } }
    ]) {
      const { call } = await gate({
        options,
        agents: { pinned: { model: m('openai', 'gpt-a') }, plain: {} }
      })
      await expect(call({ agent: 'plain', model: 'openai/gpt-a' }).run()).rejects.toThrow(
        unavailable
      )
      await expect(call({ agent: 'pinned' }).run()).rejects.toThrow(unavailable)
      await call({ agent: 'plain' }).run()
    }
  })

  it('a failed agent/session read refuses the call (fail closed) with the way out', async () => {
    const { call } = await gate({ options: OPTIONS })
    await expect(call({ agent: 'ghost', prompt: 'x' }).run()).rejects.toThrow(
      'could not read agent "ghost"'
    )
    await expect(call({ agent: 'general', sessionID: 'ses_ghost' }).run()).rejects.toThrow(
      'could not read the resumed subagent session'
    )
  })

  it('never touches any other tool (a model-looking input passes, nothing is read)', async () => {
    const { call, reads } = await gate({ options: OPTIONS })
    for (const tool of ['read', 'task', 'claudeui_create_mockup']) {
      const input = { model: 'openai/gpt-z' }
      const { event, run } = call(input, tool)
      await run()
      expect(event.input).toBe(input)
    }
    expect(reads).toEqual([])
  })

  it('keeps the dispatch stamping next to the gate', async () => {
    const { call } = await gate({ options: OPTIONS })
    const { event, run } = call({ engine: 'claude' }, 'claudeui_dispatch_agent')
    await run()
    expect(event.input).toMatchObject({ __xeng_caller_session: 'ses_parent' })
  })

  it('the guard RPC reports the gate (the plugin registered it)', async () => {
    const { rpc } = await gate({ options: OPTIONS })
    await expect(rpc.handlers.guard({})).resolves.toMatchObject({ modelGate: true })
    const required = (rpc.definition.methods.guard.output as { required: string[] }).required
    expect(required).toContain('modelGate')
    expect(required).toContain('allowlistLoaded')
  })

  it('the guard RPC reports whether the allowlist option parsed (never a refusal on its own)', async () => {
    for (const [options, loaded] of [
      [OPTIONS, true],
      [{ modelAllowlist: {} }, true],
      [undefined, false],
      [{ modelAllowlist: { openai: 'gpt-a' } }, false]
    ] as const) {
      const { rpc } = await gate({ options })
      await expect(rpc.handlers.guard({})).resolves.toMatchObject({
        modelGate: true,
        allowlistLoaded: loaded
      })
    }
  })
})

// ── opencode_worktree_remove (header §6) ────────────────────────────────────

describe('claudeui-xeng plugin: opencode_worktree_remove is refused', () => {
  const MESSAGE =
    'ClaudeUI manages worktrees; opencode_worktree_remove is disabled in ClaudeUI sessions.'

  it('throws before the tool runs, with the message the model reads', async () => {
    const { hooks } = await load()
    const event: HookEvent = {
      tool: 'opencode_worktree_remove',
      sessionID: 'ses_1',
      id: 'call_1',
      input: { directory: '/tmp/wt', force: true }
    }
    await expect(hooks['execute.before'](event)).rejects.toThrow(MESSAGE)
    // The input is untouched: nothing rewrote what the tool would have received.
    expect(event.input).toEqual({ directory: '/tmp/wt', force: true })
  })

  it('refuses the direct model lookup if its permissions cannot be read', async () => {
    const { hooks } = await load()
    await expect(
      hooks['execute.before']({ tool: 'opencode_models', sessionID: 's', input: {} })
    ).rejects.toThrow('Permission denied for opencode_models')
  })

  it('refuses with and without `force`, and leaves unrelated tools alone', async () => {
    const { hooks } = await load()
    for (const input of [
      { directory: '/tmp/wt' },
      { directory: '/tmp/wt', force: true },
      {},
      null
    ]) {
      await expect(
        hooks['execute.before']({
          tool: 'opencode_worktree_remove',
          sessionID: 's',
          id: 'c',
          input
        })
      ).rejects.toThrow(MESSAGE)
    }
    // The sibling opencode_* tools keep working (worktree_create/list, the
    // MCP resource tools) — only the removal is ClaudeUI's to refuse.
    for (const tool of [
      'opencode_worktree_create',
      'opencode_worktree_list',
      'opencode_read_mcp_resource',
      'edit',
      'shell',
      'read'
    ]) {
      const input = { directory: '/tmp/wt', path: '/etc/hosts' }
      const event: HookEvent = { tool, sessionID: 's', id: 'c', input }
      await hooks['execute.before'](event)
      expect(event.input, tool).toBe(input)
    }
  })
})

// ── The shared Claude skill catalog (header §7) ─────────────────────────────

describe('claudeui-xeng plugin: the shared Claude skill catalog', () => {
  const ENDPOINT = { url: 'http://127.0.0.1:4242/skills', token: 'tok' }
  const OPTIONS = { modelAllowlist: {}, skills: ENDPOINT }
  const LOCATION = { directory: '/work/proj' }
  type Editor = { get: (id: string) => unknown; add: (skill: unknown) => void }
  const entry = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    name: id,
    description: `desc ${id}`,
    autoinvoke: true,
    path: `/skills/${id}/SKILL.md`,
    content: `body ${id}`,
    ...extra
  })

  /** A fetch answering `skills` (or failing) and recording each call. */
  function stubFetch(answer: () => unknown): { calls: { url: string; auth: string }[] } {
    const calls: { url: string; auth: string }[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: { headers: Record<string, string> }) => {
        calls.push({ url, auth: init.headers.authorization })
        const body = answer()
        if (body instanceof Error) throw body
        return { ok: true, status: 200, json: async () => body }
      })
    )
    return { calls }
  }

  /** Load with a skill domain that keeps the transform, so a test can rebuild the registry. */
  async function withSkills(options: unknown = OPTIONS) {
    let transform: ((editor: Editor) => void) | undefined
    const reload = vi.fn(async () => {})
    const loaded = await load([], {
      options,
      location: LOCATION,
      skill: {
        transform: async (cb: (editor: Editor) => void) => {
          transform = cb
          return { dispose: async () => {} }
        },
        reload
      }
    })
    /** The registry a rebuild yields: `existing` ids first (built-ins / earlier plugins), then ours. */
    const rebuild = (existing: Record<string, unknown> = {}): Record<string, unknown> => {
      const map = new Map(Object.entries(existing))
      transform?.({
        get: (id) => map.get(id),
        add: (skill) => map.set((skill as { id: string }).id, skill)
      })
      return Object.fromEntries(map)
    }
    return { ...loaded, rebuild, reload }
  }

  afterEach(() => vi.unstubAllGlobals())

  it('fetches the location catalog with the bearer and adds every entry', async () => {
    const { calls } = stubFetch(() => ({ skills: [entry('a'), entry('p:s')] }))
    const { rebuild, rpc } = await withSkills()
    expect(calls).toEqual([
      { url: `${ENDPOINT.url}?directory=${encodeURIComponent('/work/proj')}`, auth: 'Bearer tok' }
    ])
    expect(Object.keys(rebuild())).toEqual(['a', 'p:s'])
    await expect(rpc.handlers.guard({})).resolves.toMatchObject({ skillsLoaded: true })
  })

  it('an id the registry already has keeps the existing skill (the engine wins)', async () => {
    stubFetch(() => ({ skills: [entry('a'), entry('b')] }))
    const { rebuild } = await withSkills()
    const own = { id: 'a', name: 'a', path: '/.agents/skills/a/SKILL.md', content: 'engine' }
    const registry = rebuild({ a: own })
    expect(registry.a).toBe(own)
    expect(registry.b).toMatchObject({ content: 'body b' })
  })

  it('drops malformed entries', async () => {
    stubFetch(() => ({ skills: [entry('ok'), { id: 'no-path', name: 'x', content: '' }, null] }))
    const { rebuild } = await withSkills()
    expect(Object.keys(rebuild())).toEqual(['ok'])
  })

  it('a failed fetch adds nothing, sets skillsLoaded false and never throws out of setup', async () => {
    stubFetch(() => new Error('connection refused'))
    const { rebuild, rpc } = await withSkills()
    expect(rebuild()).toEqual({})
    await expect(rpc.handlers.guard({})).resolves.toMatchObject({ skillsLoaded: false })
  })

  it('a throwing skill.transform still registers the guard, with skillsLoaded false', async () => {
    stubFetch(() => ({ skills: [entry('a')] }))
    const { rpc } = await load([], {
      options: OPTIONS,
      location: LOCATION,
      skill: {
        transform: async () => {
          throw new Error('api moved')
        },
        reload: async () => {}
      }
    })
    await expect(rpc.handlers.guard({})).resolves.toMatchObject({ skillsLoaded: false })
  })

  it('no endpoint option: nothing fetched, skillsLoaded false', async () => {
    const { calls } = stubFetch(() => ({ skills: [entry('a')] }))
    const { rebuild, rpc } = await withSkills({ modelAllowlist: {} })
    expect(calls).toEqual([])
    expect(rebuild()).toEqual({})
    await expect(rpc.handlers.guard({})).resolves.toMatchObject({ skillsLoaded: false })
  })

  it('reloadSkills re-fetches, rebuilds through skill.reload, and keeps the old list on failure', async () => {
    let answer: unknown = { skills: [entry('a')] }
    stubFetch(() => answer)
    const { rebuild, rpc, reload } = await withSkills()
    answer = { skills: [entry('a'), entry('b')] }
    await expect(rpc.handlers.reloadSkills({})).resolves.toEqual({ loaded: true, count: 2 })
    expect(reload).toHaveBeenCalledTimes(1)
    expect(Object.keys(rebuild())).toEqual(['a', 'b'])
    answer = new Error('down')
    await expect(rpc.handlers.reloadSkills({})).resolves.toEqual({ loaded: false, count: 2 })
    expect(reload).toHaveBeenCalledTimes(1)
    expect(Object.keys(rebuild())).toEqual(['a', 'b'])
    await expect(rpc.handlers.guard({})).resolves.toMatchObject({ skillsLoaded: false })
  })

  it('the guard schema requires skillsLoaded', async () => {
    stubFetch(() => ({ skills: [] }))
    const { rpc } = await withSkills()
    const required = (rpc.definition.methods.guard.output as { required: string[] }).required
    expect(required).toContain('skillsLoaded')
    expect(Object.keys(rpc.definition.methods)).toContain('reloadSkills')
  })
})
