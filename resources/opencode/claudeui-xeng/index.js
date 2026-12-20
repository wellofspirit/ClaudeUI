// ClaudeUI's opencode 2.x plugin (ADR-097 §4, ADR-033). Loaded by the EXTERNAL
// opencode process as a DIRECTORY plugin: OPENCODE_CONFIG_CONTENT's `plugins`
// lists this directory (2.x ignores a plugin path that is a file, with only a
// warning). It is never part of a ClaudeUI bundle, so it must stay import-free:
// opencode accepts a structural default export `{ id, setup(ctx) }`
// (vendor/opencode-src/packages/core/src/plugin/module.ts).
//
// 1. Caller identity. `execute.before` may replace `event.input`; the tool runs
//    with the replacement while events and history keep the model's input
//    (packages/core/src/tool.ts). For ClaudeUI's hosted `dispatch_agent` it
//    stamps the calling session and the tool-call id (so do the media tools). The MCP host reads the
//    caller session from the request's `_meta["ai.opencode/sessionID"]` first
//    (opencode sends it on every tools/call); the stamp is the fallback, and the
//    only source of the call id that keys live streaming to the tool card.
// 2. Readiness. opencode adds an MCP server's tools to the registry ~100 ms
//    after the server reports connected, and nothing public announces it. The
//    `claudeui-xeng.tools` RPC (POST /api/rpc/claudeui-xeng/tools, per
//    location) lists the registered `claudeui_*` tools, so ClaudeUI can wait
//    until a first turn would actually be offered them.
// 3. Saved "always" allows do not answer ClaudeUI's asks (ADR-097 §3). opencode
//    appends the project's SAVED allows (`/api/permission/saved`, shared with
//    the user's own opencode through the data dir) after the configured rules,
//    so a saved row outranks any `ask` (core/src/permission.ts
//    `evaluateInput`). The `permission.evaluate` hook gets the effect opencode
//    computed and its `effect` wins: this plugin re-evaluates the CONFIGURED
//    rules only (the agent's rules, then the session's — what ClaudeUI
//    PATCHed), read from opencode itself by session id, and keeps the
//    STRICTER of the two. It only ever tightens: allow → ask/deny, never back.
//    opencode runs the hook only when its own deny check found no deny. For a
//    subagent it also holds each subagent's OWN rules on the path to the
//    root, including during the create → PATCH window.
// 4. MCP servers from the user's own opencode config are declared directly
//    (`codemode: false`), not behind Code Mode's `execute`, which ClaudeUI
//    hides (its runtime has an ungated `fetch`). A config overlay cannot do it:
//    a later config document REPLACES a whole `mcp.servers.<name>` entry
//    (core/src/config/plugin/mcp.ts), so it would need the entry's secrets.
//    The MCP transform (as opencode's own mcp-codemode-defaults plugin does)
//    edits the resolved entry in place and never reads its headers or env.
//
// 5. The model allowlist for subagents (ADR-111). opencode's `subagent` tool
//    takes a per-call `model` and falls back to the target agent's configured
//    model; opencode checks neither against ClaudeUI's per-provider allowlist.
//    `execute.before` on `subagent` resolves the EFFECTIVE model the way the
//    tool does (subagent.ts: call model > a resumed child's own model when the
//    agent is unchanged > the agent's model > a resumed child's own model again
//    when the new agent has none (switchAgent never changes it) > the parent's,
//    which is already gated) and throws (a Tool.Error the model reads) when it is off the list.
//    The allowlist arrives as this plugin's OPTIONS (`ctx.options.modelAllowlist`,
//    from the `{package, options}` entry in OPENCODE_CONFIG_CONTENT), so it is
//    stateless: opencode evicts an idle location after an hour and re-runs
//    `setup`, which re-reads the options (an RPC push would be lost). Options
//    that are missing or malformed refuse any call with a model to check (fail
//    closed); an inheriting call passes. `modelAllowed` is a copy of ClaudeUI's
//    `opencodeModelAllowed` (src/core/opencode/model-allowlist.ts; a parity
//    test pins them together).
//
// 6. `opencode_worktree_remove` is refused, in every mode. It is a direct tool
//    whose permission id is `edit` (`tool/plugin/opencode.ts` `permission:
//    "edit"`, v2.2.5), so ClaudeUI's `opencode_worktree_*` deny cannot reach it
//    (denying `edit` would hide every edit) and the edit ladder leaves it
//    unasked wherever edits are — acceptEdits included. It also takes `force`,
//    which discards uncommitted files. ClaudeUI manages the worktrees of its
//    own sessions, so `execute.before` throws (a Tool.Error the model reads)
//    before the tool resolves a path or asks anything.
//
// 7. The shared Claude skill catalog (arc "shared Claude skill catalog"). ClaudeUI
//    spawns the server with OPENCODE_DISABLE_CLAUDE_CODE_SKILLS=1, so opencode no
//    longer reads `.claude/skills` itself; `setup` fetches the catalog the host
//    resolved for THIS location (GET <options.skills.url>?directory=…, bearer
//    options.skills.token) and a `skill.transform` adds every entry whose id is
//    not already registered. External plugins run before opencode's post loaders
//    (config / `.agents` skills), whose `add` of the same id replaces ours, and
//    the built-ins are kept by the `get` check: the engine's own skills win. The
//    transform is synchronous and re-run by `ctx.skill.reload()` (State.reload
//    invalidates and every transform runs again on the next read,
//    core/src/state.ts), so the `reloadSkills` RPC re-fetches into the closure's
//    list and reloads. A failed fetch adds nothing and clears the guard's
//    `skillsLoaded` (logged by ClaudeUI, never a refusal).
//
// Only the opencode process ClaudeUI spawns loads this plugin; the user's own
// opencode keeps its own behaviour.

