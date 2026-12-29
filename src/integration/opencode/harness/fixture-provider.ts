/**
 * Localhost model provider for the opencode 2.x contract suite: an
 * OpenAI-compatible `chat.completions` streamer, scripted by markers in the
 * last user message, plus a Responses-API answer under `/upstream/…` for
 * ChatGPT requests the redirect plugin rewrites (401 for a bearer ending in
 * `.fake-expired`). In-process; records every
 * request so tests can assert what the MODEL saw.
 *
 * Markers (last user text):
 *   [tool]      shell tool call; after the tool result, echo the result
 *   [listmodels] call the direct built-in model catalog
 *   [toolwrite] shell tool call that WRITES `judged.txt` (not read-only: auto mode judges it)
 *   [toolproto] shell tool call of `PROTO_COMMAND` (a segment whose program is `constructor`)
 *   [shellopaque] shell tool call of `OPAQUE_COMMAND` (2.4.0: asks `external_directory` `*`, then `shell` with the full text)
 *   [worktreeremove] `opencode_worktree_remove` call on an absolute path with `force`
 *               (a path that need not exist: ClaudeUI's plugin refuses the call first)
 *   [mcp]       call the first tool named `*_echo`; then echo the result
 *   [dispatch]  call ClaudeUI's hosted `claudeui_dispatch_agent`; then echo the result
 *   [subdispatch] `subagent` tool call whose child prompt is `[dispatch]`
 *   [mockup]    call ClaudeUI's hosted `claudeui_create_mockup`; then echo the result
 *   [handback]  call ClaudeUI's hosted `claudeui_hand_back` (a dispatch target's report); then echo the result
 *   [sessiontool]  call ClaudeUI's hosted `claudeui_session_list`; then echo the result
 *   [subsession]   `subagent` tool call whose child prompt is `[sessiontool]`
 *   [enterwt:<name>]  ClaudeUI's hosted `claudeui_enter_worktree` with `{ name }`; then echo the result
 *   [enterwtpath:<abs>]  the same with `{ path }` (an existing managed worktree; no `]` in the path)
 *   [exitwt]    ClaudeUI's hosted `claudeui_exit_worktree`; then echo the result
 *   [websearch] `websearch` tool call (query `contract query`)
 *   [skill]     `skill` tool call loading `SKILL_ID` (a test creates it under `.opencode/skills/`)
 *   [question]  `question` tool call (one single-choice question)
 *   Subagents (opencode 2.3.0): EVERY `subagent` call runs its child in the background — the
 *   call answers at once (`status: running`), the parent's turn goes on (and usually ends), and
 *   the child reports each idle round to the parent as a synthetic
 *   `<subagent sessionID="…" state="…">` message that wakes it (`EventFeed.waitForReport`).
 *   [sub]       `subagent` tool call
 *   [subread]   `subagent` tool call whose child prompt is `[read]`
 *   [submodel:<provider/id>]  `subagent` call (agent `general`) passing that `model`; prompt `child says hi`
 *   [subresume] `subagent` call RESUMING the last child named in the conversation
 *               (`sessionID="ses_…"` of an earlier report); its prompt is `[read]` too
 *   [subresume:<agent>]  the same, resuming it with `<agent>` (default `general`)
 *   [subbg]     `subagent` call (agent `general`) whose child prompt is `child works [slow]` (a
 *               SLOW child: it streams for SLOW_CHUNKS × `slowChunkMs`, long after the call answered)
 *   [substeer]  `subagent` call STEERING the last child named in the conversation (`sessionID: ses_…`
 *               of a launch result or a report) while it still runs; prompt `steer [read]`
 *   [subnest]   `subagent` call whose child prompt is `[subbg] [afterslow] nested`: that child
 *               launches a slow grandchild, then streams slowly (needs `experimental.subagent_depth` ≥ 2)
 *   [subshellbg] `subagent` call whose child prompt is `[shellbg]`: the child's first round ends
 *               while its background shell runs (its report says `state="running"`), the shell's
 *               end wakes it for a second round (`state="completed"`)
 *   [shellbg]   BACKGROUND `shell` call (`background: true`) of `SHELL_BG_COMMAND`
 *   [shelltimeout] foreground `shell` call of `SHELL_TIMEOUT_COMMAND` with a 1 s timeout: it moves
 *               to the background when the timeout passes
 *   [shellbglong] BACKGROUND `shell` call of `SHELL_BG_LONG_COMMAND` (runs until stopped)
 *   [afterslow] after a tool result, stream slowly instead of answering at once (keeps the turn
 *               running while a background child works)
 *               The same turn flavour answers a woken child (a background grandchild's `state="cancelled"`
 *               completion message) slowly when an earlier prompt of the session carried `[afterslow]`,
 *               so a test can stop it again before it finishes
 *   [reason]    `reasoning_content` deltas, then text
 *   [read]      `read` of `notes.txt`
 *   [readabs:<path>]  `read` of the ABSOLUTE path (no `]` in it) — outside-the-workspace reads
 *   [subexplore:<path>]  `subagent` call to the `explore` agent whose prompt is `[readabs:<path>]`
 *   [subas:<agent>:<kind>]  `subagent` call to `<agent>` whose prompt is `[<kind>]` (may itself be subas);
 *               `[subas:<agent>:readabs=<path>]` makes the child read that absolute path
 *   [edit]      `edit` of `notes.txt` (alpha → beta)
 *   [write]     `write` of `new.txt`
 *   [patch]     `patch` updating `notes.txt` (falls back to text when not offered)
 *   [multi]     ONE response with two calls: `read` of `notes.txt` and `write` of `multi.txt`
 *   [slow]      many text chunks, `slowChunkMs` apart (steer / interrupt window)
 *   [bigctx]    AT THE START of the last user text: the echo reports `BIG_CONTEXT_TOKENS` prompt
 *               tokens, so a rig with a small compaction ceiling nears it after one turn (2.3.2's
 *               background summary). Only a prompt that starts with it: the echo and a compaction
 *               checkpoint quoting it do not
 *   a compaction request ("summarize the conversation") gets a summary that
 *               fills opencode's template (`COMPACTION_SUMMARY`)
 *   otherwise   "echo: <text>"
 * A request without tools (title generation) gets "Fixture title".
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

export interface ChatMessage {
  readonly role: string
  readonly content: unknown
  readonly tool_call_id?: string
}

export interface ChatRequest {
  readonly n: number
  readonly path: string
  /** The Authorization header, or `null`. */
  readonly authorization: string | null
  readonly tools: readonly string[]
  readonly messages: readonly ChatMessage[]
  readonly lastUserText: string
}

