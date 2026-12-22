/** An agy X-Agent has its own ACP process, private --gemini-dir, gate and hosted shim.
 * Lifecycle follows dispatch-pi-targets; like dispatch-opencode-targets the harness mints
 * the conversation id, so allocate the folder first and ledger session/new BEFORE prompting. */
import { randomUUID } from 'node:crypto'
import { equivalentCostUsd } from '../../shared/pricing'
import type { EffortLevel } from '../../shared/model-capabilities'
import type { ChatMessage, DispatchConfig, PendingApproval } from '../../shared/types'
import { X_AGENT_MESSAGE_TOOL } from '../../shared/x-agent-message'
import type { AcpUsage } from '../acp/acp-protocol'
import { toolFileDiffs, type AcpMapperOutput } from '../acp/acp-event-mapper'
import { AgyRunner, rejectOutcome, type AgyRunnerOptions } from '../antigravity/agy-runner'
import { collectClaudeMcpForAgy } from '../antigravity/agy-mcp-bridge'
import { readAgyGlobalMcpNames } from '../antigravity/agy-mcp-config'
import { agyModelId, agyModelValue } from '../antigravity/agy-session-config'
import { agyUsageAccount, agyUsageEvent } from '../antigravity/agy-usage-row'
import { agyEffortLevels, peekAgyModels } from '../antigravity/model-discovery'
import { collectToolUseIds } from '../automode/trajectory'
import type { RunContext } from './dispatch-parent'
import { prepareAgyDataDir, removeHarnessState, UnsafeAgyDirectory } from './dispatch-target-end'
import type { DispatchTargetHost } from './dispatch-target-host'
import type { DispatchTargetRow } from './dispatch-target-ledger'
import {
  cannotCountNote,
  emitDispatchNotification,
  errorResult,
  errText,
  liveMode,
  resolveTurnLiveness,
  requestedTargetEffort,
  settledWithin,
  targetCwd,
  targetStartingEffort,
  turnTimeoutText,
  warnEffortDropped
} from './dispatch-target-shared'
import {
  DISPATCH_PROMPT_PREAMBLE,
  XENG_REQUEST_PREFIX,
  type AgyTargetEntry,
  type DispatchRequest,
  type DispatchResult,
  type FreshLaunch,
  type TurnReturn
} from './dispatch-target-types'
import { logger } from './logger'
import { mintRef } from './session-ref-mint'
import { runSessionTool, sessionToolsAvailable } from './session-tools'

const ENGINE = 'antigravity'
const REPORT = 'mcp_claudeui_hand_back'
const EXIT_WAIT_MS = 10_000

/**
 * Map the dispatching parent's live mode to agy's mode. `auto` and `full` run
 * agy's own `auto` mode: agy's command reversibility adjudicator explicitly
 * ignores `USER_INPUT`, ClaudeUI's PreToolUse gate still enforces the target's
 * deny/ask rules and human-only path containment in front, and initial dispatch
 * prompts carry `DISPATCH_PROMPT_PREAMBLE`. If agy does not offer `auto` on
 * this account/platform, `AgyRunner.applyMode` degrades cleanly to `default`.
 */
function requestedMode(ctx: RunContext): string {
  const mode = liveMode(ctx)
  if (mode === 'auto' || mode === 'full') return 'auto'
  return mode === 'plan' || mode === 'acceptEdits' ? mode : 'default'
}
export function agyTargetMode(entry: AgyTargetEntry): string {
  if (entry.runner.currentMode === 'plan') return 'plan'
  const wanted = requestedMode(entry.ctx)
  return wanted === 'auto' && entry.runner.currentMode !== 'auto' ? 'default' : wanted
}
export function agyTargetDead(entry: AgyTargetEntry): boolean {
  return entry.released || entry.failure !== null || entry.runner.isDisposed
}
function displayCallId(entry: AgyTargetEntry, raw: string): string {
  return `${entry.sessionId}:${raw}`
}
function stopped(ctx: RunContext): boolean {
  return ctx.run.stopController.signal.aborted || ctx.run.cancelController.signal.aborted
}
/** The effort an agy target runs at (ADR-116): `explicit` or a new session's, clamped; none for a model with no levels. */
function targetEffort(model: string, explicit: EffortLevel | undefined) {
  if (!agyEffortLevels(agyModelId(model))?.length) {
    if (explicit)
      warnEffortDropped(ENGINE, model, explicit, 'it takes none, or its levels are not known')
    return undefined
  }
  return targetStartingEffort(
    ENGINE,
    model,
    peekAgyModels()?.flatMap((g) => g.models),
    explicit
  )
}