const HOSTED_PREFIX = 'claudeui_'
const DISPATCH_TOOL = 'claudeui_dispatch_agent'
// Media generation: the same stamp, so a call's card (and a subagent's foreground wait) follows its id.
const STAMPED_TOOLS = new Set([DISPATCH_TOOL, 'claudeui_generate_image', 'claudeui_generate_video'])
const SUBAGENT_TOOL = 'subagent'
const LIST_MODELS_TOOL = 'claudeui_list_models'
const NATIVE_MODELS_TOOL = 'opencode_models'
const WORKTREE_REMOVE_TOOL = 'opencode_worktree_remove'
const WORKTREE_REMOVE_MESSAGE =
  'ClaudeUI manages worktrees; opencode_worktree_remove is disabled in ClaudeUI sessions.'

/** opencode's `Wildcard.match` (core/src/util/wildcard.ts), verbatim in behaviour. */
export function wildcardMatch(input, pattern, platform = process.platform, ignoreCase = false) {
  const normalized = String(input).replaceAll('\\', '/')
  let escaped = String(pattern)
    .replaceAll('\\', '/')
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.')
  if (escaped.endsWith(' .*')) escaped = escaped.slice(0, -3) + '( .*)?'
  return new RegExp('^' + escaped + '$', platform === 'win32' || ignoreCase ? 'si' : 's').test(
    normalized
  )
}

const STRICTNESS = { allow: 0, ask: 1, deny: 2 }

/** The stricter of two effects; anything unknown counts as `ask`. */
export function stricter(a, b) {
  const rank = (effect) => STRICTNESS[effect] ?? STRICTNESS.ask
  return rank(b) > rank(a) ? (b in STRICTNESS ? b : 'ask') : a in STRICTNESS ? a : 'ask'
}

/**
 * opencode's verdict over CONFIGURED rules alone (`permission.ts`
 * `evaluateInput` without the saved allows): last match wins, no match = ask;
 * any resource denied → deny, any asked → ask, else allow.
 */
