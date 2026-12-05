// Paid, opt-in turns only. ClaudeUI's SQLite DB, settings and shim stay in Vitest's private HOME;
// only agy needs the keyring HOME. Every ACP process receives an explicit temporary --gemini-dir.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
  appendFileSync
} from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { vi } from 'vitest'
import {
  AntigravitySession,
  type AntigravitySessionDeps
} from '../../core/antigravity/AntigravitySession'
import { agyHolders } from '../../core/antigravity/agy-activity'
import { AcpClient } from '../../core/acp/AcpClient'
import { AcpConnection } from '../../core/acp/AcpConnection'
import { AgyGate } from '../../core/antigravity/agy-gate'
import type {
  AcpRequestPermissionRequest,
  AcpRequestPermissionResponse
} from '../../core/acp/acp-protocol'
import { addHostObserver } from '../../core/services/sync-host'
import type { SessionEventChannel, SessionEventData } from '../../core/shared/sync/events'
import type { ApprovalDecision, PendingApproval, PermissionMode } from '../../shared/types'

const home = userInfo().homedir
const binary = process.env.CLAUDEUI_ANTIGRAVITY_CLI || join(home, '.local', 'bin', 'agy')
export const skipAgy = process.env.AGY_INTEGRATION_TESTS !== '1' || !existsSync(binary)
export const model = 'google/gemini-4-hydrogen'
export const turnMs = 180_000
export const launch = () => ({
  launch: { command: binary, args: [], env: { HOME: home, AGY_CLI_DISABLE_AUTO_UPDATE: '1' } },
  version: null
})

export class LiveCase {
  readonly base: string
  readonly cwd: string
  readonly geminiDir: string
  private sessions: AntigravitySession[] = []
  private frames: Array<{ channel: string; data: unknown }> = []
  private readonly unsubscribe: () => void
  private ids = new Set<string>()
  constructor(private readonly name: string) {
    this.base = realpathSync.native(mkdtempSync(join(tmpdir(), `agy-${name}-`)))
    this.cwd = join(this.base, 'ws')
    this.geminiDir = join(this.base, 'gemini')
    mkdirSync(join(this.cwd, '.claude'), { recursive: true })
    mkdirSync(this.geminiDir)
    this.unsubscribe = addHostObserver((channel, [id, data]) => {
      if (typeof id !== 'string' || !this.ids.has(id)) return
      this.frames.push({ channel, data })
      // Optional, value-free structural evidence. Never dump raw messages, inputs, results or env.
      const dir = process.env.AGY_INTEGRATION_TRACE_DIR
      if (
        dir &&
        /error|warning|result|approval-request|task-started|task-notification|auth-required/.test(
          channel
        )
      ) {
        const { toolName, toolUseId, taskId, status, isError, ours } =
          typeof data === 'object' && data ? (data as Record<string, unknown>) : {}
        appendFileSync(
          join(dir, `s8i-${name}.jsonl`),
          JSON.stringify({ channel, toolName, toolUseId, taskId, status, isError, ours }) + '\n'
        )
      }
    })
  }
  open(
    mode: PermissionMode = 'default',
    deps: Pick<AntigravitySessionDeps, 'startHosted' | 'createGate'> = {},
    resumeSessionId?: string
  ) {
    const id = `agy-${this.name}-${this.sessions.length}`
    this.ids.add(id)
    const s = new AntigravitySession(
      id,
      null,
      this.cwd,
      { model, effort: 'low', permissionMode: mode, resumeSessionId },
      {
        ...(this.name === 'mcp' ? echoTrace() : {}),
        ...deps,
        geminiDir: this.geminiDir,
        locate: launch
      }
    )
    this.sessions.push(s)
    return s
  }
  rules(permissions: { allow?: string[]; deny?: string[]; ask?: string[] }) {
    writeFileSync(join(this.cwd, '.claude', 'settings.local.json'), JSON.stringify({ permissions }))
  }
  at() {
    return this.frames.length
  }
  data<C extends SessionEventChannel>(channel: C, start = 0): SessionEventData<C>[] {
    return this.frames
      .slice(start)
      .filter((f) => f.channel === channel)
      .map((f) => f.data as SessionEventData<C>)
  }
  async turn(
    s: AntigravitySession,
    prompt: string,
    answer?: (card: PendingApproval) => ApprovalDecision
  ) {
    const start = this.at()
    const answered = new Set<string>()
    const deadline = Date.now() + turnMs
    await s.run(prompt)
    while (true) {
      if (
        this.data('session:error', start).length ||
        this.data('session:auth-required', start).length
      )
        throw new Error('Session failed; no successful turn')
      for (const c of this.data('session:approval-request', start))
        if (!answered.has(c.requestId)) {
          answered.add(c.requestId)
          s.resolveApproval(c.requestId, answer?.(c) ?? 'deny')
        }
      if (this.data('session:result', start).length) return start
      if (Date.now() > deadline) throw new Error('Timed out waiting for prompt result')
      await sleep(50)
    }
  }
  async closeSession(s: AntigravitySession) {
    const id = s.getSessionId()
    s.dispose()
    if (id)
      await vi.waitFor(
        () => {
          if (agyHolders(id, ['live']).length) throw new Error('agy still running')
        },
        { timeout: 15_000, interval: 100 }
      )
  }
  async close() {
    this.unsubscribe()
    await Promise.all(this.sessions.map((s) => this.closeSession(s)))
    rmSync(this.base, { recursive: true, force: true })
  }
}