export interface UpstreamRequest {
  readonly n: number
  readonly path: string
  readonly authorization: string | null
  readonly account: string | null
}

export interface FixtureProvider {
  readonly port: number
  readonly baseURL: string
  readonly origin: string
  readonly requests: ChatRequest[]
  readonly upstream: UpstreamRequest[]
  /**
   * Agent-loop requests (tools offered) whose messages mention `needle`;
   * prompts carry a nonce. Title-generation side requests are excluded.
   */
  mentioning(needle: string): ChatRequest[]
  close(): Promise<void>
}

export const SLOW_CHUNKS = 30
/** What a `[handback]` prompt reports. */
export const HAND_BACK_REPORT = 'contract report from the target'
export const SHELL_COMMAND = 'echo contract-tool-ran'
export const STDIN_RECEIVER = 'uv run --no-project python -'
export const STDIN_LITERAL = "@'\nprint('fixture')\n'@"
export const UV_PRODUCER = 'uv run --no-project python fixture.py'
export const UV_FILTER = 'Select-Object -Last 5'
export const UV_ENV = "$env:PYTHONDONTWRITEBYTECODE='1'"
export const UV_SAMPLES = {
  '[shellenv]': `${UV_ENV}; ${UV_PRODUCER}`,
  '[shellfilter]': `${UV_PRODUCER} | ${UV_FILTER}`,
  '[shellboth]': `${UV_ENV}\n${UV_PRODUCER} | ${UV_FILTER}`
}
/** `[shellbg]`'s command: long enough that the child's round ends before it. */
export const SHELL_BG_COMMAND = 'sleep 3; echo contract-bg-done'
/** `[shelltimeout]`'s command: outlives its 1 s timeout, so it moves to the background. */
export const SHELL_TIMEOUT_COMMAND = 'sleep 3; echo contract-timeout-done'
/** `[shellbglong]`'s command: runs until a test stops it. */
export const SHELL_BG_LONG_COMMAND = 'sleep 120; echo contract-bg-long-done'
/** `[shellopaque]`'s command: an unterminated quote is opaque to both the bash and the PowerShell scanner (`shell/scan.ts`; 2.3.x failed it before any ask). */
export const OPAQUE_COMMAND = 'echo "contract-opaque'
/** `[toolwrite]`'s command: a redirect into the workspace, which the read-only gate never vouches for. */
export const WRITE_COMMAND = 'echo judged > judged.txt'
/** `[toolproto]`'s command: a segment whose program is an Object.prototype key, which once made the
 *  host's shell analyser throw and forced the ask to a human. It need not succeed when it runs. */