export function evaluateConfigured(rules, action, resources, platform = process.platform) {
  const list = Array.isArray(resources) && resources.length > 0 ? resources : ['*']
  // As in the host's foldsResourceCase: on macOS local path resources
  // ignore case, including a deny absent from the child's session snapshot.
  const fold = platform === 'darwin' && ['external_directory', 'read', 'edit'].includes(action)
  let verdict = 'allow'
  for (const resource of list) {
    let effect = 'ask'
    for (let i = rules.length - 1; i >= 0; i--) {
      const rule = rules[i]
      if (
        rule &&
        wildcardMatch(action, rule.action, platform) &&
        wildcardMatch(resource, rule.resource, platform, fold)
      ) {
        effect = rule.effect
        break
      }
    }
    if (effect === 'deny') return 'deny'
    if (effect !== 'allow') verdict = 'ask'
  }
  return verdict
}

/** opencode's rules for an agent it cannot resolve (`permission.ts` `missingAgentPermissions`). */
const MISSING_AGENT = [{ action: '*', resource: '*', effect: 'deny' }]

const unwrap = (response) =>
  response && typeof response === 'object' && 'data' in response ? response.data : response

/** Agent.list puts opencode's default agent first. */
async function agentPermissions(ctx, agentID) {
  const agent = agentID
    ? unwrap(await ctx.agent.get({ agentID }))
    : (unwrap(await ctx.agent.list({})) ?? [])[0]
  return Array.isArray(agent?.permissions) ? agent.permissions : MISSING_AGENT
}

/**
 * The `permission.evaluate` hook: keep the stricter of opencode's effect and
 * the configured-rules verdict. A failed initial read answers `ask`
 * (fail toward the human), still never looser than opencode's own effect.
 *
 * A child inherits only a snapshot of its parent's SESSION rules. Neither
 * before nor after PATCH does it encode all the agent's asks and carved
 * denies. Walk real parentIDs on every check (including resumes and agent
 * switches), evaluating each subagent independently: `git status` may carve
 * its own agent's `git *` deny but never another agent's. The primary
 * agent's rules are not inherited. A broken ancestry fails closed.
 */
export async function tightenToConfigured(ctx, event) {
  if (!event || event.effect === 'deny') return
  const evaluate = (rules) => evaluateConfigured(rules, event.action, event.resources)
  let session
  let verdict
  try {
    session = unwrap(await ctx.session.get({ sessionID: event.sessionID }))
    const rules = await agentPermissions(ctx, event.agent ?? session.agent)
    verdict = evaluate([...rules, ...(session.permissions ?? [])])
    // The wildcard MCP fallback (permission-v2.ts) reaches servers absent
    // from discovery. Its session ask must not reopen a primary agent deny.
    const fallbackAsk =
      verdict === 'ask' &&
      event.resources?.includes('*') &&
      session.permissions?.some(
        (r) => r.resource === '?' && r.effect === 'ask' && wildcardMatch(event.action, r.action)
      )
    if (session.parentID || event.action === NATIVE_MODELS_TOOL || fallbackAsk) {
      verdict = stricter(verdict, evaluate(rules))
    }
    if (session.parentID) {
      const seen = new Set([event.sessionID])
      while (session.parentID && verdict !== 'deny') {
        const sessionID = session.parentID
        if (seen.has(sessionID)) throw new Error('Cyclic session ancestry')
        seen.add(sessionID)
        const parent = unwrap(await ctx.session.get({ sessionID }))
        if (parent?.id !== sessionID) throw new Error('Missing parent session')
        if (!parent.parentID) break
        if (!parent.agent) throw new Error('Missing parent subagent')
        verdict = stricter(verdict, evaluate(await agentPermissions(ctx, parent.agent)))
        session = parent
      }
    }
  } catch {
    verdict = session?.parentID || event.action === NATIVE_MODELS_TOOL ? 'deny' : 'ask'
  }
  event.effect = stricter(event.effect, verdict)
}

// ── The model allowlist gate ────────────────────────────────────────────────

/**
 * Does `allowlist` permit the model value `provider/id[#variant]`? A provider
 * with no entry is unrestricted; one with an entry allows only the listed ids
 * (the variant is not part of the id; the id is everything after the FIRST
 * `/`). Same behaviour as ClaudeUI's `opencodeModelAllowed`.
 */
