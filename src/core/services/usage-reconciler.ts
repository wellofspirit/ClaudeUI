/**
 * Backfill reconciler — Phase 7 Pass 2.
 *
 * Imports usage that happened OUTSIDE ClaudeUI (terminal `claude`/`opencode`, or
 * another client) into the usage_event DB so the dashboard is complete. Runs on
 * startup + periodically, and is also triggered near-live post-result.
 *
 *   Claude   → reuses block-usage's JSONL parse (ParsedEntry, the SAME parse +
 *              calculateCostFromTokens) → insertUsageEvents(source 'backfill').
 *              Dedup by message_id: live opencode rows + Claude reconciled rows
 *              never collide (different message_id namespaces); re-runs are
 *              idempotent via ON CONFLICT(message_id) DO NOTHING.
 *   opencode → sessions are enumerated GLOBALLY (across every cwd) through
 *              2.x's GET /api/session?parentID=null, which is global (ADR-097
 *              §6, S9) — read fresh, the same list the sidebar caches
 *              (listOpencodeSessionsForReconcile). Messages are then fetched over the HTTP API
 *              (GET /api/session/{id}/message?type=assistant), global-by-id.
 *              Best-effort: skipped if opencode isn't installed / no server is up.
 *
 *              Why not 1.x's GET /session? It was PROJECT-scoped (only the serve-cwd's
 *              git-root project — verified against vendor v1.17.14 (session
 *              module unchanged through pinned v1.18.9):
 *              session.list() → listByProject(projectID=ctx.project.id); the
 *              directory/scope query params only NARROW within that project, and
 *              the cross-project listGlobal is not exposed over HTTP). A shared
 *              server at PERSISTED_SESSIONS_DIR would therefore only ever see
 *              ClaudeUI's own service sessions and never terminal `opencode` runs
 *              in real project cwds — the whole point of this reconciler (M-DB1).
 *              2.x's GET /api/session is global, so the enumeration moved there.
 *
 * Failures are swallowed (logged) — reconcile is advisory and must never throw
 * into the caller.
 */

import { v4 as uuid } from 'uuid'
import { insertUsageEvents, type UsageEventInsert } from './db'
import { blockUsageService } from './block-usage'
import { equivalentCostUsd } from '../../shared/pricing'
import { backfillAttribution, claudeTranscriptRow } from './usage-recorder'
import { opencodeAuthProvider } from '../auth/OpencodeAuthProvider'
import { logger } from './logger'
import { opencodeServerManager, type ServerConnection } from '../opencode/OpencodeServerManager'
import { OpencodeClient } from '../opencode/OpencodeClient'
import type { Session_Message_Assistant } from '../opencode/protocol-v2/openapi'
import { listOpencodeSessionsForReconcile } from './opencode-session-list'
import { PERSISTED_SESSIONS_DIR } from './persisted-sessions-dir'
import { OPENCODE_DISPATCH_SESSION_TITLE } from '../../shared/dispatch-session'

/** How often the periodic reconcile runs. */
const RECONCILE_INTERVAL_MS = 10 * 60 * 1000 // 10 minutes

class UsageReconciler {
  private intervalTimer: ReturnType<typeof setInterval> | null = null
  private running = false

  /**
   * Start periodic reconciliation. The startup reconcile + recalc is driven by
   * session.ipc (reconcileAll().finally(recalculate)); here the PERIODIC tick
   * reconciles then refreshes the dashboard so out-of-tool usage (esp. opencode,
   * which block-usage's JSONL scan never sees) rolls into usage_bucket + the
   * per-engine breakdown. recalculate() is concurrency-guarded internally.
   */
  start(): void {
    if (this.intervalTimer) return
    this.intervalTimer = setInterval(() => {
      this.reconcileAll()
        .catch(() => {})
        .finally(() => {
          blockUsageService.recalculate().catch(() => {})
        })
    }, RECONCILE_INTERVAL_MS)
  }