export const PROTO_COMMAND = 'echo proto-ok; constructor a'
export const REASONING_TEXT = 'thinking it over'
/** What a `[websearch]` prompt searches for. */
export const WEBSEARCH_QUERY = 'contract query'
/** The skill a `[skill]` prompt loads. */
export const SKILL_ID = 'contract-demo'
/** opencode accepts a summary carrying one of its template headings (core/src/session/compaction.ts). */
export const COMPACTION_SUMMARY = '## Objective\nContract compaction summary.'
/** The file the file-tool markers work on (a test creates it with `alpha`). */
export const NOTES_FILE = 'notes.txt'
/** `[worktreeremove]`'s target: never a real worktree — the call is refused before it resolves. */
export const WORKTREE_REMOVE_DIR = '/claudeui-contract/no-such-worktree'

const USAGE = { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 }
/** The prompt size a `[bigctx]` answer reports. */
export const BIG_CONTEXT_TOKENS = 50_000
const BIG_USAGE = {
  prompt_tokens: BIG_CONTEXT_TOKENS,
  completion_tokens: 30,
  total_tokens: BIG_CONTEXT_TOKENS + 30
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

export function messageText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content))
    return content
      .map((part: { type?: string; text?: string }) => (part?.type === 'text' ? part.text : ''))
      .join('\n')
  return content === undefined || content === null ? '' : JSON.stringify(content)
}

function lastUserText(messages: readonly ChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--)
    if (messages[i].role === 'user') return messageText(messages[i].content)
  return ''
}

async function readBody(req: IncomingMessage): Promise<string> {
  let raw = ''
  for await (const chunk of req) raw += chunk
  return raw
}