export class AntigravityTargets {
  /** Even after idle release, a fast continuation or permanent stop must wait for the real exit. */
  private readonly exits = new Map<string, Promise<boolean>>()
  constructor(private readonly host: DispatchTargetHost) {}

  /** Settles true once the process is really gone, false when that cannot be known. */
  release(entry: AgyTargetEntry): Promise<boolean> {
    entry.settled?.('Antigravity target released')
    entry.runner.dispose()
    const exit = entry.runner.exited.then(
      () => true,
      () => false
    )
    this.exits.set(entry.ledgerId, exit)
    void exit.then((ok) => {
      if (ok && this.exits.get(entry.ledgerId) === exit) this.exits.delete(entry.ledgerId)
    })
    return exit
  }
  private async exited(id: string): Promise<boolean> {
    const pending = this.exits.get(id)
    return !pending || (await settledWithin(pending, EXIT_WAIT_MS)) === true
  }
  /** True once the target's folder is gone; false when that is left to its process's real exit. */
  async removeAfterExit(
    row: Pick<DispatchTargetRow, 'engine' | 'id' | 'harnessRef'>
  ): Promise<boolean> {
    const remove = (): Promise<boolean> =>
      this.host.deps.removeHarnessState?.(row) ??
      removeHarnessState(row, { home: this.host.deps.agyTargetHome })
    const exit = this.exits.get(row.id)
    if (exit && (await settledWithin(exit, EXIT_WAIT_MS)) !== true) {
      logger.warn(
        'CrossEngineDispatcher',
        `Keeping ${row.id}: Antigravity process exit not confirmed`
      )
      // Only an end for good (or failed, never-recorded creation) comes here. No
      // time limit or stopped DB flag proves exit: reclaim on the actual exit signal.
      void exit
        .then((ok) => (ok ? remove() : undefined))
        .catch((err) =>
          logger.warn(
            'CrossEngineDispatcher',
            `Delayed cleanup of ${row.id} failed: ${errText(err)}`
          )
        )
      return false
    }
    return await remove()
  }

  async resolveAndRunAntigravity(req: DispatchRequest, ctx: RunContext): Promise<DispatchResult> {
    const cfg = this.host.deps.loadEngineConfig(ENGINE).dispatch
    let entry: AgyTargetEntry
    try {
      if (req.sessionId) {
        const cont = this.host.findContinuation(req.sessionId, ctx, ENGINE)
        if (!cont) return errorResult(`Unknown dispatch session "${req.sessionId}"`, req.sessionId)
        if ('live' in cont && cont.live.busy)
          return errorResult('Antigravity target already running', req.sessionId)
        const spend = this.host.continuationSpend(cont, cfg, req.sessionId, ENGINE)
        if ('text' in spend) return spend
        const model = 'row' in cont ? cont.row.model : cont.live.model
        const refusal = this.host.resumeModelRefusal(ENGINE, model, cfg)
        if (refusal) return refusal
        this.host.bindContinuation(ctx, cont)
        entry = 'live' in cont ? cont.live : await this.create(ctx, model, cont.row)
        entry.ctx = ctx
        entry.cumulativeCostUsd = spend.costUsd
        entry.unpricedTurns = spend.unpricedTurns
      } else {
        const wanted = req.model ?? cfg?.defaultModel
        if (!wanted)
          return errorResult(
            'No model configured for dispatch into Antigravity; pass model or set the dispatch default.'
          )
        const model = agyModelValue(agyModelId(wanted))
        const refusal = this.host.resumeModelRefusal(ENGINE, model, cfg)
        if (refusal) return refusal
        entry = await this.create(ctx, model, undefined, req)
      }
      return await this.host.runWithNudges(
        ctx,
        {
          engine: ENGINE,
          toolName: REPORT,
          sessionId: () => entry.sessionId,
          cumulativeCostUsd: () => entry.cumulativeCostUsd
        },
        this.host.taskText(entry, ctx, req.prompt, REPORT),
        (prompt, nudge) => this.turn(entry, prompt, cfg, !nudge && !req.message)
      )
    } catch (err) {
      return errorResult(`Antigravity dispatch failed: ${errText(err)}`, req.sessionId)
    }
  }