export function modelAllowed(allowlist, value) {
  const bare = String(value).split('#')[0]
  const slash = bare.indexOf('/')
  if (slash < 0) return false
  const allowed = Object.prototype.hasOwnProperty.call(allowlist, bare.slice(0, slash))
    ? allowlist[bare.slice(0, slash)]
    : undefined
  return !allowed || allowed.includes(bare.slice(slash + 1))
}

/** The plugin's allowlist option, or null when it is missing or malformed. */
export function readAllowlist(options) {
  const list = options && typeof options === 'object' ? options.modelAllowlist : undefined
  if (!list || typeof list !== 'object' || Array.isArray(list)) return null
  for (const ids of Object.values(list)) {
    if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string')) return null
  }
  return list
}

const nonEmpty = (value) => (typeof value === 'string' && value !== '' ? value : undefined)

/** `provider/id` of an opencode model struct (`{providerID, id, variant?}`), or undefined. */
const modelRef = (model) =>
  model && typeof model.providerID === 'string' && typeof model.id === 'string'
    ? `${model.providerID}/${model.id}`
    : undefined

const LIST_HINT = `Call ${LIST_MODELS_TOOL} to see the models you may use, or omit the model parameter to use your own model.`

function offListCallMessage(allowlist, value) {
  const bare = String(value).split('#')[0]
  const slash = bare.indexOf('/')
  const provider = slash < 0 ? bare : bare.slice(0, slash)
  const allowed = Object.prototype.hasOwnProperty.call(allowlist, provider)
    ? allowlist[provider]
    : undefined
  const which = allowed ? ` Allowed for "${provider}": ${allowed.join(', ') || '(none)'}.` : ''
  return `Model "${bare}" is not allowed by ClaudeUI's model allowlist.${which} ${LIST_HINT}`
}

const UNAVAILABLE_MESSAGE =
  "ClaudeUI's model allowlist is unavailable; omit the model parameter to use your own model."

/**
 * The model a `subagent` call would run on, when it is not the parent's:
 * `{ kind: 'call' | 'agent' | 'session', value, agent }`; null = inherits.
 * Mirrors subagent.ts: the call's `model` wins; else a RESUMED child
 * (`sessionID`) keeps its own model when `agent` is its agent, and takes the
 * target agent's model when it is a different one — or keeps its own when that
 * agent has none; else the target agent's.
 * `event.agent` is the CALLER, never the target.
 */
async function effectiveSubagentModel(ctx, input) {
  const agent = nonEmpty(input.agent)
  const call = nonEmpty(input.model)
  if (call) return { kind: 'call', value: call, agent }
  const sessionID = nonEmpty(input.sessionID)
  let child
  if (sessionID) {
    child = unwrap(await ctx.session.get({ sessionID }))
    if (child && child.agent === agent) {
      const value = modelRef(child.model)
      return value ? { kind: 'session', value, agent } : null
    }
  }
  if (agent) {
    const target = unwrap(await ctx.agent.get({ agentID: agent }))
    const value = modelRef(target?.model)
    if (value) return { kind: 'agent', value, agent }
  }
  // A resumed child switched to an agent WITHOUT a model keeps the model it
  // already has (switchAgent never changes it): that stored model still runs.
  const stored = child ? modelRef(child.model) : undefined
  return stored ? { kind: 'session', value: stored, agent } : null
}

/**
 * The `execute.before` gate for `subagent`: throw when the effective model is
 * off ClaudeUI's allowlist. An empty allowlist restricts nothing, so it is
 * answered without reading anything from opencode. A failed read of the
 * session or agent refuses the call (fail closed; opencode would have failed
 * an unknown agent or session itself anyway).
 */