export async function startFixtureProvider(
  options: { slowChunkMs?: number } = {}
): Promise<FixtureProvider> {
  const slowChunkMs = options.slowChunkMs ?? 100
  const requests: ChatRequest[] = []
  const upstream: UpstreamRequest[] = []
  let n = 0

  const chunk = (
    res: ServerResponse,
    delta: object,
    finish: string | null = null,
    usage?: object
  ) =>
    res.write(
      `data: ${JSON.stringify({
        id: 'chatcmpl-fx',
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: 'fixture-model',
        choices: [{ index: 0, delta, finish_reason: finish }],
        ...(usage ? { usage } : {})
      })}\n\n`
    )
  const finishStream = (res: ServerResponse, reason: string, usage: object = USAGE) => {
    chunk(res, {}, reason)
    chunk(res, {}, null, usage)
    res.end('data: [DONE]\n\n')
  }
  const streamText = async (
    res: ServerResponse,
    text: string,
    pieces = 1,
    usage: object = USAGE
  ) => {
    chunk(res, { role: 'assistant', content: '' })
    if (pieces === 1) chunk(res, { content: text })
    else
      for (let i = 0; i < pieces; i++) {
        // An interrupt closes the connection: stop writing into it.
        if (res.destroyed || res.writableEnded) return
        chunk(res, { content: `${text}#${i} ` })
        await sleep(slowChunkMs)
      }
    if (!res.destroyed) finishStream(res, 'stop', usage)
  }
  const streamToolCall = async (res: ServerResponse, name: string | undefined, args: object) =>
    streamToolCalls(res, [{ name, args }])
  const streamToolCalls = async (
    res: ServerResponse,
    calls: readonly { name: string | undefined; args: object }[]
  ) => {
    // Answer in text rather than failing: a 5xx would make opencode retry and blur the trace.
    const missing = calls.find((call) => !call.name)
    if (missing) return streamText(res, `FIXTURE_NO_TOOL for ${JSON.stringify(missing.args)}`)
    chunk(res, { role: 'assistant', content: null })
    calls.forEach(({ name, args }, index) => {
      chunk(res, {
        tool_calls: [
          {
            index,
            id: `call_fx_${n}_${index}`,
            type: 'function',
            function: { name, arguments: '' }
          }
        ]
      })
      chunk(res, { tool_calls: [{ index, function: { arguments: JSON.stringify(args) } }] })
    })
    finishStream(res, 'tool_calls')
  }
  const streamReasoning = async (res: ServerResponse, reasoning: string, text: string) => {
    chunk(res, { role: 'assistant', content: '' })
    for (const piece of reasoning.split(' ')) chunk(res, { reasoning_content: `${piece} ` })
    chunk(res, { content: text })
    finishStream(res, 'stop')
  }

  const server: Server = createServer((req, res) => {
    void (async () => {
      const raw = await readBody(req)
      const path = req.url ?? '/'
      const authorization = req.headers.authorization ?? null
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: [{ id: 'fixture-model', object: 'model' }] }))
        return
      }
      n++
      if (path.startsWith('/upstream/')) {
        const account = req.headers['chatgpt-account-id']
        upstream.push({
          n,
          path,
          authorization,
          account: typeof account === 'string' ? account : null
        })
        // A bearer tagged `.fake-expired` is what chatgpt.com answers a really
        // expired token with (S7: the padded row never refreshes, so the
        // rejection is the signal).
        if (authorization?.endsWith('.fake-expired')) {
          res.writeHead(401, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: { message: 'token expired', code: 'token_expired' } }))
          return
        }
        respondResponsesApi(res)
        return
      }
      let body: { messages?: ChatMessage[]; tools?: { function?: { name?: string } }[] } = {}
      try {
        body = JSON.parse(raw)
      } catch {
        // recorded with no messages
      }
      const messages = body.messages ?? []
      const tools = (body.tools ?? []).map((tool) => tool.function?.name ?? '')
      const text = lastUserText(messages)
      requests.push({ n, path, authorization, tools, messages, lastUserText: text })
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      const last = messages.at(-1)
      if (tools.length === 0) return streamText(res, 'Fixture title')
      if (text.includes('summarize the conversation')) return streamText(res, COMPACTION_SUMMARY)
      if (text.startsWith('[bigctx]'))
        return streamText(res, `echo: ${text.slice(0, 200)}`, 1, BIG_USAGE)
      if (last?.role === 'tool' && text.includes('[afterslow]'))
        return streamText(res, 'after', SLOW_CHUNKS)
      if (
        text.includes('state="cancelled"') &&
        messages.some(
          (message) =>
            message.role === 'user' && messageText(message.content).includes('[afterslow]')
        )
      )
        return streamText(res, 'woken', SLOW_CHUNKS)
      if (last?.role === 'tool')
        return streamText(res, `TOOL_RESULT_SEEN: ${messageText(last.content).slice(0, 600)}`)
      if (text.includes('[listmodels]'))
        return streamToolCall(
          res,
          tools.find((tool) => tool === 'opencode_models'),
          {}
        )
      if (text.includes('[tool]'))
        return streamToolCall(
          res,
          tools.find((tool) => tool === 'shell'),
          {
            command: SHELL_COMMAND,
            description: 'contract echo'
          }
        )
      if (text.includes('[toolwrite]'))
        return streamToolCall(
          res,
          tools.find((tool) => tool === 'shell'),
          { command: WRITE_COMMAND, description: 'contract write' }
        )
      if (text.includes('[toolproto]'))
        return streamToolCall(
          res,
          tools.find((tool) => tool === 'shell'),
          { command: PROTO_COMMAND, description: 'contract proto' }
        )
      for (const [marker, command] of Object.entries(UV_SAMPLES))
        if (text.includes(marker))
          return streamToolCall(
            res,
            tools.find((tool) => tool === 'shell'),
            { command, description: 'contract runner' }
          )
      if (text.includes('[shellstdin]'))
        return streamToolCall(
          res,
          tools.find((tool) => tool === 'shell'),
          { command: `${STDIN_LITERAL} | ${STDIN_RECEIVER}`, description: 'contract literal stdin' }
        )
      if (text.includes('[shellopaque]'))
        return streamToolCall(
          res,
          tools.find((tool) => tool === 'shell'),
          { command: OPAQUE_COMMAND, description: 'contract opaque' }
        )
      if (text.includes('[worktreeremove]'))
        return streamToolCall(
          res,
          tools.find((tool) => tool === 'opencode_worktree_remove'),
          { directory: WORKTREE_REMOVE_DIR, force: true }
        )
      if (text.includes('[subdispatch]'))
        return streamToolCall(
          res,
          tools.find((tool) => tool === 'subagent'),
          {
            description: 'contract dispatcher',
            prompt: 'child dispatches [dispatch]',
            agent: 'general'
          }
        )
      if (text.includes('[subsession]'))
        return streamToolCall(
          res,
          tools.find((tool) => tool === 'subagent'),
          {
            description: 'contract session reader',
            prompt: 'child lists sessions [sessiontool]',
            agent: 'general'
          }
        )
      if (text.includes('[sessiontool]'))
        return streamToolCall(
          res,
          tools.find((tool) => tool === 'claudeui_session_list'),
          { scope: 'linked' }
        )
      const enterWt = /\[enterwt:([A-Za-z0-9_-]+)\]/.exec(text)
      if (enterWt)
        return streamToolCall(
          res,
          tools.find((tool) => tool === 'claudeui_enter_worktree'),
          { name: enterWt[1] }
        )
      const enterWtPath = /\[enterwtpath:([^\]]+)\]/.exec(text)
      if (enterWtPath)
        return streamToolCall(
          res,
          tools.find((tool) => tool === 'claudeui_enter_worktree'),
          { path: enterWtPath[1] }
        )
      if (text.includes('[exitwt]'))
        return streamToolCall(
          res,
          tools.find((tool) => tool === 'claudeui_exit_worktree'),
          {}
        )
      if (text.includes('[mcp]'))
        return streamToolCall(
          res,
          tools.find((tool) => tool.endsWith('_echo')),
          {
            text: 'hello-from-model'
          }
        )
      if (text.includes('[dispatch]'))
        return streamToolCall(
          res,
          tools.find((tool) => tool === 'claudeui_dispatch_agent'),
          { engine: 'claude', prompt: 'contract dispatch', description: 'Contract dispatch' }
        )
      if (text.includes('[handback]'))
        return streamToolCall(
          res,
          tools.find((tool) => tool === 'claudeui_hand_back'),
          { report: HAND_BACK_REPORT }
        )
      if (text.includes('[mockup]'))
        return streamToolCall(
          res,
          tools.find((tool) => tool === 'claudeui_create_mockup'),
          { html: '<p>contract mockup</p>', title: 'Contract' }
        )
      if (text.includes('[websearch]'))
        return streamToolCall(
          res,
          tools.find((tool) => tool === 'websearch'),
          { query: WEBSEARCH_QUERY }
        )
      if (text.includes('[skill]'))
        return streamToolCall(
          res,
          tools.find((tool) => tool === 'skill'),
          { id: SKILL_ID }
        )
      if (text.includes('[question]'))
        return streamToolCall(
          res,
          tools.find((tool) => tool === 'question'),
          {
            questions: [
              {
                question: 'Pick a fruit?',
                header: 'Fruit',
                options: [
                  { label: 'Apple', description: 'red' },
                  { label: 'Banana', description: 'yellow' }
                ]
              }
            ]
          }
        )
      if (text.includes('[subbg]'))
        return streamToolCall(
          res,
          tools.find((tool) => tool === 'subagent'),
          {
            description: 'contract background',
            prompt: 'child works [slow]',
            agent: 'general'
          }
        )
      if (text.includes('[subshellbg]'))
        return streamToolCall(
          res,
          tools.find((tool) => tool === 'subagent'),
          {
            description: 'contract shell rounds',
            prompt: 'child waits on [shellbg]',
            agent: 'general'
          }
        )
      if (text.includes('[shelltimeout]'))
        return streamToolCall(
          res,
          tools.find((tool) => tool === 'shell'),
          {
            command: SHELL_TIMEOUT_COMMAND,
            description: 'contract shell past its timeout',
            timeout: 1000
          }
        )
      if (text.includes('[shellbglong]'))
        return streamToolCall(
          res,
          tools.find((tool) => tool === 'shell'),
          {
            command: SHELL_BG_LONG_COMMAND,
            description: 'contract long background shell',
            background: true
          }
        )
      if (text.includes('[shellbg]'))
        return streamToolCall(
          res,
          tools.find((tool) => tool === 'shell'),
          {
            command: SHELL_BG_COMMAND,
            description: 'contract background shell',
            background: true
          }
        )
      if (text.includes('[subnest]'))
        return streamToolCall(
          res,
          tools.find((tool) => tool === 'subagent'),
          {
            description: 'contract nest',
            prompt: '[subbg] [afterslow] nested',
            agent: 'general'
          }
        )
      if (text.includes('[substeer]')) {
        const named = messages
          .map((message) => messageText(message.content))
          .join('\n')
          .match(/sessionID[=:] ?"?(ses_[A-Za-z0-9]+)/g)
        const sessionID = named?.at(-1)?.match(/ses_[A-Za-z0-9]+/)?.[0]
        return streamToolCall(
          res,
          sessionID ? tools.find((tool) => tool === 'subagent') : undefined,
          {
            description: 'contract steer',
            prompt: 'steer [read]',
            agent: 'general',
            ...(sessionID ? { sessionID } : {})
          }
        )
      }
      const subResume = /\[subresume(?::([A-Za-z0-9_-]+))?\]/.exec(text)
      if (subResume) {
        const named = messages
          .map((message) => messageText(message.content))
          .join('\n')
          .match(/sessionID="(ses_[A-Za-z0-9]+)"/g)
        const sessionID = named?.at(-1)?.slice('sessionID="'.length, -1)
        return streamToolCall(
          res,
          sessionID ? tools.find((tool) => tool === 'subagent') : undefined,
          {
            description: 'contract reader again',
            prompt: 'child reads again [read]',
            agent: subResume[1] ?? 'general',
            ...(sessionID ? { sessionID } : {})
          }
        )
      }
      const subAs = /\[subas:([^:\]]+):([^\]]+)\]/.exec(text)
      if (subAs) {
        const kind = subAs[2].startsWith('readabs=') ? `readabs:${subAs[2].slice(8)}` : subAs[2]
        return streamToolCall(
          res,
          tools.find((tool) => tool === 'subagent'),
          { description: `contract ${subAs[1]}`, prompt: `child does [${kind}]`, agent: subAs[1] }
        )
      }
      if (text.includes('[subread]'))
        return streamToolCall(
          res,
          tools.find((tool) => tool === 'subagent'),
          {
            description: 'contract reader',
            prompt: 'child reads [read]',
            agent: 'general'
          }
        )
      if (text.includes('[reason]'))
        return streamReasoning(res, REASONING_TEXT, `reasoned: ${text.slice(0, 80)}`)
      const readAbs = /\[readabs:([^\]]+)\]/.exec(text)
      if (readAbs)
        return streamToolCall(
          res,
          tools.find((tool) => tool === 'read'),
          { path: readAbs[1] }
        )
      const subExplore = /\[subexplore:([^\]]+)\]/.exec(text)
      if (subExplore)
        return streamToolCall(
          res,
          tools.find((tool) => tool === 'subagent'),
          {
            description: 'contract explorer',
            prompt: `child reads [readabs:${subExplore[1]}]`,
            agent: 'explore'
          }
        )
      if (text.includes('[read]'))
        return streamToolCall(
          res,
          tools.find((tool) => tool === 'read'),
          { path: NOTES_FILE }
        )
      if (text.includes('[edit]'))
        return streamToolCall(
          res,
          tools.find((tool) => tool === 'edit'),
          { path: NOTES_FILE, oldString: 'alpha', newString: 'beta' }
        )
      if (text.includes('[write]'))
        return streamToolCall(
          res,
          tools.find((tool) => tool === 'write'),
          { path: 'new.txt', content: 'hello from write\n' }
        )
      if (text.includes('[patch]'))
        return streamToolCall(
          res,
          tools.find((tool) => tool === 'patch'),
          {
            patchText: `*** Begin Patch\n*** Update File: ${NOTES_FILE}\n@@\n-beta\n+gamma\n*** End Patch`
          }
        )
      if (text.includes('[multi]'))
        return streamToolCalls(res, [
          { name: tools.find((tool) => tool === 'read'), args: { path: NOTES_FILE } },
          {
            name: tools.find((tool) => tool === 'write'),
            args: { path: 'multi.txt', content: 'two calls\n' }
          }
        ])
      const subModel = /\[submodel:([^\]]+)\]/.exec(text)
      if (subModel)
        return streamToolCall(
          res,
          tools.find((tool) => tool === 'subagent'),
          {
            description: 'contract model',
            prompt: 'child says hi',
            agent: 'general',
            model: subModel[1]
          }
        )
      if (text.includes('[sub]'))
        return streamToolCall(
          res,
          tools.find((tool) => tool === 'subagent'),
          {
            description: 'contract child',
            prompt: 'child says hi',
            agent: 'general'
          }
        )
      if (text.includes('[slow]')) return streamText(res, 'slow', SLOW_CHUNKS)
      return streamText(res, `echo: ${text.slice(0, 200)}`)
    })().catch((error: unknown) => {
      if (!res.headersSent) res.writeHead(500)
      res.end(String(error))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return {
    port,
    origin: `http://127.0.0.1:${port}`,
    baseURL: `http://127.0.0.1:${port}/v1`,
    requests,
    upstream,
    mentioning: (needle) =>
      requests.filter(
        (request) =>
          request.tools.length > 0 &&
          request.messages.some((message) => messageText(message.content).includes(needle))
      ),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      })
  }
}

/** A minimal Responses-API SSE answer (what chatgpt.com/backend-api/codex/responses speaks). */
function respondResponsesApi(res: ServerResponse) {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const text = 'chatgpt fixture says hi'
  const item = {
    type: 'message',
    id: 'msg-fx',
    role: 'assistant',
    content: [{ type: 'output_text', text }]
  }
  const events = [
    { type: 'response.created', response: { id: 'resp-fx' } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } },
    {
      type: 'response.content_part.added',
      item_id: 'msg-fx',
      output_index: 0,
      content_index: 0,
      part: { type: 'output_text', text: '', annotations: [] }
    },
    {
      type: 'response.output_text.delta',
      item_id: 'msg-fx',
      output_index: 0,
      content_index: 0,
      delta: text
    },
    { type: 'response.output_item.done', output_index: 0, item },
    {
      type: 'response.completed',
      response: { id: 'resp-fx', usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } }
    }
  ]
  res.end(
    events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
  )
}
