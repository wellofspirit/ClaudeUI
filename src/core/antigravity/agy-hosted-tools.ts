/** One agy process, one root caller. The MCP bearer and _meta are NOT caller authority.
 * All tool handlers (including a target's hand_back) are registered through `register`.
 * Never wait for a person here: approval happened before tools/call. Media and dispatch
 * return launch acknowledgements; agy kills an MCP call after three minutes. If the shim's
 * shorter deadline expires, it does not undo host-side work; a retry needs a fresh approval. */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import {
  AGY_HOSTED_TOOL_PREFIX,
  SESSION_TOOL_NAMES,
  sessionToolDescriptions,
  sessionToolsGuidance
} from '../../shared/session-tools-description'
import { MEDIA_KINDS, MEDIA_TOOL_NAMES } from '../../shared/media-generation'
import { MEDIA_TOOL_DESCRIPTIONS } from '../../shared/media-tools-description'
import {
  DISPATCH_DESCRIPTION_PARAM,
  DISPATCH_NAME_PARAM,
  DISPATCH_EFFORT_PARAM,
  DISPATCH_WORKDIR_PARAM,
  dispatchAgentDescription,
  dispatchEffortArg,
  dispatchWorkdirArg,
  HAND_BACK_TOOL,
  HAND_BACK_DESCRIPTION,
  HAND_BACK_REPORT_PARAM,
  HAND_BACK_ENDED_TEXT
} from '../../shared/dispatch-agent-description'
import {
  X_AGENT_MESSAGE_TOOL,
  X_AGENT_SESSION_MESSAGE_DESCRIPTION
} from '../../shared/x-agent-message'
import { notApprovedHostedTool } from '../pi/hosted-grants'
import { DISPATCH_TARGETS } from '../services/dispatch-targets'
import type {
  DispatchRequest,
  DispatchResult,
  DispatchContext
} from '../services/dispatch-target-types'
import {
  runMediaTool,
  mediaZodShape,
  MEDIA_PLAN_MODE_REFUSAL,
  type MediaStartFn
} from '../services/media-tool-handler'
import { createMermaidServer } from '../services/mermaid-tool'
import { createMockupServer } from '../services/mockup-tool'
import { SESSION_TOOL_SHAPES, X_AGENT_SESSION_MESSAGE_SHAPE } from '../services/session-tool-specs'
import type { runSessionTool, SessionToolResult } from '../services/session-tools'
import { AGY_HOSTED_SERVER, AGY_HOSTED_TOOL_NAMES } from './agy-hosted-names'
import { argsHash, type AgyAcpCallView, type AgyHostedRecords } from './agy-hosted-records'

export interface AgyHostedSecurity {
  rootConversationId(): string | null
  records: AgyHostedRecords
  acp: AgyAcpCallView
}

export type AgyHostedDeps =
  | {
      profile: 'session'
      /** A host-owned binding; the session's routing id may rekey after session/new. */
      context(): Omit<DispatchContext, 'fromEngine' | 'toolUseId'>
      cwd: string
      /** Absent when the session cannot dispatch. */
      dispatch?(req: DispatchRequest, ctx: DispatchContext): Promise<DispatchResult>
      media: MediaStartFn
      /** Absent when disabled: no registration and no system prompt guidance. */
      sessionTools?: typeof runSessionTool
    }
  | {
      profile: 'target'
      /** Read at call time; hand_back is never accepted for an ended run. */
      active(): boolean
      handBack(report: string, toolUseId: string): SessionToolResult
      /** Bound by the dispatcher to this target's xAgent caller. Absent unless canMessage. */
      message?(args: Record<string, unknown>, toolUseId: string): Promise<SessionToolResult>
    }

/** Only the session/new systemPrompt.append carrier (never MCP instructions or a resume). */
export function agySessionToolsGuidance(deps: AgyHostedDeps): string {
  return deps.profile === 'session' && deps.sessionTools
    ? sessionToolsGuidance({ toolPrefix: AGY_HOSTED_TOOL_PREFIX })
    : ''
}

function reply({ text, isError }: SessionToolResult): CallToolResult {
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) }
}

async function approvedCall(
  security: AgyHostedSecurity,
  bare: string,
  args: Record<string, unknown>,
  meta?: Record<string, unknown>
): Promise<string | null> {
  const root = security.rootConversationId()
  if (
    !root ||
    meta?.['antigravity.google/conversation_id'] !== root ||
    typeof meta.progressToken !== 'string'
  )
    return null
  const suffix = /^.+:(0|[1-9]\d*)$/u.exec(meta.progressToken)
  const stepIdx = suffix ? Number(suffix[1]) : NaN
  if (!Number.isSafeInteger(stepIdx)) return null
  const grant = await security.records.consume(
    { conversationId: root, stepIdx, bare, argsHash: argsHash(args) },
    security.acp
  )
  return security.rootConversationId() === root ? (grant?.toolCallId ?? null) : null
}