export async function gateSubagentModel(ctx, event, allowlist) {
  const input = event.input && typeof event.input === 'object' ? event.input : {}
  if (allowlist && Object.keys(allowlist).length === 0) return
  let effective
  try {
    effective = await effectiveSubagentModel(ctx, input)
  } catch {
    const what = nonEmpty(input.sessionID)
      ? 'the resumed subagent session'
      : `agent "${nonEmpty(input.agent) ?? ''}"`
    throw new Error(
      `ClaudeUI could not read ${what} to check its model against the model allowlist. Check the agent name, or omit the model parameter to use your own model.`
    )
  }
  if (!effective) return
  if (!allowlist) throw new Error(UNAVAILABLE_MESSAGE)
  if (modelAllowed(allowlist, effective.value)) return
  if (effective.kind === 'call') throw new Error(offListCallMessage(allowlist, effective.value))
  throw new Error(
    `Agent "${effective.agent ?? ''}" runs on model "${effective.value}", which ClaudeUI's model allowlist does not allow. Pass an allowed model with the model parameter (${LIST_MODELS_TOOL} lists them), or choose another agent.`
  )
}

// ── The shared Claude skill catalog ────────────────────────────────────────

const SKILLS_FETCH_TIMEOUT_MS = 5_000

/** The plugin's `skills` option `{url, token}`, or null when missing or malformed. */
export function readSkillsEndpoint(options) {
  const skills = options && typeof options === 'object' ? options.skills : undefined
  return skills && typeof skills.url === 'string' && typeof skills.token === 'string'
    ? { url: skills.url, token: skills.token }
    : null
}

/**
 * The catalog the host resolved for `directory`, as `Skill.Info` values. Throws on a
 * transport or shape failure; an entry without a string id, name, path or content
 * is dropped.
 */
export async function fetchSkills(endpoint, directory, fetchFn = fetch) {
  const response = await fetchFn(`${endpoint.url}?directory=${encodeURIComponent(directory)}`, {
    headers: { authorization: `Bearer ${endpoint.token}` },
    signal: AbortSignal.timeout(SKILLS_FETCH_TIMEOUT_MS)
  })
  if (!response.ok) throw new Error(`skills endpoint answered ${response.status}`)
  const body = await response.json()
  if (!body || !Array.isArray(body.skills)) throw new Error('skills endpoint answered no list')
  return body.skills
    .filter(
      (s) =>
        s &&
        typeof s.id === 'string' &&
        s.id !== '' &&
        typeof s.name === 'string' &&
        typeof s.path === 'string' &&
        typeof s.content === 'string'
    )
    .map((s) => ({
      id: s.id,
      name: s.name,
      ...(typeof s.description === 'string' ? { description: s.description } : {}),
      ...(typeof s.autoinvoke === 'boolean' ? { autoinvoke: s.autoinvoke } : {}),
      path: s.path,
      content: s.content
    }))
}