  private async create(
    ctx: RunContext,
    model: string,
    resume?: DispatchTargetRow,
    fresh?: FreshLaunch
  ): Promise<AgyTargetEntry> {
    if (resume && !resume.agyMcpNames)
      throw new Error('Cannot resume: missing or invalid target MCP names')
    if (resume && this.host.ledger.ownedByOtherLiveInstance(resume.id))
      throw new Error('Cannot resume an Antigravity target running on another host')
    const gen = () => this.host.disposals.get(this.host.runs.parentOf(ctx.fromRoutingId)) ?? 0
    const generation = gen()
    const cwd = targetCwd(ctx, resume, fresh)
    const effort = requestedTargetEffort(resume, fresh)
    const id = resume?.id ?? mintRef()
    if (resume && !(await this.exited(id)))
      throw new Error('Previous Antigravity process has not exited')
    const dir = await prepareAgyDataDir(id, !resume, this.host.deps.agyTargetHome).catch(
      (err: unknown) => {
        if (
          resume &&
          (err instanceof UnsafeAgyDirectory ||
            ['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? ''))
        ) {
          // Do not ever resume from a replacement at this path. Never delete a linked directory.
          this.host.ledgerSet(id, { state: 'ended' })
          throw new Error(
            'The Antigravity target directory is missing or unsafe. Start a new X-Agent with dispatch_agent.'
          )
        }
        throw err
      }
    )
    let entry: AgyTargetEntry | undefined
    try {
      const globals = readAgyGlobalMcpNames(dir)
      const catalog = collectClaudeMcpForAgy(cwd, { globalNames: globals })
      const servers = catalog.servers.filter((s) => !resume || resume.agyMcpNames!.includes(s.name))
      const names = servers.map((s) => s.name)
      const canMessage = sessionToolsAvailable()
      const handBack = resume?.handBack ?? this.host.requireHandBack
      const active = () =>
        !!entry &&
        entry.busy &&
        !agyTargetDead(entry) &&
        !entry.ctx.run.report &&
        !stopped(entry.ctx) &&
        this.host.targets.get(entry.sessionId) === entry
      const fail = (reason: string) => {
        if (!entry) return
        entry.failure ??= reason
        entry.settled?.(entry.failure)
        if (entry.sessionId) this.host.dismissPendingForTarget(entry.sessionId)
      }
      const options: AgyRunnerOptions = {
        cwd,
        geminiDir: dir,
        passGeminiDir: true,
        hostedProfile: 'target',
        hostedDeps: {
          profile: 'target',
          active,
          handBack: (report, callId) => this.host.receiveHandBack(entry, report, callId),
          ...(canMessage
            ? {
                message: (args: Record<string, unknown>, callId: string) =>
                  runSessionTool(this.host.xAgentCaller(entry!, callId), X_AGENT_MESSAGE_TOOL, args)
              }
            : {})
        },
        mcp: () => servers,
        gateLive: ({ mode }) => ({
          mode: mode === 'plan' ? 'plan' : requestedMode(entry?.ctx ?? ctx),
          nonUserInput: false,
          target: { handBack, canMessage },
          mcpServers: [
            ...globals.map((name) => ({ name, origin: 'agy' as const })),
            ...names
              .concat(catalog.globalCollisions)
              .map((name) => ({ name, origin: 'claudeui' as const })),
            ...(resume?.agyMcpNames ?? []).map((name) => ({ name, origin: 'stored' as const }))
          ]
        }),
        cardsOpen: () => !!entry && this.host.hasPendingApprovalFor(entry.sessionId),
        rules: () => {
          const parent = entry?.ctx ?? ctx
          return this.host.targetRules(cwd, parent.cwd, parent.callerRestriction, parent.originCwd)
        },
        sessionAllows: new Set(),
        mode: () => requestedMode(ctx),
        model: () => model,
        effort: () => targetEffort(model, effort),
        onConversationOpened: (conversationId) => {
          if (resume && resume.harnessRef !== conversationId)
            throw new Error('Antigravity did not resume the requested conversation')
        },
        onPermissionRequest: (...args) => this.forwardAgyTargetAsk(entry!, ...args),
        onOutputs: (outputs) => {
          if (entry?.busy && !entry.released) for (const o of outputs) this.output(entry, o)
        },
        // Hook observations are not authenticated as agent output. Do not feed them to
        // the watchdog, model pricing, grants or spend caps. Meter from ACP answers only.
        onPromptAnswer: (usage) => {
          if (entry?.busy) this.usage(entry, usage)
        },
        onWithdrawApprovals: () => {
          if (entry?.sessionId) this.host.dismissPendingForTarget(entry.sessionId)
        },
        onTurnEnd: (reason) => {
          if (entry) {
            entry.runner.sessionGate?.records.clear()
            entry.settled?.(
              reason === 'end_turn' || entry.ctx.run.report
                ? null
                : `Antigravity turn ended: ${reason}`
            )
          }
        },
        onTrip: fail,
        onClose: () => fail('Antigravity target process closed'),
        onError: fail,
        onMode: (mode) => {
          if ((mode === 'auto' || mode === 'full') && requestedMode(entry?.ctx ?? ctx) !== 'auto') {
            fail('Unexpected auto mode on an Antigravity target')
            entry?.runner.dispose()
          }
        },
        onWarning: (message) => logger.warn('CrossEngineDispatcher', message)
      }
      const runner = this.host.deps.makeAgyRunner?.(options) ?? new AgyRunner(options)
      entry = {
        kind: ENGINE,
        runner,
        ledgerId: id,
        sessionId: '',
        cwd,
        model,
        ctx,
        fromRoutingId: ctx.fromRoutingId,
        handBack,
        canMessage,
        released: false,
        busy: false,
        failure: null,
        settled: null,
        lastActivityAt: 0,
        lastText: '',
        toolIds: new Set(),
        totalTokens: 0,
        missingUsage: false,
        cumulativeCostUsd: 0,
        unpricedTurns: 0
      }
      const abort = () => runner.dispose()
      const signals = [ctx.run.stopController.signal, ctx.run.cancelController.signal]
      for (const signal of signals) signal.addEventListener('abort', abort, { once: true })
      try {
        if (stopped(ctx)) throw new Error('Dispatch stopped')
        await runner.start(resume?.harnessRef)
      } finally {
        for (const signal of signals) signal.removeEventListener('abort', abort)
      }
      if (entry.failure || stopped(ctx) || (!ctx.run.background && gen() !== generation))
        throw new Error(entry.failure ?? 'Dispatch stopped during startup')
      if (!runner.sessionId || (resume && runner.sessionId !== resume.harnessRef))
        throw new Error('Antigravity did not open the requested conversation')
      if (!runner.lastReportedModel || agyModelId(runner.lastReportedModel) !== agyModelId(model))
        throw new Error('Antigravity did not confirm the requested model')
      entry.sessionId = runner.sessionId
      if (!resume)
        this.host.recordTarget(ctx, {
          engine: ENGINE,
          harnessRef: entry.sessionId,
          preallocatedId: id,
          agyMcpNames: names,
          model,
          cwd,
          accountKey: agyUsageAccount().accountKey,
          handBack,
          fresh
        })
      this.host.targets.set(entry.sessionId, entry)
      return entry
    } catch (err) {
      if (entry) this.release(entry)
      if (!resume) await this.removeAfterExit({ engine: ENGINE, id, harnessRef: '' })
      throw err
    }
  }

  /** Hand-kept mirror of forwardPiTargetAsk / AntigravitySession.askPermission. The
   * runner has checked H1 and re-run cardFor; targets never offer a durable allow. */
  private forwardAgyTargetAsk(
    entry: AgyTargetEntry,
    ...[request, ctx, info]: Parameters<NonNullable<AgyRunnerOptions['onPermissionRequest']>>
  ): ReturnType<NonNullable<AgyRunnerOptions['onPermissionRequest']>> {
    const { toolCall } = request
    const options = Array.isArray(request.options) ? request.options : []
    const toolCallId = toolCall.toolCallId
    const gate = entry.runner.sessionGate
    const active = () =>
      entry.busy &&
      !agyTargetDead(entry) &&
      !entry.ctx.run.report &&
      !stopped(entry.ctx) &&
      !ctx.signal.aborted &&
      gate?.active &&
      gate === entry.runner.sessionGate
    if (!gate || !active() || info.decision === 'deny')
      return Promise.resolve(rejectOutcome(options))
    const id = XENG_REQUEST_PREFIX + randomUUID()
    const input = toolCall.rawInput ?? toolCall.args
    const card: PendingApproval = {
      requestId: id,
      toolName: toolCall.name || toolCall.title || 'tool',
      toolUseId: displayCallId(entry, toolCallId),
      input:
        input && typeof input === 'object' && !Array.isArray(input)
          ? (input as Record<string, unknown>)
          : {},
      fileDiffs: toolFileDiffs(toolCall),
      ours: info.ours,
      decisionReason: info.decisionReason,
      agent: { agentId: entry.sessionId, label: entry.model, subagentType: 'dispatch:antigravity' }
    }
    return new Promise((resolve) => {
      const withdraw = () => this.withdraw(id)
      this.host.pendingApprovals.set(id, {
        kind: ENGINE,
        targetSessionId: entry.sessionId,
        toolCallId,
        facts: info.facts,
        card,
        emit: entry.ctx.emit,
        resolve: (decision) => {
          ctx.signal.removeEventListener('abort', withdraw)
          const allow = options.find((o) => o.kind === 'allow_once')
          try {
            if (
              decision !== 'deny' &&
              active() &&
              allow &&
              gate.factsHold(info.facts) &&
              (!info.ours || gate.approveHosted(toolCallId))
            ) {
              resolve({ outcome: 'selected', optionId: allow.optionId })
              return
            }
          } catch (err) {
            logger.warn(
              'CrossEngineDispatcher',
              `Antigravity approval recheck failed: ${errText(err)}`
            )
          }
          gate.records.revoke(toolCallId)
          resolve(rejectOutcome(options))
        }
      })
      ctx.signal.addEventListener('abort', withdraw, { once: true })
      entry.ctx.emit('session:approval-request', card)
    })
  }
  private withdraw(id: string): void {
    const pending = this.host.takePendingApproval(id)
    if (pending?.kind !== ENGINE) return
    pending.resolve('deny')
    pending.emit('session:approval-dismiss', { requestId: id })
  }
  private output(entry: AgyTargetEntry, out: AcpMapperOutput): void {
    entry.lastActivityAt = this.host.now()
    const { toolUseId, emit } = entry.ctx
    // `call_n` belongs to one agy conversation. Distinguish two targets that both emit
    // call_1 on the same parent. The card binds to this id; ACP facts and grants stay raw.
    const renderId = (raw: string) => displayCallId(entry, raw)
    const renderMessage = (m: ChatMessage): ChatMessage => ({
      ...m,
      content: m.content.map((b) =>
        b.type === 'tool_use' ? { ...b, toolUseId: renderId(b.toolUseId) } : b
      )
    })
    if ('message' in out) {
      collectToolUseIds(out.message, entry.toolIds)
      const text = out.message.content
        .flatMap((b) => (b.type === 'text' ? [b.text] : []))
        .join('\n')
      if (text) entry.lastText = text
    }
    if (out.kind === 'tool_result') {
      for (const [id, p] of this.host.pendingApprovals)
        if (
          p.kind === ENGINE &&
          p.targetSessionId === entry.sessionId &&
          p.toolCallId === out.toolUseId
        )
          this.withdraw(id)
      if (toolUseId)
        emit('session:subagent-tool-result', {
          toolUseId,
          toolResultToolUseId: renderId(out.toolUseId),
          result: out.result,
          isError: out.isError,
          fileDiffs: out.fileDiffs,
          ...(out.images ? { images: out.images } : {})
        })
      if (entry.ctx.run.report?.callId === out.toolUseId)
        void entry.runner.interrupt().catch(() => {})
    } else if (toolUseId && out.kind === 'message')
      emit('session:subagent-message', { toolUseId, message: renderMessage(out.message) })
    else if (toolUseId && 'target' in out) {
      const target = { ...out.target, ownerToolUseId: toolUseId }
      if (out.kind === 'item_open')
        emit('session:item-open', {
          target,
          message: renderMessage(out.message),
          startedAt: out.startedAt
        })
      else if (out.kind === 'item_delta') emit('session:item-delta', { target, chunk: out.chunk })
      else
        emit('session:item-seal', {
          target,
          ownerToolUseId: toolUseId,
          message: renderMessage(out.message)
        })
    }
  }
  private usage(entry: AgyTargetEntry, usage: AcpUsage | null | undefined): void {
    const event = agyUsageEvent(usage, {
      conversationId: entry.sessionId,
      reportedModel: entry.runner.lastReportedModel ?? entry.model
    })
    if (!event) {
      // A cancellation answer may omit usage. Never invent a zero-token row or
      // treat an unknown cost as priced: surface the same cap warning as an unpriced model.
      entry.unpricedTurns++
      entry.missingUsage = true
      return
    }
    const model = agyModelValue(event.modelId)
    const t = event.tokens
    this.host.safeRecordUsage({
      ts: this.host.now(),
      fromRoutingId: entry.ctx.fromRoutingId,
      targetEngine: ENGINE,
      targetModel: model,
      targetSessionId: entry.sessionId,
      toolUseId: entry.ctx.toolUseId ?? null,
      tokens: t,
      engineCostUsd: null,
      engineCostIsEquivalent: true,
      account: event
    })
    entry.totalTokens += t.input + t.output + t.cacheRead + t.cacheWrite
    const cost = equivalentCostUsd(event.vendorId, event.modelId, {
      inputTokens: t.input,
      outputTokens: t.output,
      cacheReadTokens: t.cacheRead,
      cacheWriteTokens: t.cacheWrite,
      cacheWrite1hTokens: 0
    })
    if (cost === null) entry.unpricedTurns++
    else {
      entry.cumulativeCostUsd += cost
      entry.ctx.addDispatchedCost?.(ENGINE, model, cost)
    }
  }
  steer(entry: AgyTargetEntry, text: string, token: string, current: () => boolean): void {
    const run = entry.ctx.run
    void entry.runner
      .prompt([{ type: 'text', text }], undefined, {
        nonWake: true,
        active: () =>
          current() &&
          entry.ctx.run === run &&
          !agyTargetDead(entry) &&
          entry.busy &&
          !this.host.hasStraySteers(entry.ledgerId)
      })
      .then((ok) => {
        if (ok) this.host.noteSteerConsumed(token)
      })
      .catch((err) =>
        logger.warn('CrossEngineDispatcher', `Antigravity steer failed: ${errText(err)}`)
      )
  }

  private async turn(
    entry: AgyTargetEntry,
    prompt: string | null,
    cfg: DispatchConfig | undefined,
    preamble = false
  ): Promise<TurnReturn> {
    const { ctx, sessionId } = entry
    if (prompt === null || agyTargetDead(entry) || stopped(ctx))
      return errorResult(entry.failure ?? 'Dispatch stopped', sessionId)
    entry.busy = true
    entry.lastText = ''
    entry.totalTokens = 0
    entry.missingUsage = false
    entry.toolIds.clear()
    const started = (entry.lastActivityAt = this.host.now())
    const unpriced = entry.unpricedTurns
    this.host.ledgerTurnState(entry, 'running')
    const caps = resolveTurnLiveness(cfg)
    const watchdog = this.host.startTurnWatchdog(entry, caps, started, () =>
      this.host.hasPendingApprovalFor(sessionId)
    )
    const heartbeat = this.host.startHeartbeat(ctx)
    const signals = [ctx.run.stopController.signal, ctx.run.cancelController.signal]
    const done = new Promise<string | null>((resolve) => {
      entry.settled = resolve
    })
    const abort = () => entry.settled?.('Dispatch stopped')
    for (const s of signals) s.addEventListener('abort', abort, { once: true })
    let failed = true
    try {
      const mode = requestedMode(ctx)
      const degradedAuto = () =>
        mode === 'auto' && !entry.runner.autoAvailable && entry.runner.currentMode === 'default'
      if (entry.runner.currentMode !== mode && !degradedAuto()) await entry.runner.setMode(mode)
      if (
        agyTargetDead(entry) ||
        stopped(ctx) ||
        (entry.runner.currentMode !== mode && !degradedAuto())
      )
        throw new Error(entry.failure ?? 'Antigravity target stopped or mode not confirmed')
      // The submission-only API silently resolves for a dropped prompt. Take the
      // acknowledgement instead, bound to THIS turn, even across a later nudge.
      const settle = entry.settled
      const text = preamble ? DISPATCH_PROMPT_PREAMBLE + prompt : prompt
      void entry.runner
        .prompt([{ type: 'text', text }], undefined, { nonWake: false })
        .then((ok) => {
          if (!ok && !ctx.run.report) settle?.('Antigravity did not accept the prompt')
        })
        .catch((err) => settle?.(errText(err)))
      const result = await Promise.race([
        done.then((failure) => ({ kind: 'ended' as const, failure })),
        watchdog.promise,
        ctx.run.reported.then(() => ({ kind: 'reported' as const }))
      ])
      if (result.kind === 'timeout') {
        ctx.run.timedOut = true
        throw new Error(
          turnTimeoutText(result.reason, caps, 'The Antigravity process was stopped.')
        )
      }
      if (result.kind === 'reported') {
        const end = await settledWithin(done, this.host.handBackSettleMs)
        if (end === undefined) {
          entry.runner.dispose()
        } else if (end) throw new Error(end)
      } else if (result.failure) throw new Error(result.failure)
      const finalText = entry.lastText || '(the dispatched agent returned no text)'
      const outText =
        cfg?.maxCostUsd !== undefined && entry.unpricedTurns > unpriced
          ? finalText +
            (entry.missingUsage
              ? '\n\n[dispatch cost cap cannot count this turn: Antigravity did not report usage]'
              : cannotCountNote(entry.model))
          : finalText
      failed = false
      return this.host.finishTurn(ctx, ENGINE, entry.model, entry, sessionId, {
        finalText,
        outText,
        usage: {
          totalTokens: entry.totalTokens,
          toolUses: entry.toolIds.size,
          durationMs: this.host.now() - started
        }
      })
    } catch (err) {
      const message = errText(err)
      entry.failure = message
      entry.runner.dispose()
      emitDispatchNotification(ctx, sessionId, stopped(ctx) ? 'stopped' : 'failed', message)
      return errorResult(message, sessionId)
    } finally {
      entry.busy = false
      entry.settled = null
      this.host.dismissPendingForTarget(sessionId)
      this.host.ledgerTurnState(entry, failed ? 'failed' : 'idle')
      watchdog.dispose()
      clearInterval(heartbeat)
      for (const s of signals) s.removeEventListener('abort', abort)
    }
  }
}