  stop(): void {
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer)
      this.intervalTimer = null
    }
  }

  /** Reconcile both engines. Guarded against concurrent runs. */
  async reconcileAll(): Promise<void> {
    if (this.running) return
    this.running = true
    try {
      await this.reconcileClaude()
      await this.reconcileOpencode()
    } finally {
      this.running = false
    }
  }

  /**
   * Reconcile Claude usage from the JSONL transcripts (block-usage's parse).
   * Each ParsedEntry → one usage_event (source 'backfill', dedup by message_id).
   */
  async reconcileClaude(): Promise<void> {
    try {
      const entries = await blockUsageService.getClaudeEntriesForReconcile()
      if (entries.length === 0) return

      const rows: UsageEventInsert[] = []
      for (const e of entries) {
        if (!e.messageId) continue // dedup key required; skip if missing
        // The SAME builder block-usage's inline upsert uses — the two race for
        // one message_id, so they must not be able to disagree about the row.
        rows.push(claudeTranscriptRow({ entry: e, account: e.account, sessionId: null }))
      }

      insertUsageEvents(rows)
      logger.debug('UsageReconciler', `Claude reconcile: ${rows.length} entries upserted`)
    } catch (err) {
      logger.warn(
        'UsageReconciler',
        `Claude reconcile failed: ${err instanceof Error ? err.message : String(err)}`
      )
    }
  }

  /**
   * Reconcile opencode usage. Best-effort:
   *   1. Enumerate ALL root sessions across every cwd with 2.x's global
   *      GET /api/session?parentID=null (listOpencodeSessionsForReconcile — see
   *      the file header for why 1.x could not, M-DB1).
   *   2. Ride a server that is ALREADY running (any one: the routes are global)
   *      — the reconciler never starts one (ADR-097 S9 review: a server every
   *      10 min for a user who never runs opencode); none running → skipped
   *      until one is. Fetch each
   *      session's messages over HTTP — /api/session/{id}/message is global-by-id
   *      (it requires the session by id with no project filter), so the shared
   *      server can read any cwd's messages.
   *   3. Import assistant messages that carry tokens (dedup by message id).
   *
   * Caveat: the list holds only top-level, non-archived sessions
   * (`parentID=null`). Child/forked sessions are excluded — a minor
   * residual, since opencode fork is disabled in ClaudeUI and terminal runs are
   * top-level; the previous GET /session miss was total for out-of-project cwds.
   */
  async reconcileOpencode(): Promise<void> {
    let conn: ServerConnection | null = null
    try {
      const sessions = await listOpencodeSessionsForReconcile().catch(() => [])
      if (sessions.length === 0) return

      // Reads only — no turn, so no wait for the hosted MCP tools.
      conn = await opencodeServerManager.acquireIfRunning(PERSISTED_SESSIONS_DIR, {
        waitForHostedTools: false,
        anyConfig: true
      })
      if (!conn) return
      const client = new OpencodeClient(conn)

      // Warm the billing-type source while we hold the server anyway, so the
      // rows below can say how each vendor was billed instead of 'unknown'.
      // A cached probe costs nothing; a failed one degrades to {}.
      await opencodeAuthProvider.probe().catch(() => ({}))

      const rows: UsageEventInsert[] = []
      for (const session of sessions) {
        // A dispatch target IS a real top-level opencode session, so it turns
        // up here like any other — and every one of its assistant messages is
        // already a `usage_event` row with `origin: 'dispatch'`, written by
        // the dispatcher (ADR-071 §1). Importing them again under opencode's
        // own message ids would be a second, independently-keyed copy of the
        // same spend that no dedup could ever collapse. The title is the only
        // marker opencode gives us — see OPENCODE_DISPATCH_SESSION_TITLE.
        if (session.title === OPENCODE_DISPATCH_SESSION_TITLE) continue
        const messages = await client
          .listMessages(session.sessionId, { type: 'assistant' })
          .catch(() => [])
        for (const m of messages) {
          if (m.type !== 'assistant') continue
          const row = this.opencodeMessageToRow(m, session.sessionId)
          if (row) rows.push(row)
        }
      }

      if (rows.length > 0) {
        insertUsageEvents(rows)
        logger.debug('UsageReconciler', `opencode reconcile: ${rows.length} messages upserted`)
      }
    } catch (err) {
      logger.debug(
        'UsageReconciler',
        `opencode reconcile skipped: ${err instanceof Error ? err.message : String(err)}`
      )
    } finally {
      if (conn) opencodeServerManager.releaseIfCurrent(PERSISTED_SESSIONS_DIR, conn)
    }
  }

  /**
   * Map an opencode 2.x assistant message to a usage_event row.
   * Returns null for a message without a stable id.
   * Cost = message.cost (engine-reported); equiv via the pricing table.
   */
  private opencodeMessageToRow(
    message: Session_Message_Assistant,
    sessionId: string
  ): UsageEventInsert | null {
    const messageId = message.id
    if (!messageId) return null

    // 2.x carries the model as a ref: `{ providerID, id }`.
    const providerID = message.model?.providerID || 'opencode'
    const modelID = message.model?.id || 'unknown'
    // ModelResolver omits credentialID for identities and environment keys.
    // The global probe cannot tell us which source a past project turn used.
    const bypassVendor =
      !message.credentialID ||
      !opencodeAuthProvider.matchesActiveCredential(providerID, message.credentialID)

    // Disjoint counts (input excludes cache), as in 1.x.
    const tokens = message.tokens
    const input = tokens?.input ?? 0
    // Reasoning tokens are billed as OUTPUT tokens by every provider opencode
    // meters this way (info.cost already includes them) — fold them into the
    // output figure so our token counts and equiv cost don't undercount.
    const output = (tokens?.output ?? 0) + (tokens?.reasoning ?? 0)
    const cacheWrite = tokens?.cache?.write ?? 0
    const cacheRead = tokens?.cache?.read ?? 0
    const engineCost = typeof message.cost === 'number' ? message.cost : null

    // Timestamp: epoch ms (best-effort).
    const ts = typeof message.time?.created === 'number' ? message.time.created : Date.now()

    const equiv = equivalentCostUsd(providerID, modelID, {
      inputTokens: input,
      outputTokens: output,
      cacheWriteTokens: cacheWrite,
      cacheWrite1hTokens: 0,
      cacheReadTokens: cacheRead
    })

    return {
      id: uuid(),
      ts,
      engineId: 'opencode',
      vendorId: providerID,
      accountId: null,
      accountUuid: null,
      modelId: modelID,
      inputTokens: input,
      outputTokens: output,
      cacheWriteTokens: cacheWrite,
      cacheWrite1hTokens: 0,
      cacheReadTokens: cacheRead,
      equivCostUsd: equiv,
      engineCostUsd: engineCost,
      sessionId,
      messageId,
      source: 'backfill',
      // The account and the billing type come from opencode's own stored
      // credential, so a terminal run lands on the same account key as one
      // this app drove (ADR-071 §3).
      ...backfillAttribution({
        ...opencodeAuthProvider.accountIdentity(providerID, bypassVendor),
        billingType:
          opencodeAuthProvider.buildAccountRef(providerID, bypassVendor)?.billingType ?? 'unknown',
        equivCostUsd: equiv,
        engineCostUsd: engineCost,
        // opencode's `cost` is what it charged, not an equivalent.
        engineCostIsEquivalent: false
      })
    }
  }
}

export const usageReconciler = new UsageReconciler()