export default {
  id: 'claudeui-xeng',
  setup: async (ctx) => {
    // Read per `setup`, never cached across a location eviction: the options
    // belong to the entry opencode re-runs `setup` with.
    const allowlist = readAllowlist(ctx.options)
    // OpenCode requests summaries for explicit effort variants, but omits the
    // entire reasoning object on Astra's default. Leave effort to the provider
    // and preserve configured settings. Transform existing models only.
    await ctx.model?.transform((models) => {
      for (const model of models.list('openai')) {
        if (model.id !== 'gpt-6.3-astra' && model.id !== 'gpt-6.3-astra-fast') continue
        models.update(model.providerID, model.id, (draft) => {
          draft.settings = { reasoningSummary: 'auto', ...draft.settings }
        })
      }
    })
    await ctx.tool.hook('execute.before', async (event) => {
      if (!event) return
      if (event.tool === WORKTREE_REMOVE_TOOL) throw new Error(WORKTREE_REMOVE_MESSAGE)
      // A resource-scoped MCP ask can make this direct lookup visible again.
      // Unlike an MCP tool it never calls permission.assert. Enforce configured
      // denies here; ordinary model listings still need no approval.
      if (event.tool === NATIVE_MODELS_TOOL) {
        const check = {
          sessionID: event.sessionID,
          agent: event.agent,
          action: event.tool,
          resources: ['*'],
          effect: 'allow'
        }
        await tightenToConfigured(ctx, check)
        if (check.effect === 'deny') throw new Error('Permission denied for opencode_models')
        return
      }
      if (event.tool === SUBAGENT_TOOL) return gateSubagentModel(ctx, event, allowlist)
      if (!STAMPED_TOOLS.has(event.tool)) return
      const input = event.input && typeof event.input === 'object' ? event.input : {}
      event.input = {
        ...input,
        __xeng_caller_session: event.sessionID,
        ...(event.id ? { __xeng_call_id: event.id } : {})
      }
    })
    // What the `guard` RPC reports: ClaudeUI refuses to run sessions on a
    // server where these are not all registered (OpencodeServerManager).
    const guard = {
      permissionHook: false,
      mcpDirect: false,
      modelGate: false,
      allowlistLoaded: false,
      skillsLoaded: false
    }
    // The `execute.before` hook above is registered (a failed registration threw).
    guard.modelGate = true
    // Whether the options parsed. Not a refusal on its own (a missing list
    // already fails closed per call), but ClaudeUI warns when it is false.
    guard.allowlistLoaded = allowlist !== null
    await ctx.permission.hook('evaluate', (event) => tightenToConfigured(ctx, event))
    guard.permissionHook = true
    await ctx.mcp.transform((editor) => {
      for (const [, server] of editor.list()) {
        if (server && typeof server === 'object') server.codemode = false
      }
    })
    guard.mcpDirect = true
    // The Claude skill catalog for this location. `catalog` is what the transform adds; the
    // transform never awaits (it re-runs on every rebuild), so it only reads the closure.
    const skillsEndpoint = readSkillsEndpoint(ctx.options)
    const directory = ctx.location?.directory
    let catalog = []
    const loadCatalog = async () => {
      if (!skillsEndpoint || typeof directory !== 'string') return false
      try {
        catalog = await fetchSkills(skillsEndpoint, directory)
        return true
      } catch {
        return false
      }
    }
    // A throwing skill API (an opencode bump) must not stop the guard RPC from registering.
    try {
      guard.skillsLoaded = await loadCatalog()
      await ctx.skill.transform((editor) => {
        for (const skill of catalog) if (!editor.get(skill.id)) editor.add(skill)
      })
    } catch {
      guard.skillsLoaded = false
    }
    await ctx.rpc.register(
      {
        id: 'claudeui-xeng',
        methods: {
          tools: {
            input: { type: 'object' },
            output: {
              type: 'object',
              properties: { tools: { type: 'array', items: { type: 'string' } } },
              required: ['tools']
            }
          },
          guard: {
            input: { type: 'object' },
            output: {
              type: 'object',
              properties: {
                permissionHook: { type: 'boolean' },
                mcpDirect: { type: 'boolean' },
                modelGate: { type: 'boolean' },
                allowlistLoaded: { type: 'boolean' },
                skillsLoaded: { type: 'boolean' }
              },
              required: [
                'permissionHook',
                'mcpDirect',
                'modelGate',
                'allowlistLoaded',
                'skillsLoaded'
              ]
            }
          },
          // Re-fetch the catalog and rebuild the skill registry (a failed fetch keeps the old list).
          reloadSkills: {
            input: { type: 'object' },
            output: {
              type: 'object',
              properties: { loaded: { type: 'boolean' }, count: { type: 'number' } },
              required: ['loaded', 'count']
            }
          }
        },
        events: {}
      },
      {
        tools: async () => ({
          tools: (await ctx.tool.list())
            .map((tool) => tool.id)
            .filter((id) => typeof id === 'string' && id.startsWith(HOSTED_PREFIX))
            .sort()
        }),
        guard: async () => ({ ...guard }),
        reloadSkills: async () => {
          const loaded = await loadCatalog()
          guard.skillsLoaded = loaded
          if (loaded) await ctx.skill.reload()
          return { loaded, count: catalog.length }
        }
      }
    )
  }
}