export function createAgyHostedToolsServer(
  deps: AgyHostedDeps,
  security: AgyHostedSecurity
): McpServer {
  const server = new McpServer(
    { name: AGY_HOSTED_SERVER, version: '1.0.0' },
    { capabilities: { tools: {} } }
  )
  const register = (
    name: string,
    description: string,
    shape: Record<string, z.ZodType>,
    execute: (args: Record<string, unknown>, id: string) => Promise<CallToolResult> | CallToolResult
  ): void => {
    if (!AGY_HOSTED_TOOL_NAMES[deps.profile].includes(name))
      throw new Error('Tool not in Antigravity hosted profile: ' + name)
    // A stripping object could make distinct wire arguments hash alike. Strict schemas,
    // no coercion/defaults/transforms: only the exact approved arguments can run.
    server.registerTool(
      name,
      { description, inputSchema: z.strictObject(shape) },
      async (args, extra) => {
        const id = await approvedCall(security, name, args, extra._meta)
        if (!id || extra.signal.aborted) return notApprovedHostedTool()
        return execute(args, id)
      }
    )
  }
  if (deps.profile === 'target') {
    register(
      HAND_BACK_TOOL,
      HAND_BACK_DESCRIPTION,
      { report: z.string().describe(HAND_BACK_REPORT_PARAM) },
      (args, id) =>
        reply(
          deps.active()
            ? deps.handBack(String(args.report), id)
            : { text: HAND_BACK_ENDED_TEXT, isError: true }
        )
    )
    const message = deps.message
    if (message)
      register(
        X_AGENT_MESSAGE_TOOL,
        X_AGENT_SESSION_MESSAGE_DESCRIPTION,
        X_AGENT_SESSION_MESSAGE_SHAPE,
        async (args, id) =>
          reply(
            deps.active() ? await message(args, id) : { text: 'This run has ended.', isError: true }
          )
      )
    return server
  }
  for (const t of [...createMermaidServer().tools, ...createMockupServer(deps.cwd).tools]) {
    register(t.name, t.description, t.inputSchema as Record<string, z.ZodType>, async (args) => {
      // These canonical handlers only produce MCP text results.
      const r = await t.handler(args)
      return {
        content: r.content.map((c) => {
          if (c.type !== 'text' || typeof c.text !== 'string')
            throw new Error('Expected hosted text result')
          return { type: 'text', text: c.text }
        }),
        isError: r.isError
      }
    })
  }
  for (const kind of MEDIA_KINDS) {
    register(
      MEDIA_TOOL_NAMES[kind],
      MEDIA_TOOL_DESCRIPTIONS[kind],
      mediaZodShape(kind),
      async (input, toolUseId) => {
        const ctx = deps.context()
        if (ctx.getAutonomyMode() === 'plan')
          return reply({ text: MEDIA_PLAN_MODE_REFUSAL, isError: true })
        return reply(
          await runMediaTool(deps.media, {
            routingId: ctx.fromRoutingId,
            cwd: ctx.cwd,
            engineId: 'antigravity',
            toolUseId,
            kind,
            foreground: false,
            input
          })
        )
      }
    )
  }
  const run = deps.sessionTools
  if (run) {
    const descriptions = sessionToolDescriptions({ ownMessageTool: 'send_message' })
    for (const name of SESSION_TOOL_NAMES)
      register(name, descriptions[name], SESSION_TOOL_SHAPES[name], async (args, toolUseId) => {
        const ctx = deps.context()
        return reply(
          await run(
            {
              routingId: ctx.fromRoutingId,
              engine: 'antigravity',
              cwd: ctx.cwd,
              permissionMode: ctx.getAutonomyMode(),
              callOwner: async () => 'root',
              toolUseId
            },
            name,
            args
          )
        )
      })
  }
  const targets = DISPATCH_TARGETS.antigravity.filter((e) => e !== 'antigravity')
  const dispatch = deps.dispatch
  if (!dispatch || !targets.length) return server
  register(
    'dispatch_agent',
    dispatchAgentDescription({ targets, ownSubagentTool: 'invoke_subagent', hints: '' }) +
      ' Antigravity always launches in the background, even if run_in_background is false.',
    {
      engine: z.enum(targets),
      prompt: z.string(),
      model: z.string().optional(),
      name: z.string().optional().describe(DISPATCH_NAME_PARAM),
      description: z.string().describe(DISPATCH_DESCRIPTION_PARAM),
      workdir: z.string().optional().describe(DISPATCH_WORKDIR_PARAM),
      effort: z.string().optional().describe(DISPATCH_EFFORT_PARAM),
      run_in_background: z.boolean().optional().describe('Always treated as true on Antigravity.')
    },
    async (args, toolUseId) => {
      const engine = targets.find((e) => e === args.engine)
      if (!engine) return reply({ text: 'Not a dispatch target.', isError: true })
      const effort = dispatchEffortArg(args.effort)
      if ('error' in effort) return reply({ text: effort.error, isError: true })
      return reply(
        await dispatch(
          {
            engine,
            prompt: String(args.prompt),
            model: args.model as string | undefined,
            name: args.name as string | undefined,
            description: String(args.description),
            workdir: dispatchWorkdirArg(args.workdir),
            ...effort,
            runInBackground: true
          },
          { ...deps.context(), fromEngine: 'antigravity', toolUseId }
        )
      )
    }
  )
  return server
}