// Optional timing evidence for an ordinary echo turn. Observe the real decision/answer;
// do not substitute either, dump an ACP entry (which carries a bearer), or log tool input/output.
function echoTrace(): Pick<AntigravitySessionDeps, 'connect' | 'createGate'> {
  const dir = process.env.AGY_INTEGRATION_TRACE_DIR
  if (!dir) return {}
  const trace = (frame: string, fields: Record<string, unknown>) =>
    appendFileSync(
      join(dir, 's8i-mcp-single.jsonl'),
      JSON.stringify({ time: new Date().toISOString(), frame, ...fields }) + '\n'
    )
  return {
    connect: async (bin, opts) => {
      const conn = await AcpConnection.spawn(bin, opts)
      new AcpClient(conn).onSessionUpdate((conversationId, u) => {
        if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
          const { toolCallId, name, status } = u
          trace(u.sessionUpdate, { conversationId, toolCallId, name, status })
        }
      })
      const set = conn.setRequestHandler.bind(conn)
      vi.spyOn(conn, 'setRequestHandler').mockImplementation((method, h) =>
        method !== 'session/request_permission'
          ? set(method, h)
          : set(method, async (p, ctx) => {
              const { toolCall, sessionId } = p as AcpRequestPermissionRequest
              const fields = {
                conversationId: sessionId,
                toolCallId: toolCall.toolCallId,
                name: toolCall.name
              }
              trace(method, fields)
              const res = (await h(p, ctx)) as AcpRequestPermissionResponse
              trace('permission_answer', { ...fields, outcome: res.outcome })
              return res
            })
      )
      return conn
    },
    createGate: (opts) => {
      const gate = new AgyGate({
        ...opts,
        onRecord: (event, p) => {
          const tc = p.toolCall as { id?: string; name?: string } | undefined
          trace('/record', {
            event,
            conversationId: p.conversationId,
            toolCallId: tc?.id,
            name: tc?.name
          })
          opts.onRecord?.(event, p)
        },
        onTrip: (reason) => {
          trace('trip', {
            toolCallId: reason.match(/call_\d+/)?.[0],
            unseen: reason.includes('never saw it')
          })
          opts.onTrip(reason)
        }
      })
      const decide = gate.decide.bind(gate)
      vi.spyOn(gate, 'decide').mockImplementation((p) => {
        const a = decide(p)
        const v = p as { conversationId?: string; toolCall?: { id?: string; name?: string } }
        trace('/pre-tool', {
          conversationId: v?.conversationId,
          toolCallId: v?.toolCall?.id,
          name: v?.toolCall?.name,
          decision: a.decision
        })
        return a
      })
      return gate
    }
  }
}

// A deliberately stateless, harmless stdio MCP fixture. The witness is written only by tools/call,
// not on list, discovery or startup. No request body or environment is logged.
export function installEcho(c: LiveCase, names: string[], skipped?: string) {
  const script = join(c.cwd, 'echo.cjs')
  writeFileSync(
    script,
    `const fs=require('node:fs'), rl=require('node:readline').createInterface({input:process.stdin});
rl.on('line', line=>{const {method,id,params}=JSON.parse(line); if(id==null)return;
let result,error; if(method==='initialize') result={protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'echo',version:'1'}};
else if(method==='tools/list') result={tools:[{name:'echo',description:'Echo OK',inputSchema:{type:'object',properties:{}}}]};
else if(method==='tools/call' && params.name==='echo'){fs.appendFileSync(${JSON.stringify(join(c.base, 'calls'))}, process.argv[2]+'\\n'); result={content:[{type:'text',text:'echo-ok'}]};}
else error={code:-32601,message:'Unsupported'};
process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,result,error})+'\\n');});`
  )
  writeFileSync(
    join(c.cwd, '.mcp.json'),
    JSON.stringify({
      mcpServers: Object.fromEntries(
        names.map((name) => [
          name,
          {
            command: process.execPath,
            args: [script, name],
            ...(name === skipped ? { env: { DUMMY: 'synthetic-skip-marker' } } : {})
          }
        ])
      )
    })
  )
}
