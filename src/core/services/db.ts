/**
 * Operational SQLite database — Phase 3a.
 *
 * Single per-OS-user DB at ~/.claude/ui/operational.db.
 * All callers must go through the typed repository API below — never the raw db.
 *
 * ## Storage engine
 *
 * This file no longer names a SQLite implementation. It talks to the DRIVER
 * SEAM (`sqlite-driver.ts`), which the ENTRYPOINT installs: better-sqlite3 on
 * the Electron desktop (unchanged, native, byte-identical), `bun:sqlite` or
 * `node:sqlite` for `claudeui-server`. That indirection is what lets the
 * headless server exist at all — S3 stage 0 established that better-sqlite3
 * cannot run under bun (an uncatchable N-API panic), so a statically-imported
 * native addon here would have made every module that reads this DB — i.e. most
 * of `src/core` — unloadable under the server's runtime. See `sqlite-driver.ts`
 * for the evidence and the driver contract.
 *
 * Isolation: vitest installs a driver backed by an in-memory `node:sqlite`, so
 * tests never load a native .node binary and never touch the real DB file.
 */

import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import { getSqliteDriver, setDbOpenProbe, type SqliteDatabase } from './sqlite-driver'
import type {
  BillingType,
  EngineId,
  ModelRef,
  AccountInfo,
  RemoteAuthPolicy,
  StepUpTier,
  UsageOrigin,
  UsageWindowRow
} from '../../shared/types'
import { UNKNOWN_ACCOUNT_KEY } from '../../shared/account-key'
import { displayCostFromRow } from '../../shared/cost-rule'
import { ENGINE_META, engineMeta } from '../../shared/engine-meta'
import { isEngineId } from '../../shared/engine-label'
import { logger } from './logger'
import { capReport } from '../../shared/handback-frame'
import type { AgyTokenTotals } from '../antigravity/agy-status-line'
import { EFFORT_LEVELS, type EffortLevel } from '../../shared/model-capabilities'

// ---------------------------------------------------------------------------
// Metering types (Phase 7 — Pass 1)
// ---------------------------------------------------------------------------

/** One recorded usage turn. source 'live' = recorded as it happened; 'backfill' = reconciler. */
export interface UsageEventRow {
  id: string
  ts: number
  engineId: string
  vendorId: string
  accountId: string | null
  accountUuid: string | null
  modelId: string
  inputTokens: number
  outputTokens: number
  cacheWriteTokens: number
  cacheWrite1hTokens: number
  cacheReadTokens: number
  equivCostUsd: number | null
  engineCostUsd: number | null
  sessionId: string | null
  messageId: string
  source: 'live' | 'backfill'
  // -- ADR-071 §1, migration v18 ------------------------------------------
  /** Machine-independent account identity (ADR-071 §3). 'unknown' predates the ADR. */
  accountKey: string
  /** What a person calls the account. Display only. */
  accountLabel: string | null
  /** The billing type as it stood when the row was written. */
  billingType: BillingType
  /** Where the turn came from. */
  origin: UsageOrigin
  /** The dispatching or spawning session, for 'child' and 'dispatch' rows. */
  parentRoutingId: string | null
  /** Tokens at list price. Null when the model has no known price. */
  apiCostUsd: number | null
  /** Money that left a wallet. Null when we cannot know. */
  billedCostUsd: number | null
}

/**
 * What a WRITER has to supply. The seven ADR-071 columns are optional here and
 * only here, so that a row built against the pre-v18 shape still compiles down
 * onto its SQL defaults ('unknown' / 'session' / NULL).
 *
 * That is a concession to old test fixtures, NOT a licence for product code:
 * `recordUsageEvent` and the reconciler's row builders pass all seven
 * explicitly, every time, so a new call site cannot quietly skip attribution.
 */
export type UsageEventInsert = Omit<UsageEventRow, keyof UsageEventAttribution> &
  Partial<UsageEventAttribution>

/** The v18 columns, named once so the insert type can make exactly them optional. */
type UsageEventAttribution = Pick<
  UsageEventRow,
  | 'accountKey'
  | 'accountLabel'
  | 'billingType'
  | 'origin'
  | 'parentRoutingId'
  | 'apiCostUsd'
  | 'billedCostUsd'
>

/** One window-utilization sample (feeds WLS apiPercent series + block alignment). */
export interface WindowSampleRow {
  id: string
  ts: number
  /**
   * The Claude account uuid the sample was observed under, and the key the WLS
   * projection still reads by ({@link getWindowSamples}). A vendor with no such
   * uuid — a ChatGPT workspace — carries its `accountKey` here, so the column
   * stays NOT NULL without a second meaning of "none".
   */
  accountUuid: string
  usedPercent: number
  canonicalEnd: number
  /** ADR-071 §3's account key — what makes the reading comparable across machines. */
  accountKey: string
  /** The window's canonical id: `5h`, `7d`, `7d:<model>`, `3d`, `primary` (ADR-071 §6). */
  windowKind: string
  /**
   * How long the window lasts, as the VENDOR stated it (S3c) — null when it
   * said nothing, which is every Claude reading (its window names carry their
   * own lengths) and every row written before v25.
   */
  windowMinutes: number | null
}

/**
 * The database handle every repository function and every `Migration.up` sees.
 *
 * It used to be inferred from better-sqlite3's constructor; it is the seam's
 * neutral interface now, so a migration body cannot reach for an engine-specific
 * method that only one of the three drivers implements.
 */
export type Db = SqliteDatabase

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface SessionMeta {
  engineId: EngineId
  model?: ModelRef
  /**
   * The reasoning level the session last ran on, as ClaudeUI applied it (v43): for an engine
   * that cannot say on a reopen (agy answers its own default, P-M3). Written only by
   * {@link setSessionEffort}; {@link setSessionMeta} leaves it alone.
   */
  effort?: string
}

// ---------------------------------------------------------------------------
// DB path
// ---------------------------------------------------------------------------

const CONFIG_DIR = path.join(os.homedir(), '.claude', 'ui')
const DB_PATH = path.join(CONFIG_DIR, 'operational.db')

// ---------------------------------------------------------------------------
// Migrations
// ---------------------------------------------------------------------------

/** A schema migration: an ordered `up` step applied when its version exceeds user_version. */
export interface Migration {
  version: number
  up: (db: Db) => void
}

/**
 * The production migration list. Exported so tests can replay a PREFIX of it and
 * assert the upgrade path (e.g. that v8's ALTER TABLEs preserve a v7 row) rather
 * than only the end state of a fresh DB.
 */
export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS session_meta (
          session_id TEXT PRIMARY KEY,
          engine_id  TEXT NOT NULL,
          vendor_id  TEXT,
          model_id   TEXT,
          updated_at INTEGER NOT NULL
        );
      `)
    }
  },
  {
    // v2 — Phase 4: account metadata (AccountInfo) migrated from accounts.json.
    // Credentials NEVER enter the DB (ADR-015). enabled/activeId pointer stays
    // in accounts.json (simplest: avoids a DB query on every spawn-env resolve).
    version: 2,
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS account (
          id                TEXT PRIMARY KEY,
          email             TEXT,
          subscription_type TEXT,
          organization      TEXT,
          created_at        INTEGER NOT NULL
        );
      `)
    }
  },
  {
    // v3 — Phase 7 Pass 1: live usage_event recorder.
    //
    // UNIQUE(message_id) is the dedup key — INSERT … ON CONFLICT DO NOTHING
    // ensures live turns and the Pass-2 reconciler never double-count the same
    // turn even when both paths observe it.
    //
    // Indexes:
    //   (ts, engine_id) — time-range queries per engine (dashboard blocks)
    //   (session_id)    — per-session aggregation (MeteringSnapshot in Pass 2)
    //   (account_uuid, ts) — per-account window queries (WLS + blocks)
    version: 3,
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS usage_event (
          id                   TEXT PRIMARY KEY,
          ts                   INTEGER NOT NULL,
          engine_id            TEXT NOT NULL,
          vendor_id            TEXT NOT NULL,
          account_id           TEXT,
          account_uuid         TEXT,
          model_id             TEXT NOT NULL,
          input_tokens         INTEGER NOT NULL DEFAULT 0,
          output_tokens        INTEGER NOT NULL DEFAULT 0,
          cache_write_tokens   INTEGER NOT NULL DEFAULT 0,
          cache_write_1h_tokens INTEGER NOT NULL DEFAULT 0,
          cache_read_tokens    INTEGER NOT NULL DEFAULT 0,
          equiv_cost_usd       REAL,
          engine_cost_usd      REAL,
          session_id           TEXT,
          message_id           TEXT NOT NULL,
          source               TEXT NOT NULL DEFAULT 'live',
          UNIQUE(message_id)
        );
        CREATE INDEX IF NOT EXISTS idx_usage_event_ts_engine
          ON usage_event(ts, engine_id);
        CREATE INDEX IF NOT EXISTS idx_usage_event_session
          ON usage_event(session_id);
        CREATE INDEX IF NOT EXISTS idx_usage_event_account_ts
          ON usage_event(account_uuid, ts);
      `)
    }
  },
  {
    // v4 — Phase 7 Pass 1: window-utilization samples for WLS / block alignment.
    // Each sample is one observation of a 5h rate-limit window (account_uuid + ts +
    // used_percent + the canonical window end). Index on (account_uuid, ts) for
    // the WLS regression over the ring buffer.
    version: 4,
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS usage_window_sample (
          id            TEXT PRIMARY KEY,
          ts            INTEGER NOT NULL,
          account_uuid  TEXT NOT NULL,
          used_percent  REAL NOT NULL,
          canonical_end INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_window_sample_account_ts
          ON usage_window_sample(account_uuid, ts);
      `)
    }
  },
  {
    // v5 — Phase 7 Pass 2 (Full SQL): per-day usage rollup for the 30-day chart.
    //
    // The daily chart's history must survive past the 7-day usage_event window
    // (usage_event only holds ~7d of reconciled JSONL + live turns), so daily_usage
    // is a durable rollup keyed by (date, engine_id, vendor_id, model_id). Recent
    // days are recomputed from usage_event on each reconcile (REPLACE); older days
    // are seeded once from the legacy daily JSON files and never recomputed (their
    // JSONL is gone). peak_api_percent + request_count are carried for the chart.
    //
    // `cost_usd` stores block-usage's calculateCostFromTokens value (engine cost)
    // so the daily chart's $ matches the historical entry-derived totals exactly.
    version: 5,
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS daily_usage (
          date              TEXT NOT NULL,
          engine_id         TEXT NOT NULL,
          vendor_id         TEXT NOT NULL,
          model_id          TEXT NOT NULL,
          input_tokens      INTEGER NOT NULL DEFAULT 0,
          output_tokens     INTEGER NOT NULL DEFAULT 0,
          cache_write_tokens INTEGER NOT NULL DEFAULT 0,
          cache_read_tokens INTEGER NOT NULL DEFAULT 0,
          cost_usd          REAL NOT NULL DEFAULT 0,
          request_count     INTEGER NOT NULL DEFAULT 0,
          peak_api_percent  REAL NOT NULL DEFAULT 0,
          source            TEXT NOT NULL DEFAULT 'rollup',
          PRIMARY KEY (date, engine_id, vendor_id, model_id)
        );
        CREATE INDEX IF NOT EXISTS idx_daily_usage_date ON daily_usage(date);
      `)
    }
  },
  {
    // v6 — ADR-033 M4-B: one row per completed/failed dispatched-agent turn,
    // attributed to the DISPATCHING session (from_routing_id). Dispatched
    // turns never flow through a normal persisted session (Claude targets run
    // persistSession:false — no transcript; opencode targets are throwaway
    // sessions deleted after use), so ADR-011's JSONL-scanning analytics
    // (block-usage.ts) can never see them — this table is the explicit,
    // additive capture the plan calls for. No FK to session_meta: the
    // dispatching session may be a headless/remote routingId not otherwise
    // tracked, and dispatched_usage must outlive session deletion.
    version: 6,
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS dispatched_usage (
          id              INTEGER PRIMARY KEY AUTOINCREMENT,
          ts              INTEGER NOT NULL,
          from_routing_id TEXT NOT NULL,
          from_engine     TEXT NOT NULL,
          target_engine   TEXT NOT NULL,
          target_model    TEXT NOT NULL,
          target_session_id TEXT,
          tool_use_id     TEXT,
          total_tokens    INTEGER,
          cost_usd        REAL,
          duration_ms     INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_dispatched_usage_ts
          ON dispatched_usage(ts);
        CREATE INDEX IF NOT EXISTS idx_dispatched_usage_from_routing
          ON dispatched_usage(from_routing_id);
      `)
    }
  },
  {
    // v7 — Remote-server persisted config + password credential (Phase 1 of
    // remote auth). Single-row table (id fixed to 1 via CHECK) mirrors the
    // singleton nature of "the" remote server config — no per-profile config
    // exists yet. NEVER expose password_salt/password_hash/kdf_params over
    // IPC (see remote:get-config in main/index.ts) — this table is the one
    // place those bytes live; UISettings must never carry them (a remote
    // client can read/write UISettings via config:save-settings).
    //
    // tls_mode is a placeholder column (wired in Phase 3) so a later
    // migration doesn't need to ALTER TABLE just to add it.
    version: 7,
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS remote_config (
          id                  INTEGER PRIMARY KEY CHECK (id = 1),
          port                INTEGER NOT NULL DEFAULT 0,
          bind_host           TEXT,
          autostart           INTEGER NOT NULL DEFAULT 0,
          tls_mode            INTEGER NOT NULL DEFAULT 0,
          password_salt       TEXT,
          password_hash       TEXT,
          kdf_params          TEXT,
          password_updated_at INTEGER,
          updated_at          INTEGER NOT NULL
        );
      `)
    }
  },
  {
    // v8 — ADR-042: the Tailscale HTTPS port is PINNED config, not a candidate
    // walk, plus the persisted cleanup record the startup reconciliation reads.
    //
    // `tls_https_port` defaults to 443 (bare `https://<node>.ts.net`, the whole
    // point of the mode: a bookmarkable URL). Any uint16 is legal — `tailscale
    // serve` accepts any port; 443/8443/10000 is only the Funnel-compatible
    // triple.
    //
    // `last_serve_https_port` / `last_serve_local_port` record the serve entry
    // we last confirmed: `{httpsPort, localPort}`. On the next startup an entry
    // on that HTTPS port proxying to `http://127.0.0.1:<localPort>` is PROVABLY
    // ours (the loopback port is random per run), so it can be removed even
    // after a force-kill. Nullable: no record means nothing to reconcile.
    version: 8,
    up(db) {
      db.exec(`
        ALTER TABLE remote_config ADD COLUMN tls_https_port INTEGER NOT NULL DEFAULT 443;
        ALTER TABLE remote_config ADD COLUMN last_serve_https_port INTEGER;
        ALTER TABLE remote_config ADD COLUMN last_serve_local_port INTEGER;
      `)
    }
  },
  {
    // v9 — SyncCore phase 1 (ADR-051/052): append-only command audit log.
    //
    // One row per dispatched COMMAND (queries are not audited), from either
    // transport, carrying the per-connection identity that issued it. This is
    // the durable half of the SyncCore persistence story — the event log stays
    // memory-only, the audit log does not (sync-core.md §Persistence).
    //
    // Append-only is enforced at the REPOSITORY surface (only append/list are
    // exported below), not by SQLite triggers: the operational DB is the
    // owner's own file, so a trigger would be theater against an attacker who
    // already has it, while the repo boundary is what stops our own code from
    // quietly rewriting history.
    //
    // Index on ts alone: every read is "the most recent N, optionally before T".
    version: 9,
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS audit_log (
          id            INTEGER PRIMARY KEY AUTOINCREMENT,
          ts            INTEGER NOT NULL,
          connection_id TEXT NOT NULL,
          method        TEXT NOT NULL,
          label         TEXT NOT NULL,
          capability    TEXT NOT NULL,
          kind          TEXT NOT NULL,
          channel       TEXT NOT NULL,
          session_id    TEXT,
          outcome       TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_audit_log_ts ON audit_log(ts);
      `)
    }
  },
  {
    // v10 — SyncCore phase 2 (ADR-052 decision 6): remote-terminal posture.
    //
    // `allow_terminal` is the desktop-side master switch for the `shell`
    // capability, OFF by default. It lives HERE and not in settings.json
    // because `config:save-settings` is remotely reachable (capability
    // `config`) — a settings-blob flag would let a remote client self-grant
    // shell. This table is only ever written through the desktop-only
    // `remote:set-config` IPC (pinned `admin`, never registered remote).
    //
    // `shell_grant_idle_minutes` is the decay window for a stepped-up `shell`
    // grant (security.md §"Grant decay"; default 10).
    version: 10,
    up(db) {
      db.exec(`
        ALTER TABLE remote_config ADD COLUMN allow_terminal INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE remote_config ADD COLUMN shell_grant_idle_minutes INTEGER NOT NULL DEFAULT 10;
      `)
    }
  },
  {
    // v11 — passkeys (ADR-052 decision 1-3 / security.md §"Identity &
    // authentication methods"): the WebAuthn credential table and the three
    // policy columns.
    //
    // A stolen DB leaks PUBLIC keys only — `public_key` is the COSE public key
    // the authenticator handed us at registration; the private half never
    // leaves the device's enclave. `sign_count` is RECORDED BUT NEVER ENFORCED:
    // synced passkeys (iCloud Keychain / Google Password Manager) legitimately
    // report 0 forever, so a counter-regression rejection would lock out
    // exactly the credentials the design is built around.
    //
    // `cred_id` is base64url TEXT (what the wire and @simplewebauthn both speak)
    // rather than a BLOB, so lookups need no encoding dance; `transports` is a
    // JSON array or NULL because it is opaque metadata we only ever hand back to
    // the browser verbatim.
    //
    // `auth_policy` is NULLABLE ON PURPOSE: NULL means AUTO — ≥1 credential
    // resolves to `passkey-always`, otherwise `legacy`. That is how "default
    // once a credential is enrolled" stays true without a migration having to
    // guess, while an explicit value still wins forever after. The column lives
    // in `remote_config` (not settings.json) for the same reason
    // `allow_terminal` does: `config:save-settings` is remotely reachable, and a
    // remotely writable policy column would let a client downgrade its own
    // authentication.
    //
    // `password_break_glass` defaults to 1 (owner decision: break-glass ON by
    // default; the `passkey-only` toggle clears it). `passkey_tailnet_exempt`
    // defaults to 0 — under `passkey-always` a tailnet identity does NOT skip
    // the ceremony (device theft is the threat ambient identity does not cover).
    version: 11,
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS webauthn_credential (
          cred_id        TEXT PRIMARY KEY,
          public_key     BLOB NOT NULL,
          transports     TEXT,
          nickname       TEXT,
          created_at     INTEGER NOT NULL,
          last_used_at   INTEGER,
          backed_up      INTEGER NOT NULL DEFAULT 0,
          aaguid         TEXT,
          sign_count     INTEGER NOT NULL DEFAULT 0
        );
        ALTER TABLE remote_config ADD COLUMN auth_policy TEXT;
        ALTER TABLE remote_config ADD COLUMN password_break_glass INTEGER NOT NULL DEFAULT 1;
        ALTER TABLE remote_config ADD COLUMN passkey_tailnet_exempt INTEGER NOT NULL DEFAULT 0;
      `)
    }
  },
  {
    // v12 — step-up policy TIERS (ADR-054): the second axis, audit intent, and
    // audit retention.
    //
    // `step_up_tier` is NOT NULL DEFAULT 'medium' — unlike `auth_policy`, which
    // is nullable because AUTO is a real third state resolved per connection.
    // There is no AUTO for freshness: `medium` IS the default posture, and a
    // nullable column would only invite a second "what does null mean here"
    // rule. An unrecognised value reads as `medium` (see `parseStepUpTier`);
    // failing to `off` would silently disable step-up on a hand-edited typo.
    //
    // `audit_retention_days` is clamped to its 30-day floor at READ, never at
    // write: a row hand-edited to 5 must degrade to the floor rather than
    // silently start deleting a month of trail, and clamping at write would
    // leave the bad value in place for anything reading the column directly.
    //
    // `detail` on `audit_log` is NULLABLE and stays NULL for command rows — it
    // carries the INTENT of an auth-event row ("passkey login accepted;
    // conferred admin+enroll"), which the `capability` column can only imply.
    // Same single writer (`appendAuditLog`); no index (it is never a predicate).
    //
    // The DATA migration retires `passkey-for-grants` (ADR-054 supersedes
    // ADR-052 decision 3): it was "legacy login + medium step-up tier" written
    // as one knob. `legacy` plus this migration's default `medium` tier is the
    // same behavior, expressed on the two axes that actually exist. Rows on any
    // other policy are untouched — least of all `off`, which no migration may
    // ever set OR clear.
    version: 12,
    up(db) {
      db.exec(`
        ALTER TABLE remote_config ADD COLUMN step_up_tier TEXT NOT NULL DEFAULT 'medium';
        ALTER TABLE remote_config ADD COLUMN step_up_mutation_idle_minutes INTEGER NOT NULL DEFAULT 60;
        ALTER TABLE remote_config ADD COLUMN session_max_age_hours INTEGER NOT NULL DEFAULT 4;
        ALTER TABLE remote_config ADD COLUMN audit_retention_days INTEGER NOT NULL DEFAULT 365;
        ALTER TABLE audit_log ADD COLUMN detail TEXT;
        UPDATE remote_config SET auth_policy = 'legacy' WHERE auth_policy = 'passkey-for-grants';
      `)
    }
  },
  {
    // v13 — the ADR-056 admission model: `legacy` retires, and the LAN channel
    // gets a PERSISTENT key.
    //
    // The DATA migration rewrites stored `legacy` to NULL, i.e. back to AUTO.
    // That is a real restoration rather than a downgrade: `legacy` named "the
    // as-built ADR-039 stack", whose token and ambient-tailnet admission are
    // both gone, so what it selected for was exactly the two states AUTO already
    // resolves between — `passkey-always` with a credential enrolled, `password`
    // without one. Rows on any other policy are untouched, least of all `off`,
    // which no migration may ever set OR clear.
    //
    // `lan_e2e_key` is NULLABLE and stays NULL until the first start that serves
    // a non-loopback bind — generating it here would mint a channel secret for
    // every install that will only ever use `tailscale serve`. It is a SECRET
    // and is deliberately absent from `sanitizedRemoteConfig` / `authcfg:get`;
    // the only readers are the handshake and the two session-gated link verbs.
    //
    // `passkey_tailnet_exempt` is NOT dropped. Its MEANING is retired (ambient
    // tailnet grants are gone), so nothing reads or writes it any more, but a
    // dead column costs nothing while `ALTER TABLE ... DROP COLUMN` would brick
    // an older build that still names it in its INSERT — and the downgrade guard
    // above is explicitly a "proceed read-forward" path, not a refusal.
    version: 13,
    up(db) {
      db.exec(`
        ALTER TABLE remote_config ADD COLUMN lan_e2e_key TEXT;
        UPDATE remote_config SET auth_policy = NULL WHERE auth_policy = 'legacy';
      `)
    }
  },
  {
    // v14 — ADR-064: the remote-IDE posture (VS Code `serve-web`, reverse-proxied
    // under `/vscode` behind the new `ide` capability).
    //
    // `allow_ide` is the host-side master switch for that capability, OFF by
    // default. It is the v10 rule verbatim, one capability over: it lives HERE
    // and not in settings.json because `config:save-settings` is remotely
    // reachable (capability `config`), so a settings-blob flag would let a remote
    // client arm its own IDE — which is shell-equivalent authority.
    //
    // `ide_cli_path` is the optional override for WHICH VS Code CLI to spawn, and
    // for it the same table choice is load-bearing in a NEW way. This column is a
    // path the host later EXECUTES. A remotely writable copy of it would not be a
    // policy downgrade, it would be remote code execution by config write — point
    // it at anything on disk and the next mint runs it. So it is written only
    // through the host-anchored `remote:set-config` (pinned `admin`, registered on
    // NEITHER transport), exactly like the toggle beside it, and reads fail closed
    // (`readIdePolicy`).
    //
    // NULLABLE, and null is the normal state: with no override the service
    // detects the CLI itself (PATH, then platform well-knowns), which is what
    // makes the desktop host and the headless `claudeui-server` the same
    // implementation.
    version: 14,
    up(db) {
      db.exec(`
        ALTER TABLE remote_config ADD COLUMN allow_ide INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE remote_config ADD COLUMN ide_cli_path TEXT;
      `)
    }
  },
  {
    version: 15,
    up(db) {
      db.exec(`CREATE TABLE codex_session_overrides (
        session_id TEXT PRIMARY KEY,
        settings_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )`)
    }
  },
  {
    // v16 — the Codex FORK REGISTRY.
    //
    // `thread/list` never returns a forked thread, so the sidebar has to know
    // about a branch some other way. It used to derive them: every codex id in
    // `session_meta` that the native list omitted got a `thread/read` on every
    // refresh, which after a few deletions is mostly dead ids re-probed forever
    // (an unbounded-in-N sweep, ADR-066 open item). This table is the explicit
    // record instead — written once when `thread/fork` lands, read back as the
    // exact set of ids to probe, and pruned when the binary says the thread is
    // gone for good.
    //
    // `forked_from_id` is the source thread, kept for lineage/debugging (and
    // NULLABLE because the one-time adoption of pre-existing forks can only
    // learn it from the thread itself, which may not carry it).
    version: 16,
    up(db) {
      db.exec(`CREATE TABLE codex_forks (
        thread_id TEXT PRIMARY KEY,
        forked_from_id TEXT,
        created_at INTEGER NOT NULL
      )`)
    }
  },
  {
    // v17 — the fork registry becomes a LINEAGE CACHE.
    //
    // v16 recorded branches only, so a ROOT never earned a row and stayed a
    // candidate for a `thread/read` forever: every delete plan swept the
    // lineage of every codex `session_meta` id the table did not name, and the
    // sweep never shrank (~0.9 s with 25 sessions, ADR-066 open item 3). The
    // table now holds ONE ROW PER THREAD ClaudeUI has asked about, root or
    // branch, and having a row is what stops the next scan re-reading it.
    //
    //  - `forked_from_id` still means lineage, and NULL now means "a root, a
    //    thread with no learnable source, or an id the binary has twice said it
    //    cannot resolve" — the three cases that are alike in the only way any
    //    reader cares about: they are not a branch of anything.
    //  - `verified_at` is the NATIVE `updatedAt` (unix seconds) the lineage was
    //    read at. The launch scan re-reads a thread only when the listing shows
    //    a different one, so an unchanged thread costs nothing after its first
    //    read. NULL means "never verified": a v16 row, or a confirmed-gone id.
    //  - `lineage_checked_at` is the wall clock of that read, for diagnostics.
    //
    // The table KEEPS ITS NAME: `CodexSession` registers a branch it mints
    // through `registerCodexFork` and a rename would be churn in a file this
    // change does not otherwise touch. Existing rows migrate as they are, with
    // `verified_at` NULL so the first scan verifies each one exactly once.
    //
    // The DATA step drops the one-time adoption MARKER (`thread_id = ''`,
    // generation in `forked_from_id`). The cache replaces it: an id with a row
    // is not re-read, which is what the marker was for, without the "have I
    // swept yet" flag that finished wrongly twice.
    version: 17,
    up(db) {
      db.exec(`
        ALTER TABLE codex_forks ADD COLUMN verified_at INTEGER;
        ALTER TABLE codex_forks ADD COLUMN lineage_checked_at INTEGER;
        DELETE FROM codex_forks WHERE thread_id = '';
      `)
    }
  },
  {
    // v18 — ADR-071 §1: usage_event becomes THE ledger.
    //
    // Seven columns, in three groups:
    //
    //  - WHO. `account_key` is the machine-independent account identity (§3),
    //    so the same subscription is one account on every machine and in the
    //    hub; `account_label` is the display half. A row that predates this
    //    migration keeps `'unknown'` and still counts in totals (owner ruling,
    //    2026-09-20) — there is no way to learn after the fact which account
    //    ran it.
    //  - WHAT KIND. `billing_type` is captured AT WRITE TIME, because the
    //    answer changes: the same vendor can be a subscription this week and
    //    an API key the next, and a row priced under one rule must not be
    //    re-read under the other. `origin` and `parent_routing_id` say whether
    //    the turn was the session's own, a subagent's, or dispatched work, and
    //    from where.
    //  - HOW MUCH. `api_cost_usd` and `billed_cost_usd` are cost-rule.ts's two
    //    figures, derived ONCE at write time from `equiv_cost_usd` and
    //    `engine_cost_usd`, which stay exactly as they are: the raw inputs.
    //
    // The backfill fills `api_cost_usd` with the row's best LIST-PRICE figure.
    // For most engines that is `equiv_cost_usd`. For a CLAUDE row it is
    // `engine_cost_usd` when there is one: both of a Claude row's figures are
    // equivalents (cli.js reports an equivalent whatever the plan, ADR-034),
    // and the engine one is the precise of the two — it prices the 1h cache
    // tier, where the table figure treats every cache write as 5m. That is
    // also the figure `selectRowCostUsd` shows today, so switching the
    // dashboard to this column cannot move a historical total. The live Claude
    // row builders apply the same rule (usage-recorder's backfillAttribution).
    //
    // `billed_cost_usd` stays NULL on every migrated row: the billing type of
    // an old row is not known, and NULL is how this schema says unknown
    // (ADR-030). It is never summed as zero.
    version: 18,
    up(db) {
      db.exec(`
        ALTER TABLE usage_event ADD COLUMN account_key TEXT NOT NULL DEFAULT 'unknown';
        ALTER TABLE usage_event ADD COLUMN account_label TEXT;
        ALTER TABLE usage_event ADD COLUMN billing_type TEXT NOT NULL DEFAULT 'unknown';
        ALTER TABLE usage_event ADD COLUMN origin TEXT NOT NULL DEFAULT 'session';
        ALTER TABLE usage_event ADD COLUMN parent_routing_id TEXT;
        ALTER TABLE usage_event ADD COLUMN api_cost_usd REAL;
        ALTER TABLE usage_event ADD COLUMN billed_cost_usd REAL;
        CREATE INDEX IF NOT EXISTS idx_usage_event_account_key_ts
          ON usage_event(account_key, ts);
        UPDATE usage_event SET api_cost_usd = CASE
          WHEN engine_id = 'claude' AND engine_cost_usd IS NOT NULL AND engine_cost_usd > 0
            THEN engine_cost_usd
          ELSE equiv_cost_usd
        END;
      `)
    }
  },
  {
    // v19 — ADR-071 §1: the dispatched turns already on disk become ledger
    // rows, so the ledger is the whole history and not just what was recorded
    // after S2c shipped. One `usage_event` row per `dispatched_usage` row,
    // `origin = 'dispatch'`.
    //
    // `dispatched_usage` is NOT dropped and nothing stops writing it: its
    // readers (the session breakdown and the dashboard's Delegated section)
    // move in S2c2, which is also when this table goes.
    //
    // WHAT IS COPIED, and what deliberately is not:
    //
    //  - TOKENS STAY 0. The old table recorded one TOTAL and no split, and
    //    there is no honest column to put a total in — `input_tokens` would
    //    claim the whole turn was prompt. A gap is better than a lie, so the
    //    total is recorded nowhere. S2c2's readers must therefore NOT read a
    //    zero split as "this turn was free"; the cost columns are what these
    //    rows carry.
    //  - `api_cost_usd` takes `cost_usd`, which is what the dispatcher's own
    //    cost rule resolved for the turn (ADR-071 §2's display figure).
    //    `billed_cost_usd` stays NULL: the billing type of a dispatched turn
    //    was never recorded, and NULL is how this schema says unknown.
    //  - `equiv_cost_usd` and `engine_cost_usd` stay NULL. Both are RAW
    //    ENGINE INPUTS, and `cost_usd` is neither — it is already a resolved
    //    figure. Leaving them null also keeps `selectRowCostUsd` (which today
    //    reads exactly those two) returning 0 for these rows, so copying
    //    history cannot move a figure the dashboard shows before S2c2 moves
    //    its readers deliberately.
    //  - `account_key` and `billing_type` are `'unknown'`: which account ran a
    //    past dispatched turn cannot be learned after the fact (owner ruling,
    //    2026-09-20 — such rows still count in totals).
    //  - `parent_routing_id` takes `from_routing_id`, the column that means
    //    the same thing. `SessionManager.rekey()` already renames both.
    //
    // The vendor and the model come from `target_model` the way the dispatcher
    // parses it (`engineMeta(engine).decodeModelValue`): Claude and Codex
    // encode the bare model id under a fixed vendor; opencode and pi encode
    // `<vendor>/<model>` and split on the FIRST slash, falling back to the
    // engine's default vendor when there is none.
    //
    // `INSERT OR IGNORE` + the `message_id` UNIQUE make a second pass a no-op.
    version: 19,
    up(db) {
      // Every arm is keyed on the ENGINE first, mirroring `dispatchModelRef`:
      // only opencode and pi encode a vendor in the model string at all, so an
      // engine this build does not know is `unknown` whether or not its model
      // happens to contain a slash.
      const vendorSql = `CASE
        WHEN d.target_engine = 'claude' THEN 'anthropic'
        WHEN d.target_engine = 'codex' THEN 'openai'
        WHEN d.target_engine IN ('opencode', 'pi') AND instr(d.target_model, '/') > 0
          THEN substr(d.target_model, 1, instr(d.target_model, '/') - 1)
        WHEN d.target_engine = 'opencode' THEN 'opencode'
        WHEN d.target_engine = 'pi' THEN 'openai-codex'
        ELSE 'unknown'
      END`
      const modelSql = `CASE
        WHEN d.target_engine IN ('opencode', 'pi') AND instr(d.target_model, '/') > 0
          THEN substr(d.target_model, instr(d.target_model, '/') + 1)
        ELSE d.target_model
      END`
      db.exec(`
        INSERT OR IGNORE INTO usage_event (
          id, ts, engine_id, vendor_id, account_id, account_uuid, model_id,
          input_tokens, output_tokens, cache_write_tokens, cache_write_1h_tokens,
          cache_read_tokens, equiv_cost_usd, engine_cost_usd,
          session_id, message_id, source,
          account_key, account_label, billing_type, origin, parent_routing_id,
          api_cost_usd, billed_cost_usd
        )
        SELECT
          'dispatched:' || d.id,
          d.ts,
          d.target_engine,
          ${vendorSql},
          NULL,
          NULL,
          ${modelSql},
          0, 0, 0, 0, 0,
          NULL,
          NULL,
          d.target_session_id,
          'dispatched:' || d.id,
          'backfill',
          'unknown',
          NULL,
          'unknown',
          'dispatch',
          d.from_routing_id,
          d.cost_usd,
          NULL
        FROM dispatched_usage d;
      `)
    }
  },
  {
    // v20 — ADR-071 §1: the ledger is the only STORE, and `usage_bucket`
    // replaces `daily_usage`.
    //
    // Three acts, in this order, because each needs the tables the next one
    // removes:
    //
    //  1. DELETE the reconciler's duplicates of dispatched opencode turns.
    //  2. CREATE `usage_bucket` and seed it from `daily_usage`.
    //  3. DROP `daily_usage` and `dispatched_usage`.
    //
    // 1. THE DUPLICATES. Until S2c the opencode reconciler imported the
    // throwaway sessions the DISPATCHER creates as if they were the user's
    // own, so every dispatched opencode turn older than that is in the ledger
    // twice: once as an `origin 'session'` row under opencode's own message
    // id, and once as v19's `dispatched:<id>` copy of the same turn (the two
    // even share a `session_id`). The old dashboard double counted them too —
    // once in the per-engine total, once in the Delegated section — and this
    // slice's readers, which count `dispatch` rows in the same totals, would
    // keep doing it. The `dispatched:` copy is the one kept: it carries
    // `parent_routing_id` (which session delegated the work) and the
    // dispatcher's own resolved cost; the reconciler's copy has neither.
    //
    // 2. THE BUCKETS. Hourly and in UTC so a reader in any timezone can group
    // them into local days and ADR-072's hub can hold the same table. `rev` is
    // the hub's pull cursor: every write stamps the rows it replaces with one
    // fresh, monotonically increasing number (see `nextUsageBucketRev`).
    // `unknown_api_cost_count` and `unknown_billed_cost_count` are how a sum
    // says what is MISSING from it rather than absorbing an unknown as zero
    // (ADR-030).
    //
    // `unbilled_api_cost_usd` is what makes an hour's display cost equal the
    // sum of its rows' display costs. The per-row rule under `apiKey` and
    // `unknown` is `billed ?? api`, so an hour mixing turns that reported a
    // charge with turns that did not cannot be resolved from two sums alone:
    // `billed_cost_usd` leaves the unbilled turns out and `api_cost_usd`
    // double counts the billed ones. This column carries exactly the `api`
    // half of that `??` — the API-equivalent of the rows with no known bill —
    // so `billed_cost_usd + unbilled_api_cost_usd` IS Σ(billed ?? api).
    //
    // Each `daily_usage` row becomes ONE bucket at 12:00 UTC of its date. The
    // old table recorded no account, no billing type and no origin, so those
    // are `unknown`/`unknown`/`session`, and its one cost is an API-equivalent
    // (`selectRowCostUsd`'s figure): `billed_cost_usd` is 0 with every request
    // counted as an unknown bill — never a claimed zero — and the whole figure
    // is `unbilled_api_cost_usd`, since not one of the day's bills is known.
    // `rev` 1 is the first revision — nothing has pulled these yet, and the
    // counter starts at 2.
    //
    // MIDDAY IS NOT ALWAYS THE RIGHT LOCAL DAY. 12:00 UTC falls inside the
    // local day the row was bucketed by from UTC-12 to UTC+12, and ADR-071 §1
    // chose it for that. At UTC+13/+14 (Chatham, Kiritimati, Samoa in summer)
    // it lands in the NEXT local day, so a migrated day shows up shifted by
    // one there, and a day the rollup rebuilds retires its neighbour's seed
    // rather than its own. Accepted: it affects migrated days only, the shift
    // is one day, and the alternative — a per-timezone seed instant — would
    // bake THIS machine's zone into a table ADR-072 shares between machines.
    //
    // A `date` SQLite cannot parse yields a NULL instant; such a row is
    // skipped rather than allowed to fail the whole migration, since its day
    // is unrecoverable either way.
    //
    // The two `usage_event` indexes come with the READERS this slice moves
    // here: the Delegated section scans by `origin`, and the per-session
    // dispatched-cost breakdown — which runs on every session construction —
    // looks a routing id up. `dispatched_usage` had an index for each; the
    // ledger needs the same two or both reads become full scans of a table
    // three orders of magnitude bigger.
    version: 20,
    up(db) {
      db.exec(`
        DELETE FROM usage_event
        WHERE origin = 'session'
          AND engine_id = 'opencode'
          AND session_id IN (
            SELECT DISTINCT target_session_id FROM dispatched_usage
            WHERE target_engine = 'opencode' AND target_session_id IS NOT NULL
          );

        CREATE TABLE IF NOT EXISTS usage_bucket (
          hour_utc                  INTEGER NOT NULL,
          account_key               TEXT NOT NULL,
          billing_type              TEXT NOT NULL,
          engine_id                 TEXT NOT NULL,
          vendor_id                 TEXT NOT NULL,
          model_id                  TEXT NOT NULL,
          origin                    TEXT NOT NULL,
          input_tokens              INTEGER NOT NULL DEFAULT 0,
          output_tokens             INTEGER NOT NULL DEFAULT 0,
          cache_write_tokens        INTEGER NOT NULL DEFAULT 0,
          cache_write_1h_tokens     INTEGER NOT NULL DEFAULT 0,
          cache_read_tokens         INTEGER NOT NULL DEFAULT 0,
          api_cost_usd              REAL NOT NULL DEFAULT 0,
          billed_cost_usd           REAL NOT NULL DEFAULT 0,
          unbilled_api_cost_usd     REAL NOT NULL DEFAULT 0,
          unknown_api_cost_count    INTEGER NOT NULL DEFAULT 0,
          unknown_billed_cost_count INTEGER NOT NULL DEFAULT 0,
          request_count             INTEGER NOT NULL DEFAULT 0,
          source                    TEXT NOT NULL DEFAULT 'rollup',
          rev                       INTEGER NOT NULL,
          PRIMARY KEY (hour_utc, account_key, billing_type, engine_id, vendor_id, model_id, origin)
        );
        CREATE INDEX IF NOT EXISTS idx_usage_bucket_rev ON usage_bucket(rev);
        CREATE INDEX IF NOT EXISTS idx_usage_bucket_hour ON usage_bucket(hour_utc);

        CREATE TABLE IF NOT EXISTS usage_bucket_rev (
          id       INTEGER PRIMARY KEY CHECK (id = 1),
          next_rev INTEGER NOT NULL
        );
        INSERT OR IGNORE INTO usage_bucket_rev (id, next_rev) VALUES (1, 2);

        CREATE INDEX IF NOT EXISTS idx_usage_event_origin_ts
          ON usage_event(origin, ts);
        CREATE INDEX IF NOT EXISTS idx_usage_event_parent_routing
          ON usage_event(parent_routing_id);

        INSERT INTO usage_bucket (
          hour_utc, account_key, billing_type, engine_id, vendor_id, model_id, origin,
          input_tokens, output_tokens, cache_write_tokens, cache_write_1h_tokens,
          cache_read_tokens, api_cost_usd, billed_cost_usd, unbilled_api_cost_usd,
          unknown_api_cost_count, unknown_billed_cost_count,
          request_count, source, rev
        )
        SELECT
          CAST(strftime('%s', d.date || ' 12:00:00') AS INTEGER) * 1000,
          'unknown', 'unknown',
          d.engine_id, d.vendor_id, d.model_id, 'session',
          d.input_tokens, d.output_tokens, d.cache_write_tokens, 0, d.cache_read_tokens,
          d.cost_usd, 0, d.cost_usd,
          0, d.request_count,
          d.request_count, 'seed', 1
        FROM daily_usage d
        WHERE strftime('%s', d.date || ' 12:00:00') IS NOT NULL;

        DROP TABLE daily_usage;
        DROP TABLE dispatched_usage;
      `)
    }
  },
  {
    // v21 — ADR-071 §6: one limits provider per vendor, and the readings are kept.
    //
    // THE ACCOUNT'S IDENTITY. `~/.claude.json` describes the ACTIVE account and
    // nothing else, so an account the limits provider only holds credentials
    // for has nothing to key its reading by. The four columns are that identity,
    // learned while the account IS active (`UsageFetcher.trackActiveAccount`)
    // and kept for when it is not. They are nullable on purpose: an account that
    // has not been active since this shipped has never been observed, and a
    // guess would mint an account key that names the wrong subscription.
    //
    // THE READINGS. `usage_window_sample` stops being the active Claude
    // account's 5-hour series and becomes every account's series for every
    // window kind, so it needs both halves of that identity. Existing rows are
    // exactly what the column defaults say — the active account's 5-hour
    // samples — except for the account half, which SQL cannot recover: the key
    // lives in the account LOG (`account-log.jsonl`, resolved by
    // `claudeAccountAttribution` against each row's timestamp), not in any
    // table. They stay at `unknown` and stay usable, because the WLS projection
    // reads them by `account_uuid` and that column is untouched.
    //
    // The index is the `refresh: false` read: newest sample per window kind for
    // one account key, which is what an INACTIVE account's limits are answered
    // from when no token may be spent.
    version: 21,
    up(db) {
      db.exec(`
        ALTER TABLE account ADD COLUMN account_uuid TEXT;
        ALTER TABLE account ADD COLUMN organization_uuid TEXT;
        ALTER TABLE account ADD COLUMN organization_name TEXT;
        ALTER TABLE account ADD COLUMN billing_type TEXT;

        ALTER TABLE usage_window_sample ADD COLUMN account_key TEXT NOT NULL DEFAULT 'unknown';
        ALTER TABLE usage_window_sample ADD COLUMN window_kind TEXT NOT NULL DEFAULT '5h';

        CREATE INDEX IF NOT EXISTS idx_window_sample_key_kind_ts
          ON usage_window_sample(account_key, window_kind, ts);
      `)
    }
  },
  {
    // v22 — ADR-071 §7: the window-value ledger.
    //
    // One row per `(account_key, window_kind, canonical_end)`: the highest
    // utilization the account ever reported for that window, beside what the
    // ledger saw the account spend INSIDE it. Dividing the two is how the
    // dashboard answers what a subscription is worth, and the ADR states the
    // bias up front — the percent is the account's GLOBAL utilization while the
    // dollars are only what this machine saw, so usage on another machine or in
    // claude.ai pushes the percent up without adding dollars and the implied
    // value reads low.
    //
    // NOT BUILT ON `usage_bucket`. The buckets are hourly; a canonical window
    // end is not hour-aligned (ends at :40 past the hour are ordinary — see
    // `usage-windows.ts`), so the bucket containing a boundary straddles it and
    // cannot be split. The numerator sums `usage_event` directly, which v18's
    // `(account_key, ts)` index serves.
    //
    // THE SEED. Every window the persisted samples already name gets a row with
    // its peak, OPEN and with zero sums: the first recompute fills the sums, and
    // closes only the windows whose end is more than `WINDOW_CLOSE_GRACE_MS`
    // past — turns arrive with historical timestamps. `unknown` is excluded — it is the
    // shared bucket every pre-v21 sample landed in, so a peak taken over it
    // would be the maximum across all accounts at once, and its ledger sum
    // would be everything nothing could attribute.
    //
    // `window_start` is restated as SQL here because a migration cannot call
    // into TypeScript. `windowDurationMs` in `usage-window-ledger.ts` is the one
    // statement of the rule, and every seeded row's start is rewritten from it
    // by the first recompute, since seeded rows are open.
    version: 22,
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS usage_window (
          account_key        TEXT    NOT NULL,
          window_kind        TEXT    NOT NULL,
          canonical_end      INTEGER NOT NULL,
          window_start       INTEGER NOT NULL,
          peak_percent       REAL    NOT NULL DEFAULT 0,
          api_cost_usd       REAL    NOT NULL DEFAULT 0,
          billed_cost_usd    REAL    NOT NULL DEFAULT 0,
          unknown_cost_count INTEGER NOT NULL DEFAULT 0,
          input_tokens       INTEGER NOT NULL DEFAULT 0,
          output_tokens      INTEGER NOT NULL DEFAULT 0,
          cache_write_tokens INTEGER NOT NULL DEFAULT 0,
          cache_read_tokens  INTEGER NOT NULL DEFAULT 0,
          sample_count       INTEGER NOT NULL DEFAULT 0,
          closed             INTEGER NOT NULL DEFAULT 0,
          updated_at         INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (account_key, window_kind, canonical_end)
        );

        CREATE INDEX IF NOT EXISTS idx_usage_window_open
          ON usage_window(closed, canonical_end);
        CREATE INDEX IF NOT EXISTS idx_usage_window_end
          ON usage_window(canonical_end);

        INSERT OR IGNORE INTO usage_window (
          account_key, window_kind, canonical_end, window_start,
          peak_percent, sample_count, closed, updated_at
        )
        SELECT
          account_key,
          window_kind,
          canonical_end,
          canonical_end - CASE WHEN window_kind = '5h' THEN 18000000 ELSE 604800000 END,
          MAX(used_percent),
          COUNT(*),
          0,
          0
        FROM usage_window_sample
        WHERE account_key <> 'unknown'
        GROUP BY account_key, window_kind, canonical_end;
      `)
    }
  },
  {
    // v23 — S2e: the four identity columns were read off the WRONG file.
    //
    // `UsageFetcher` learned an account's uuid / organization / billing type
    // from `~/.claude.json` (v21) and stamped them onto whichever dir was
    // active. But that file is SHARED — one copy for every account dir and for
    // the terminal `claude` — and cli.js rewrites its `oauthAccount` only when
    // it refetches the profile, so the block names whichever cli.js process
    // refetched last. On a machine with two accounts the active dir routinely
    // carries the other account's identity, and the other dir carries NULLs.
    //
    // So none of the four is trustworthy on any row, and there is no way to
    // tell the right ones from the wrong ones. They are cleared. The ACTIVE dir
    // is re-stamped at the next boot from its OWN credential (through
    // `/api/oauth/profile`), and an inactive dir on the next refresh the user
    // asks for — never on a timer, because reading one spends a refresh grant
    // (ADR-071 §6). `identity_checked_at` is when that last succeeded, so a
    // credential file newer than it means a re-login and a re-read.
    //
    // `email`, `subscription_type` and `organization` are LEFT ALONE: those
    // come from cli.js's own login control response for that dir
    // (`AccountManager.noteLogin`), which was always per-account and correct.
    //
    // THE MARKER. Every Claude ledger row written since the stale attribution
    // began is keyed to the wrong subscription, and no row carries a dir id to
    // repair by — only a time-bounded re-key against the account log is
    // possible (`claude-account-identity.ts`). It runs once, at the first boot
    // that can resolve the active dir, and `meta` is where "once" is recorded:
    // a two-column key/value table, because a one-off marker does not deserve a
    // schema of its own and the next one will not either.
    version: 23,
    up(db) {
      db.exec(`
        ALTER TABLE account ADD COLUMN identity_checked_at INTEGER;

        UPDATE account SET
          account_uuid      = NULL,
          organization_uuid = NULL,
          organization_name = NULL,
          billing_type      = NULL;

        CREATE TABLE IF NOT EXISTS meta (
          key   TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );

        INSERT OR IGNORE INTO meta (key, value)
          VALUES ('claude_identity_repair', 'pending');
      `)
    }
  },
  {
    // v24 — ADR-071 §2: the context window a cold Codex line cannot recompute.
    //
    // Every other engine derives its context meter from something a history
    // read can see again: opencode and pi from the last stored turn's prompt
    // against a catalog window. Codex publishes neither half. The window size
    // arrives ONLY on `thread/tokenUsage/updated` (`modelContextWindow`) — the
    // model catalog carries none and `thread/read` returns no usage at all —
    // and the consumption is that frame's `last.totalTokens`, which is the
    // native context after compaction rather than a sum of the turns.
    //
    // So the two are RECORDED as they stream past, on the one row that already
    // exists per session. Nullable: a session that predates this, or one that
    // has never metered, simply has no reading, and `size 0` is how the status
    // line already spells an unknown window.
    version: 24,
    up(db) {
      db.exec(`
        ALTER TABLE session_meta ADD COLUMN context_used INTEGER;
        ALTER TABLE session_meta ADD COLUMN context_window INTEGER;
      `)
    }
  },
  {
    // v25 — S3c: a window's LENGTH is data, not an inference from its kind.
    //
    // `usage-window-ledger.ts` derived a window's span from its kind (`5h` five
    // hours, everything else a week) because Claude's kinds are named by the
    // API and their lengths come with the names. ChatGPT's do not: the backend
    // states `limit_window_seconds`, Codex carries it as `window_minutes`, and
    // the app-server wire as `windowDurationMins`. The column keeps it, so the
    // numerator is summed over the window the vendor actually described.
    // Nullable: a Claude row states no duration and never will, and every row
    // written before this has none.
    //
    // THE CHATGPT ROWS ARE DROPPED. Until now the kind came from the window's
    // POSITION in the snapshot — `primary` was filed as `5h` and `secondary` as
    // `7d` — so a plan whose only limit is weekly (the owner's, 2026-09-21) has
    // its seven-day window stored as a five-hour one, summed over five hours of
    // spend and drawn with a five-hour label. There is no way to re-kind those
    // rows from SQL: the duration they were missing is exactly what would be
    // needed. They are derived, local, a day old (ChatGPT samples exist only
    // since S3a, 2026-09-21) and wrong, so they go and re-seed from the next
    // reading. `usage_event` and the buckets are NOT touched — they are the
    // record of what was spent, and their attribution was never in question.
    //
    // BOTH KEY SHAPES, because a versioned migration cannot be widened later.
    // `persistChatgptSamples` files a reading under the vault's resolved
    // identity and drops only `unknown`, so a stored credential with no
    // workspace id resolves through `chatgptNativeIdentity()` and its samples are
    // keyed `codex:openai:native` — mis-kinded exactly like the `chatgpt:` ones,
    // and invisible to a `LIKE 'chatgpt:%'` sweep. No other vendor writes that
    // key, so nothing else is caught by it.
    version: 25,
    up(db) {
      db.exec(`
        ALTER TABLE usage_window_sample ADD COLUMN window_minutes INTEGER;
        ALTER TABLE usage_window ADD COLUMN window_minutes INTEGER;

        DELETE FROM usage_window_sample
          WHERE account_key LIKE 'chatgpt:%' OR account_key = 'codex:openai:native';
        DELETE FROM usage_window
          WHERE account_key LIKE 'chatgpt:%' OR account_key = 'codex:openai:native';
      `)
    }
  },
  {
    // v26 — ADR-072: the usage hub's client state, and the other machines' rows.
    //
    // FOUR tables, and the split is the point.
    //
    // `usage_hub_config` holds the hub's URL, this device's name, and the Access
    // service token's id AND SECRET. The secret is here rather than in
    // `settings.json` or the vault for the reason `remote_config` gives two
    // hundred lines above: `config:save-settings` is reachable from a remote
    // client, so anything a settings file carries is remotely writable, and the
    // vault is plaintext JSON at mode 0600 (ADR-072 §6, amended). Single row,
    // `id = 1` by CHECK, like `remote_config` — there is one hub per machine.
    //
    // `cursor_rowid` is the high-water mark over `usage_event`'s hidden rowid.
    // Not `id` (a random uuid) and not `ts` (the reconciler backfills, so it goes
    // BACKWARDS): rowid is the only column that rises with every insert, and
    // pruning deletes the OLDEST rows so the maximum is never reused.
    //
    // The `remote_*` tables are the OTHER machines' rows, pulled and cached so
    // the combined view works offline. `remote_usage_bucket` and
    // `remote_usage_window` each mirror their local twin plus a `device_id`,
    // which joins the primary key — two machines legitimately hold the same
    // hour, account, model and origin, and merging them here would be the double
    // counting ADR-072 §2 exists to prevent. `remote_limits` is the exception: it
    // keeps the LATEST reading per account key and window kind across all
    // devices, so `device_id` is a column and not a key — it records which
    // machine saw it, and a newer reading from another machine replaces it.
    // `remote_device` is the machine list as `GET /v1/devices` answers it, which
    // is the only place a peer's NAME can come from (the hub knows it; a bucket
    // does not).
    //
    // No foreign keys to the local tables: a remote row is about an account this
    // machine may never have held credentials for.
    version: 26,
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS usage_hub_config (
          id            INTEGER PRIMARY KEY CHECK (id = 1),
          url           TEXT    NOT NULL DEFAULT '',
          device_name   TEXT    NOT NULL DEFAULT '',
          client_id     TEXT    NOT NULL DEFAULT '',
          client_secret TEXT,
          enabled       INTEGER NOT NULL DEFAULT 0,
          cursor_rowid  INTEGER NOT NULL DEFAULT 0,
          remote_rev    INTEGER NOT NULL DEFAULT 0,
          remote_window_rev INTEGER NOT NULL DEFAULT 0,
          remote_epoch  INTEGER,
          last_push_at  INTEGER,
          last_pull_at  INTEGER,
          last_error    TEXT,
          updated_at    INTEGER NOT NULL DEFAULT 0
        );

        CREATE TABLE IF NOT EXISTS remote_usage_bucket (
          device_id                 TEXT    NOT NULL,
          hour_utc                  INTEGER NOT NULL,
          account_key               TEXT    NOT NULL,
          billing_type              TEXT    NOT NULL,
          engine_id                 TEXT    NOT NULL,
          vendor_id                 TEXT    NOT NULL,
          model_id                  TEXT    NOT NULL,
          origin                    TEXT    NOT NULL,
          input_tokens              INTEGER NOT NULL DEFAULT 0,
          output_tokens             INTEGER NOT NULL DEFAULT 0,
          cache_write_tokens        INTEGER NOT NULL DEFAULT 0,
          cache_write_1h_tokens     INTEGER NOT NULL DEFAULT 0,
          cache_read_tokens         INTEGER NOT NULL DEFAULT 0,
          api_cost_usd              REAL    NOT NULL DEFAULT 0,
          billed_cost_usd           REAL    NOT NULL DEFAULT 0,
          unbilled_api_cost_usd     REAL    NOT NULL DEFAULT 0,
          unknown_api_cost_count    INTEGER NOT NULL DEFAULT 0,
          unknown_billed_cost_count INTEGER NOT NULL DEFAULT 0,
          request_count             INTEGER NOT NULL DEFAULT 0,
          source                    TEXT    NOT NULL DEFAULT 'rollup',
          rev                       INTEGER NOT NULL,
          PRIMARY KEY (device_id, hour_utc, account_key, billing_type,
                       engine_id, vendor_id, model_id, origin)
        );
        CREATE INDEX IF NOT EXISTS idx_remote_usage_bucket_hour
          ON remote_usage_bucket(hour_utc);
        CREATE INDEX IF NOT EXISTS idx_remote_usage_bucket_device
          ON remote_usage_bucket(device_id);

        CREATE TABLE IF NOT EXISTS remote_usage_window (
          device_id          TEXT    NOT NULL,
          account_key        TEXT    NOT NULL,
          window_kind        TEXT    NOT NULL,
          canonical_end      INTEGER NOT NULL,
          window_start       INTEGER NOT NULL,
          window_minutes     INTEGER,
          peak_percent       REAL    NOT NULL DEFAULT 0,
          api_cost_usd       REAL    NOT NULL DEFAULT 0,
          billed_cost_usd    REAL    NOT NULL DEFAULT 0,
          unknown_cost_count INTEGER NOT NULL DEFAULT 0,
          input_tokens       INTEGER NOT NULL DEFAULT 0,
          output_tokens      INTEGER NOT NULL DEFAULT 0,
          cache_write_tokens INTEGER NOT NULL DEFAULT 0,
          cache_read_tokens  INTEGER NOT NULL DEFAULT 0,
          sample_count       INTEGER NOT NULL DEFAULT 0,
          closed             INTEGER NOT NULL DEFAULT 0,
          updated_at         INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (device_id, account_key, window_kind, canonical_end)
        );
        CREATE INDEX IF NOT EXISTS idx_remote_usage_window_end
          ON remote_usage_window(canonical_end);

        CREATE TABLE IF NOT EXISTS remote_limits (
          account_key    TEXT    NOT NULL,
          window_kind    TEXT    NOT NULL,
          device_id      TEXT    NOT NULL,
          label_masked   TEXT,
          vendor_id      TEXT    NOT NULL,
          plan           TEXT,
          window_minutes INTEGER,
          used_percent   REAL    NOT NULL DEFAULT 0,
          resets_at      TEXT,
          observed_at    INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (account_key, window_kind)
        );

        CREATE TABLE IF NOT EXISTS remote_device (
          device_id    TEXT PRIMARY KEY,
          device_name  TEXT    NOT NULL DEFAULT '',
          os           TEXT    NOT NULL DEFAULT 'unknown',
          app_version  TEXT    NOT NULL DEFAULT 'unknown',
          last_push_at INTEGER NOT NULL DEFAULT 0,
          retired      INTEGER NOT NULL DEFAULT 0
        );
      `)
    }
  },
  {
    // v27 — S6: the hub's account names, and one re-evaluation of the ledger.
    //
    // `remote_account` is `GET /v1/accounts` cached, the fifth of the
    // `remote_*` tables and the only one that is not about a device: it is the
    // NAME behind an account key, which no bucket carries and which the limit
    // relay can only supply for an account that has a rate-limit meter. An API
    // key has none, so without this a key only another machine spends on could
    // be shown as nothing but its own last four characters.
    //
    // The cursor reset is ADR-072 §2's new rule applied to the history already
    // on disk (owner, 2026-09-22): attribution decides what is pushed, not the
    // instant sync was enabled, so the whole local ledger is re-read once under
    // that rule. It costs one pass over rows the hub already holds — ingest
    // deduplicates on `message_id` and counts them as duplicates — and on a
    // machine with ~60,000 rows, most of them `unknown`, the few thousand that
    // are attributed drain in two or three passes of 50 batches each.
    version: 27,
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS remote_account (
          account_key  TEXT PRIMARY KEY,
          vendor_id    TEXT NOT NULL,
          label_masked TEXT,
          last_seen_at INTEGER NOT NULL DEFAULT 0
        );

        UPDATE usage_hub_config SET cursor_rowid = 0;
      `)
    }
  },
  {
    // ADR-071 §7, amended 2026-10-01: a reading at 0% names no window. A plan
    // meter at 0% has not started its window, so its reset is provisional —
    // ChatGPT answers "a week from now" for an idle weekly limit, a different
    // instant on every reading — and every such reading had materialised a
    // window of its own. `peak_percent` only ever grows, so 0 is exactly "no
    // reading ever showed usage": the set the rule would never have created, and
    // judged without the samples retention may already have pruned.
    //
    // Only the LOCAL ledger. `remote_usage_window` is the hub's, and the hub's
    // own migration (claudeui-usage-hub `0005`) deletes them there and raises the
    // epoch, which truncates this cache on the next pull.
    version: 28,
    up(db) {
      db.exec(`DELETE FROM usage_window WHERE peak_percent = 0`)
    }
  },
  {
    // ADR-072 §4, amended 2026-10-01: the sixth `remote_*` table, the hub's
    // credits relay. A credits plan (a ChatGPT business workspace) reports no
    // rate window, so `remote_limits` — keyed by window kind — never held it and
    // another machine showed nothing for the account. One row per ACCOUNT, the
    // latest whichever machine saw it, like `remote_limits` but keyed without a
    // window. Each half is NULL as a whole when the reading did not carry it:
    // `credits_unlimited` for the credits, `allowance_used` for the allowance.
    // Cached like every other relayed fact, so the combined view still shows it
    // offline and straight after a restart (ADR-072 §3).
    version: 29,
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS remote_credits (
          account_key                 TEXT PRIMARY KEY,
          device_id                   TEXT NOT NULL,
          label_masked                TEXT,
          vendor_id                   TEXT NOT NULL,
          plan                        TEXT,
          credits_unlimited           INTEGER,
          credits_balance             TEXT,
          allowance_used              REAL,
          allowance_limit             REAL,
          allowance_remaining_percent REAL,
          allowance_resets_at         TEXT,
          observed_at                 INTEGER NOT NULL DEFAULT 0
        );
      `)
    }
  },
  {
    // Slice 1a (session tools): the held inbox. An item another session or an
    // agent sent to a session that could not take it now — idle with no wake, no
    // live session object, or the agent-turn budget spent — waits here, oldest
    // first, and is delivered ahead of the target's next turn. `target` is the
    // routing id (moved on a rekey); `sender_mode_class` is the sender's
    // permission class where it is known. `delivered_at` marks a row handed to
    // the engine; undelivered rows are the inbox.
    version: 30,
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS session_inbox (
          id                INTEGER PRIMARY KEY AUTOINCREMENT,
          target            TEXT    NOT NULL,
          origin            TEXT    NOT NULL,
          from_key          TEXT    NOT NULL,
          from_title        TEXT    NOT NULL,
          sender_mode_class TEXT,
          body              TEXT    NOT NULL,
          created_at        INTEGER NOT NULL,
          delivered_at      INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_session_inbox_target
          ON session_inbox (target, delivered_at);
      `)
    }
  },
  {
    // Slice 1b (session tools): short stable refs for sessions, and the
    // parent/child links between them. `session_id` is the engine's durable id
    // (null until the first status carries it), `routing_id` the live id the
    // sidebar and the engines address; after the rekey the two are equal. Both
    // are unique where present, so one session has one ref. A removed session
    // keeps its ref row with both ids cleared, because its links still name it.
    version: 31,
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS session_ref (
          ref        TEXT    PRIMARY KEY,
          engine     TEXT    NOT NULL,
          session_id TEXT,
          routing_id TEXT,
          created_at INTEGER NOT NULL
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_session_ref_session
          ON session_ref (engine, session_id) WHERE session_id IS NOT NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_session_ref_routing
          ON session_ref (routing_id) WHERE routing_id IS NOT NULL;
        CREATE TABLE IF NOT EXISTS session_link (
          child_ref   TEXT    PRIMARY KEY,
          parent_ref  TEXT    NOT NULL,
          kind        TEXT    NOT NULL,
          created_by  TEXT    NOT NULL,
          wake_parent INTEGER NOT NULL DEFAULT 0,
          state       TEXT    NOT NULL,
          created_at  INTEGER NOT NULL,
          updated_at  INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_session_link_parent
          ON session_link (parent_ref);
      `)
    }
  },
  {
    // Slice 1c (session tools): when a CLIENT first prompted the child. A session
    // another session's tool started may not start sessions itself until a client
    // has typed into it; that fact used to live in memory only, so a host restart
    // forgot it. Null = no client prompt yet. Existing rows (written before any tool
    // could create a link) stay null, which only matters for agent-created ones.
    version: 32,
    up(db) {
      db.exec(`ALTER TABLE session_link ADD COLUMN client_prompted_at INTEGER;`)
    }
  },
  {
    // Slice 1c-b (session tools): sessions an agent proposes for the user to start.
    // `placement` is the resolved start configuration as JSON (engine, model, effort,
    // permission_mode, cwd, worktree, relation), fixed at proposal time so a
    // click starts exactly what the card showed. `expires_at` is checked when a
    // proposal is read, never by a timer. `parent_ref` names the proposing session.
    version: 33,
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS session_proposal (
          id             TEXT    PRIMARY KEY,
          parent_ref     TEXT    NOT NULL,
          title          TEXT    NOT NULL,
          prompt         TEXT    NOT NULL,
          background     TEXT    NOT NULL,
          placement      TEXT    NOT NULL,
          state          TEXT    NOT NULL,
          created_at     INTEGER NOT NULL,
          expires_at     INTEGER NOT NULL,
          started_ref    TEXT,
          dismiss_reason TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_session_proposal_parent
          ON session_proposal (parent_ref, state);
      `)
    }
  },
  {
    // Slice 5 (session tools): grouping. A link always records where a session came
    // from; `grouped` says whether the sidebar shows it as part of the origin's group.
    // Until now every link was nested under its origin, so existing rows are grouped.
    // The `detached` state (the user taking a session out from under its origin) is
    // retired: it was a grouping choice, not a lifecycle state, so those rows become
    // ungrouped and take the lifecycle state their session is in (`live` while a
    // session still answers to the ref, otherwise `ended`). `wake_parent` stays in
    // the table, unused.
    version: 34,
    up(db) {
      db.exec(`
        ALTER TABLE session_link ADD COLUMN grouped INTEGER NOT NULL DEFAULT 1;
        UPDATE session_link
           SET grouped = 0,
               state = CASE WHEN EXISTS (
                         SELECT 1 FROM session_ref r
                          WHERE r.ref = session_link.child_ref
                            AND (r.session_id IS NOT NULL OR r.routing_id IS NOT NULL)
                       ) THEN 'live' ELSE 'ended' END
         WHERE state = 'detached';
      `)
    }
  },
  {
    // ADR-105 (B-1): the X-Agent ledger. One row per dispatch target — the harness
    // session that stays on disk (hidden from the sidebar) so a target outlives its
    // parent's restart: `id` is its ClaudeUI ref (`s-xxxxxx`, minted beside
    // `session_ref`), `harness_ref` the engine's own session id, `parent_session_id`
    // the dispatching session's durable id (moved by `SessionManager.rekey`). No cost
    // columns: spend stays in `usage_event` (origin `dispatch`, session_id =
    // harness_ref). `session_ledger` is the orchestrator branch's table, hence the name.
    version: 35,
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS dispatch_target (
          id TEXT PRIMARY KEY,
          engine TEXT NOT NULL,
          harness_ref TEXT NOT NULL,
          parent_session_id TEXT NOT NULL,
          parent_engine TEXT NOT NULL,
          parent_tool_use_id TEXT,
          cwd TEXT NOT NULL,
          model TEXT NOT NULL,
          launch_mode TEXT NOT NULL,
          account_key TEXT,
          codex_account_id TEXT,
          caller_restriction TEXT,
          name TEXT,
          description TEXT,
          state TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          last_active_at INTEGER NOT NULL
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_dispatch_target_harness
          ON dispatch_target (engine, harness_ref);
        CREATE INDEX IF NOT EXISTS idx_dispatch_target_parent
          ON dispatch_target (parent_session_id);
      `)
    }
  },
  {
    // The X-Agent report store (ADR-105 §3, slice B-3a): how each run of an X-Agent ended, one
    // row per run, keyed by the target's ledger id and the run's number (1-based, per target).
    // `tool_use_id` is the dispatch_agent call that launched or continued that run (the card the
    // outcome belongs to). `status`: `delivered` (the agent called `hand_back`), `withheld` (it
    // ended without one), `fallback` (a target without the tool; `report` is its last message),
    // `stopped`, `failed`, `timeout`; `report` is set for delivered and fallback only, as
    // received: the sanitiser runs at render and delivery time. `delivered_at` stays null until
    // the result reaches the parent (v37's `report_run` carries a held one's run).
    // `dispatch_target.hand_back` says the target was started with the tool (0 = a row from before it
    // existed: its final message is the report).
    version: 36,
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS dispatch_report (
          target_id TEXT NOT NULL,
          run INTEGER NOT NULL,
          tool_use_id TEXT,
          status TEXT NOT NULL,
          report TEXT,
          created_at INTEGER NOT NULL,
          delivered_at INTEGER,
          PRIMARY KEY (target_id, run)
        );
        ALTER TABLE dispatch_target ADD COLUMN hand_back INTEGER NOT NULL DEFAULT 0;
      `)
    }
  },
  {
    // Slice B-3b: the run an X-Agent result in the held inbox reports (origin `dispatch-result`),
    // so the flush that finally delivers it stamps exactly that run's `dispatch_report` row.
    // NULL for every other item and for an interrupted-at-quit notice (no run ended).
    version: 37,
    up(db) {
      db.exec('ALTER TABLE session_inbox ADD COLUMN report_run INTEGER')
    }
  },
  {
    // Slice B-3c: the words the review put above a report (ADR-105 §3). `dispatch_report.warning`
    // is the SECURITY WARNING of a `flagged` report, or the "could not be reviewed" note of a
    // `delivered` one; NULL when the report was not reviewed or passed. `status` gains `flagged`
    // (a TEXT column: no schema change for the value).
    version: 38,
    up(db) {
      db.exec('ALTER TABLE dispatch_report ADD COLUMN warning TEXT')
    }
  },
  {
    // ADR-105 §5: which ClaudeUI instance runs a `running` target. Two
    // instances can share one operational.db (a dev or verifier build beside the packaged app,
    // `claudeui-server` beside the desktop); the boot pass interrupts a `running` row only when its
    // owner (pid + a per-boot id) is gone. Set while the row is `running`, NULL otherwise and on every
    // row written before this version (those keep the old rule: a `running` row at boot is interrupted).
    version: 39,
    up(db) {
      db.exec(`
        ALTER TABLE dispatch_target ADD COLUMN owner_pid INTEGER;
        ALTER TABLE dispatch_target ADD COLUMN owner_boot TEXT;
      `)
    }
  },
  {
    // `dispatch_agent` takes a `workdir` (a git worktree, say): `dispatch_target.cwd` is where the target
    // RUNS, and `parent_cwd` the dispatching session's own directory, which its rules and the judge's
    // scope still come from. NULL on every row written before this version, and read as "the same as
    // `cwd`": until then a target always ran in its parent's directory.
    version: 40,
    up(db) {
      db.exec('ALTER TABLE dispatch_target ADD COLUMN parent_cwd TEXT')
    }
  },
  {
    // The Codex engine was removed. Its sessions can no longer be opened or driven, so every
    // row that points at one is settled the way a session delete settles it (session-links
    // `onSessionRemoved`, `deleteSessionMeta`, `deleteSessionInbox`, `clearSessionRefIds`):
    //   - `session_meta` and the inbox rows aimed at them go;
    //   - their `session_ref` rows stay with both ids cleared (links still name them, and a
    //     card keeps rendering them as Codex history), and the `live`/`starting` links through
    //     them end (an own link that never started fails);
    //   - a pending proposal that would start a Codex session is dismissed;
    //   - a Codex X-Agent (or one with a Codex parent) that is not `stopped` is stopped, so no
    //     message ever reaches a launch path that has no Codex branch;
    //   - the Codex-only tables lose their ROWS.
    // Tables and columns stay (`codex_session_overrides`, `codex_forks`,
    // `dispatch_target.codex_account_id`): another build may share this file (a dev build beside
    // the packaged app, `claudeui-server` beside the desktop) and still names them. Usage,
    // dispatched-usage, audit and report history is history and is not touched.
    version: 41,
    up(db) {
      const now = Date.now()
      const exists = (table: string): boolean =>
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !==
        undefined

      if (exists('session_inbox')) {
        db.exec(`
          DELETE FROM session_inbox
           WHERE target IN (SELECT session_id FROM session_meta WHERE engine_id = 'codex')
              OR target IN (SELECT routing_id FROM session_ref
                             WHERE engine = 'codex' AND routing_id IS NOT NULL);
        `)
      }
      if (exists('session_ref') && exists('session_link')) {
        db.prepare(
          `UPDATE session_link
              SET state = CASE WHEN state = 'starting' THEN 'failed' ELSE 'ended' END,
                  updated_at = ?
            WHERE child_ref IN (SELECT ref FROM session_ref WHERE engine = 'codex')
              AND state NOT IN ('ended', 'failed')`
        ).run(now)
        db.prepare(
          `UPDATE session_link SET state = 'ended', updated_at = ?
            WHERE parent_ref IN (SELECT ref FROM session_ref WHERE engine = 'codex')
              AND state IN ('live', 'starting')`
        ).run(now)
        db.exec(
          "UPDATE session_ref SET session_id = NULL, routing_id = NULL WHERE engine = 'codex'"
        )
      }
      if (exists('session_proposal')) {
        const pending = db
          .prepare("SELECT id, placement FROM session_proposal WHERE state = 'pending'")
          .all() as Array<{ id: string; placement: string }>
        for (const row of pending) {
          let engine: unknown
          try {
            engine = (JSON.parse(row.placement) as { engine?: unknown } | null)?.engine
          } catch {
            continue
          }
          if (engine !== 'codex') continue
          db.prepare(
            "UPDATE session_proposal SET state = 'dismissed', dismiss_reason = 'engine-removed' WHERE id = ?"
          ).run(row.id)
        }
      }
      if (exists('dispatch_target')) {
        db.exec(`
          UPDATE dispatch_target
             SET state = 'stopped', owner_pid = NULL, owner_boot = NULL
           WHERE (engine = 'codex' OR parent_engine = 'codex') AND state <> 'stopped';
        `)
      }
      db.exec("DELETE FROM session_meta WHERE engine_id = 'codex'")
      for (const table of ['codex_session_overrides', 'codex_forks']) {
        if (exists(table)) db.exec(`DELETE FROM ${table}`)
      }
    }
  },
  {
    // ClaudeUI-hosted image/video generation: one row per background job (`media-job-ledger.ts`).
    // `session_id` is the durable id of the session that asked (it follows `SessionManager.rekey`);
    // `owner_pid`/`owner_boot` name the instance running a `queued`/`running` job, as `dispatch_target`
    // does, so the boot pass interrupts only the jobs of an owner that is gone. `path` is where the file
    // was saved (provisional until the job ends), `blob_hash` the image's blob id for a cold load.
    version: 42,
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS media_job (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          cwd TEXT NOT NULL,
          tool_use_id TEXT,
          kind TEXT NOT NULL,
          status TEXT NOT NULL,
          model_ref TEXT NOT NULL,
          model_label TEXT NOT NULL,
          source TEXT NOT NULL,
          path TEXT NOT NULL,
          mime TEXT,
          bytes INTEGER,
          blob_hash TEXT,
          provider_job_id TEXT,
          error TEXT,
          created_at INTEGER NOT NULL,
          started_at INTEGER,
          ended_at INTEGER,
          cost_usd REAL,
          usage_json TEXT,
          owner_pid INTEGER,
          owner_boot TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_media_job_session ON media_job (session_id);
        CREATE INDEX IF NOT EXISTS idx_media_job_status ON media_job (status);
      `)
    }
  },
  {
    // The reasoning level a session last ran on, as ClaudeUI applied it, so a reopened session
    // gets it back: Antigravity cannot say (a load answers agy's default level, and agy keeps no
    // selection between runs). Engine-neutral and nullable: a row no engine wrote a level for has
    // none. Written by `setSessionEffort` alone, never by a client's registry save.
    version: 43,
    up(db) {
      const columns = db.prepare('PRAGMA table_info(session_meta)').all() as Array<{
        name: string
      }>
      if (!columns.some((column) => column.name === 'effort')) {
        db.exec('ALTER TABLE session_meta ADD COLUMN effort TEXT')
      }
    }
  },
  {
    // agy keys its stored MCP servers and history by conversation, not by ClaudeUI routing id.
    version: 44,
    up(db) {
      db.exec(`CREATE TABLE IF NOT EXISTS agy_conversation_meta (
        conversation_id TEXT PRIMARY KEY NOT NULL,
        mcp_names TEXT NOT NULL DEFAULT '[]' CHECK (json_type(mcp_names) = 'array'),
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        thought_tokens INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      )`)
    }
  },
  {
    // Names only, fixed at the first session/new: agy resurrects stored servers on resume.
    version: 45,
    up(db) {
      const columns = db.prepare('PRAGMA table_info(dispatch_target)').all() as { name: string }[]
      if (columns.length && !columns.some((c) => c.name === 'agy_mcp_names'))
        db.exec('ALTER TABLE dispatch_target ADD COLUMN agy_mcp_names TEXT')
    }
  },
  {
    // ADR-116: the reasoning effort `dispatch_agent` was asked for, fixed at creation and re-applied
    // (clamped to the model) at every spawn and resume. NULL: the engine's starting effort for the model.
    version: 46,
    up(db) {
      const columns = db.prepare('PRAGMA table_info(dispatch_target)').all() as { name: string }[]
      if (columns.length && !columns.some((c) => c.name === 'effort'))
        db.exec('ALTER TABLE dispatch_target ADD COLUMN effort TEXT')
    }
  }
]

/**
 * Apply all migrations above the DB's current `user_version`, in version order,
 * bumping `user_version` after each. Re-running is a no-op once the DB is at the
 * latest version. Pure in `(db, migrations)` — exported so the version guard can
 * be tested directly against a controlled migration list.
 */
export function runMigrations(db: Db, migrations: Migration[] = MIGRATIONS): void {
  // user_version is an integer stored in the SQLite header (no table needed).
  const currentVersion = (db.pragma('user_version', { simple: true }) as number | null) ?? 0

  // Downgrade guard: an OLDER binary opening a DB that a NEWER build already
  // migrated forward sees a user_version above everything it knows about. Do NOT
  // run or rewind anything — warn and proceed read-forward. SQLite tolerates
  // unknown extra tables/columns, so most reads still work; forcing a rewind (or
  // throwing) would brick the app for a user who merely downgraded.
  const latestVersion = migrations.reduce((max, m) => Math.max(max, m.version), 0)
  if (currentVersion > latestVersion) {
    logger.warn(
      'DB',
      `operational.db user_version ${currentVersion} is newer than this build supports ` +
        `(max ${latestVersion}); it was likely created by a newer ClaudeUI. Proceeding ` +
        `without migrating — schema mismatches may cause errors.`
    )
    return
  }

  const pending = migrations
    .filter((m) => m.version > currentVersion)
    .sort((a, b) => a.version - b.version)
  if (pending.length === 0) return

  // Each migration's `up` + its user_version bump run inside ONE transaction so a
  // mid-migration failure (e.g. a future ALTER TABLE that half-applies) rolls
  // back BOTH the partial DDL and the version bump. The DB then reopens at the
  // last good version and retries, instead of being left at a half-applied
  // schema that is permanently unopenable. SQLite DDL and `PRAGMA user_version`
  // are both transactional (rolled back on ROLLBACK). Manual BEGIN/COMMIT (not
  // db.transaction()) matches the existing bulk-write pattern in this file and
  // the node:sqlite test stub, which does not implement db.transaction().
  for (const migration of pending) {
    db.prepare('BEGIN').run()
    try {
      migration.up(db)
      db.pragma(`user_version = ${migration.version}`)
      db.prepare('COMMIT').run()
    } catch (err) {
      db.prepare('ROLLBACK').run()
      throw err
    }
  }
}

// ---------------------------------------------------------------------------
// Singleton
// ---------------------------------------------------------------------------

let _db: Db | null = null
/** Periodic audit-retention sweep (ADR-054 decision 5); cleared by {@link closeDb}. */
let _auditPruneTimer: ReturnType<typeof setInterval> | null = null

// Let the driver seam see whether a handle is live, so `setSqliteDriver` can
// refuse an engine swap under an open DB. A function reference rather than an
// import back into this module, so the two files stay acyclic.
setDbOpenProbe(() => _db !== null)

/**
 * Open (or return the cached) operational DB.
 * Creates ~/.claude/ui/ if it doesn't exist.
 * Sets WAL mode + foreign keys, then runs any pending migrations.
 */
function getDb(): Db {
  if (_db) return _db

  if (!fs.existsSync(CONFIG_DIR)) {
    fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 })
  }

  const db = getSqliteDriver().open(DB_PATH)
  db.pragma('journal_mode = WAL')
  db.pragma('foreign_keys = ON')

  runMigrations(db)

  // Publish the singleton BEFORE pruning so pruneUsageTables()'s own getDb()
  // resolves to this instance (no re-open / recursion).
  _db = db

  // Bounded periodic prune (M-DB3): once per process open, off the hot insert
  // path. Best-effort — a prune failure must never prevent the DB from opening.
  try {
    pruneUsageTables()
  } catch (err) {
    logger.warn('DB', `usage-table prune on open failed (non-fatal): ${err}`)
  }

  // Audit retention (ADR-054 decision 5), same shape and the same best-effort
  // contract. Unlike the usage tables this one ALSO gets a timer: a desktop app
  // can stay open for weeks, and a retention window that only advances when the
  // process restarts is not a retention window.
  //
  // `unref()` so the interval can never hold the process (or a test runner)
  // alive by itself — this is housekeeping, not work anyone waits on.
  try {
    pruneAuditLog()
  } catch (err) {
    logger.warn('DB', `audit-log prune on open failed (non-fatal): ${err}`)
  }
  if (!_auditPruneTimer) {
    _auditPruneTimer = setInterval(() => {
      try {
        pruneAuditLog()
      } catch (err) {
        logger.warn('DB', `periodic audit-log prune failed (non-fatal): ${err}`)
      }
    }, AUDIT_PRUNE_INTERVAL_MS)
    _auditPruneTimer.unref?.()
  }

  return _db
}

/**
 * Close the DB and reset the singleton. Primarily for test teardown.
 */
export function closeDb(): void {
  // Before the handle goes: a surviving timer would call getDb() on a closed
  // singleton and silently re-open the file every 24 h (and, in tests, keep a
  // handle on a DB the next case expects to be fresh).
  if (_auditPruneTimer) {
    clearInterval(_auditPruneTimer)
    _auditPruneTimer = null
  }
  if (_db) {
    _db.close()
    _db = null
  }
}

// ---------------------------------------------------------------------------
// Row ↔ SessionMeta mapping
// ---------------------------------------------------------------------------

interface SessionMetaRow {
  session_id: string
  engine_id: string
  vendor_id: string | null
  model_id: string | null
  /** v43; absent only on a row read before the migration ran. */
  effort?: string | null
  updated_at: number
}

/**
 * The row as a {@link SessionMeta}, or undefined for an engine this build does not
 * ship (a `codex` row an older build sharing the file wrote after v41, or a newer
 * build's engine): such a row is filtered, never coerced into a Claude session.
 */
function rowToMeta(row: SessionMetaRow): SessionMeta | undefined {
  if (!isEngineId(row.engine_id)) return undefined
  const engineId = row.engine_id
  const effort = row.effort ? { effort: row.effort } : {}
  if (row.model_id != null) {
    return {
      engineId,
      model: {
        engineId,
        // Legacy-row hydration fallback: rows written before vendor_id tracking
        // have no persisted vendor, so fall back to the engine's historical default.
        vendorId: row.vendor_id ?? engineMeta(engineId).defaultVendorId,
        modelId: row.model_id
      },
      ...effort
    }
  }
  return { engineId, ...effort }
}

// ---------------------------------------------------------------------------
// Repository API
// ---------------------------------------------------------------------------

/**
 * Retrieve session metadata for a single session ID.
 * Returns undefined if no entry exists.
 */
export function getSessionMeta(sessionId: string): SessionMeta | undefined {
  const db = getDb()
  const row = db.prepare('SELECT * FROM session_meta WHERE session_id = ?').get(sessionId) as
    SessionMetaRow | undefined
  return row ? rowToMeta(row) : undefined
}

/**
 * Insert or replace session metadata for a session ID.
 *
 * The engine and the model are REPLACED — the caller that writes them always
 * knows the whole answer. The two context columns (v24) belong to the removed
 * Codex engine's meter: they stay in the schema, are never written, and an
 * existing reading is left where it is.
 */
export function setSessionMeta(sessionId: string, meta: SessionMeta): void {
  const db = getDb()
  db.prepare(
    `INSERT INTO session_meta
       (session_id, engine_id, vendor_id, model_id, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(session_id) DO UPDATE SET
       engine_id  = excluded.engine_id,
       vendor_id  = excluded.vendor_id,
       model_id   = excluded.model_id,
       updated_at = excluded.updated_at`
  ).run(
    sessionId,
    meta.engineId,
    meta.model?.vendorId ?? null,
    meta.model?.modelId ?? null,
    Date.now()
  )
}

/**
 * Record the reasoning level a session runs on (null: its model takes none), under its routing
 * id. Only the level changes on an existing row; a session with no row yet gets one naming
 * `engineId` and no model (the registry save that follows fills the model in, and leaves the
 * level alone).
 */
export function setSessionEffort(
  sessionId: string,
  engineId: EngineId,
  effort: string | null
): void {
  const db = getDb()
  db.prepare(
    `INSERT INTO session_meta (session_id, engine_id, effort, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(session_id) DO UPDATE SET
       effort     = excluded.effort,
       updated_at = excluded.updated_at`
  ).run(sessionId, engineId, effort, Date.now())
}

/**
 * Delete session metadata for a session ID (no-op if absent).
 */
export function deleteSessionMeta(sessionId: string): void {
  const db = getDb()
  db.prepare('DELETE FROM session_meta WHERE session_id = ?').run(sessionId)
  // A held inbox belongs to the session as much as its engine row does.
  deleteSessionInbox(sessionId, db)
}

// ---------------------------------------------------------------------------
// Antigravity conversation metadata (v44). Only interactive sessions write these rows.
// ---------------------------------------------------------------------------

export interface AgyConversationMeta {
  mcpNames: string[]
  totals: AgyTokenTotals
}

/** Older and TUI conversations have no row; we cannot know which servers agy stored for them. */
export function getAgyConversationMeta(
  id: string,
  db: Db = getDb()
): AgyConversationMeta | undefined {
  const row = db
    .prepare(
      `SELECT mcp_names, input_tokens AS input, output_tokens AS output,
    cache_read_tokens AS cacheRead, cache_write_tokens AS cacheWrite, thought_tokens AS thought
    FROM agy_conversation_meta WHERE conversation_id = ?`
    )
    .get(id) as (AgyTokenTotals & { mcp_names: string }) | undefined
  if (!row) return undefined
  const { mcp_names, ...totals } = row
  const mcpNames: unknown = JSON.parse(mcp_names)
  // Malformed is not absent: dropping stored names could make an ambiguous MCP allow resolve.
  if (!Array.isArray(mcpNames) || !mcpNames.every((n) => typeof n === 'string')) {
    throw new Error('Invalid stored Antigravity MCP names')
  }
  return { mcpNames, totals }
}

/** Atomic union: two hosts resuming one conversation never overwrite each other's names. */
export function unionAgyMcpNames(id: string, names: readonly string[], db: Db = getDb()): void {
  db.prepare(
    `INSERT INTO agy_conversation_meta (conversation_id, mcp_names, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(conversation_id) DO UPDATE SET mcp_names = (
      SELECT json_group_array(value) FROM (
        SELECT value FROM json_each(agy_conversation_meta.mcp_names)
        UNION SELECT value FROM json_each(excluded.mcp_names)
      )
    ), updated_at = excluded.updated_at`
  ).run(id, JSON.stringify([...new Set(names)]), Date.now())
}

/** One prompt answer's usage (excluding children), not the live session's running sum. */
export function incrementAgyTokenTotals(id: string, delta: AgyTokenTotals, db: Db = getDb()): void {
  db.prepare(
    `INSERT INTO agy_conversation_meta (conversation_id, input_tokens, output_tokens,
    cache_read_tokens, cache_write_tokens, thought_tokens, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(conversation_id) DO UPDATE SET
      input_tokens = input_tokens + excluded.input_tokens,
      output_tokens = output_tokens + excluded.output_tokens,
      cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
      cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens,
      thought_tokens = thought_tokens + excluded.thought_tokens,
      updated_at = excluded.updated_at`
  ).run(id, delta.input, delta.output, delta.cacheRead, delta.cacheWrite, delta.thought, Date.now())
}

export function deleteAgyConversationMeta(id: string, db: Db = getDb()): void {
  db.prepare('DELETE FROM agy_conversation_meta WHERE conversation_id = ?').run(id)
}

// ---------------------------------------------------------------------------
// Held inbox (slice 1a)
// ---------------------------------------------------------------------------

/** One item held for a session's next turn. */
export interface InboxItem {
  id: number
  target: string
  origin: 'session-message' | 'agent-note' | 'dispatch-result'
  fromKey: string
  fromTitle: string
  senderModeClass: 'bypass' | 'prompting' | null
  body: string
  /** The `dispatch_report` run a held X-Agent result stands for (its row is stamped when it goes out). */
  reportRun: number | null
  createdAt: number
  deliveredAt: number | null
}

interface InboxRow {
  id: number
  target: string
  origin: string
  from_key: string
  from_title: string
  sender_mode_class: string | null
  body: string
  report_run: number | null
  created_at: number
  delivered_at: number | null
}

function inboxItem(row: InboxRow): InboxItem {
  return {
    id: row.id,
    target: row.target,
    origin:
      row.origin === 'agent-note' || row.origin === 'dispatch-result'
        ? row.origin
        : 'session-message',
    fromKey: row.from_key,
    fromTitle: row.from_title,
    senderModeClass:
      row.sender_mode_class === 'bypass' || row.sender_mode_class === 'prompting'
        ? row.sender_mode_class
        : null,
    body: row.body,
    reportRun:
      row.report_run === null || row.report_run === undefined ? null : Number(row.report_run),
    createdAt: Number(row.created_at),
    deliveredAt: row.delivered_at === null ? null : Number(row.delivered_at)
  }
}

/** Hold an item for `target`'s next turn. Returns the row id. */
export function addInboxItem(
  item: Omit<InboxItem, 'id' | 'deliveredAt' | 'createdAt' | 'reportRun'> & {
    createdAt?: number
    reportRun?: number | null
  },
  db: Db = getDb()
): number {
  const info = db
    .prepare(
      `INSERT INTO session_inbox
         (target, origin, from_key, from_title, sender_mode_class, body, report_run, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      item.target,
      item.origin,
      item.fromKey,
      item.fromTitle,
      item.senderModeClass,
      item.body,
      item.reportRun ?? null,
      item.createdAt ?? Date.now()
    )
  return Number(info.lastInsertRowid)
}

/** Undelivered items for `target`, oldest first. */
export function heldInboxItems(target: string, db: Db = getDb()): InboxItem[] {
  const rows = db
    .prepare('SELECT * FROM session_inbox WHERE target = ? AND delivered_at IS NULL ORDER BY id')
    .all(target) as InboxRow[]
  return rows.map(inboxItem)
}

export function heldInboxCount(target: string, db: Db = getDb()): number {
  const row = db
    .prepare('SELECT COUNT(*) AS n FROM session_inbox WHERE target = ? AND delivered_at IS NULL')
    .get(target) as { n: number }
  return Number(row.n)
}

/** Mark one held item as handed to the engine. */
export function markInboxDelivered(id: number, now = Date.now(), db: Db = getDb()): void {
  db.prepare('UPDATE session_inbox SET delivered_at = ? WHERE id = ?').run(now, id)
}

/**
 * Re-key a session's inbox (rows, held and delivered) to its post-rekey id.
 * `SessionManager.rekey` calls it beside {@link moveSessionMeta}.
 */
export function moveSessionInbox(oldId: string, newId: string, db: Db = getDb()): void {
  if (oldId === newId) return
  db.prepare('UPDATE session_inbox SET target = ? WHERE target = ?').run(newId, oldId)
}

/** Drop every row for `target` (the session was deleted). */
export function deleteSessionInbox(target: string, db: Db = getDb()): void {
  db.prepare('DELETE FROM session_inbox WHERE target = ?').run(target)
}

// ---------------------------------------------------------------------------
// Session refs and links (slice 1b)
// ---------------------------------------------------------------------------

/** One session's ref and the ids it is currently known by. */
export interface SessionRefRow {
  ref: string
  engine: EngineId
  /** The engine's durable session id; null until a status carries it. */
  sessionId: string | null
  /** The live routing id; after the rekey it equals {@link sessionId}. */
  routingId: string | null
  createdAt: number
}

interface SessionRefDbRow {
  ref: string
  engine: string
  session_id: string | null
  routing_id: string | null
  created_at: number
}

function sessionRefRow(row: SessionRefDbRow): SessionRefRow {
  return {
    ref: row.ref,
    engine: row.engine as EngineId,
    sessionId: row.session_id,
    routingId: row.routing_id,
    createdAt: Number(row.created_at)
  }
}

/** Insert a ref row. Returns false when the ref (or one of the ids) is taken. */
export function insertSessionRef(
  row: Omit<SessionRefRow, 'createdAt'> & { createdAt?: number },
  db: Db = getDb()
): boolean {
  const info = db
    .prepare(
      `INSERT OR IGNORE INTO session_ref (ref, engine, session_id, routing_id, created_at)
       VALUES (?, ?, ?, ?, ?)`
    )
    .run(row.ref, row.engine, row.sessionId, row.routingId, row.createdAt ?? Date.now())
  return Number(info.changes) > 0
}

export function getSessionRef(ref: string, db: Db = getDb()): SessionRefRow | undefined {
  const row = db.prepare('SELECT * FROM session_ref WHERE ref = ?').get(ref) as
    SessionRefDbRow | undefined
  return row ? sessionRefRow(row) : undefined
}

/** The ref row a live routing id or a durable session id belongs to (the routing id wins a tie). */
export function findSessionRef(id: string, db: Db = getDb()): SessionRefRow | undefined {
  const row = db
    .prepare(
      `SELECT * FROM session_ref WHERE routing_id = ? OR session_id = ?
       ORDER BY (routing_id = ?) DESC LIMIT 1`
    )
    .get(id, id, id) as SessionRefDbRow | undefined
  return row ? sessionRefRow(row) : undefined
}

/** Record the ids a session is now known by; an omitted key keeps its value. */
export function setSessionRefIds(
  ref: string,
  ids: { sessionId?: string | null; routingId?: string | null },
  db: Db = getDb()
): void {
  db.prepare(
    `UPDATE session_ref
        SET session_id = CASE WHEN ? THEN ? ELSE session_id END,
            routing_id = CASE WHEN ? THEN ? ELSE routing_id END
      WHERE ref = ?`
  ).run(
    ids.sessionId !== undefined ? 1 : 0,
    ids.sessionId ?? null,
    ids.routingId !== undefined ? 1 : 0,
    ids.routingId ?? null,
    ref
  )
}

/**
 * A session's routing id changed (`SessionManager.rekey`): after the rekey the
 * routing id IS the engine's session id, so both columns take the new id.
 *
 * A ref may already be bound to the new id — one assigned to the durable id of a
 * session that was then resumed under a fresh routing id. There is one ref per
 * session, so the two rows merge into the older binding: links that named the
 * newcomer are pointed at it. A no-op when `oldId` has no row.
 */
export function moveSessionRef(oldId: string, newId: string, db: Db = getDb()): void {
  if (oldId === newId) return
  const moving = findSessionRef(oldId, db)
  if (!moving) return
  const existing = db
    .prepare(
      `SELECT * FROM session_ref WHERE ref <> ?
         AND ((engine = ? AND session_id = ?) OR routing_id = ?) LIMIT 1`
    )
    .get(moving.ref, moving.engine, newId, newId) as SessionRefDbRow | undefined
  if (!existing) {
    setSessionRefIds(moving.ref, { sessionId: newId, routingId: newId }, db)
    return
  }
  // OR IGNORE: a link already recorded for the surviving ref wins; the leftover is dropped.
  db.prepare('UPDATE OR IGNORE session_link SET child_ref = ? WHERE child_ref = ?').run(
    existing.ref,
    moving.ref
  )
  db.prepare('DELETE FROM session_link WHERE child_ref = ?').run(moving.ref)
  db.prepare('UPDATE session_link SET parent_ref = ? WHERE parent_ref = ?').run(
    existing.ref,
    moving.ref
  )
  db.prepare('DELETE FROM session_ref WHERE ref = ?').run(moving.ref)
  setSessionRefIds(existing.ref, { sessionId: newId, routingId: newId }, db)
}

/** A session was deleted: its ref stays (links name it) but no id resolves to it any more. */
export function clearSessionRefIds(id: string, db: Db = getDb()): string | undefined {
  const row = findSessionRef(id, db)
  if (!row) return undefined
  setSessionRefIds(row.ref, { sessionId: null, routingId: null }, db)
  return row.ref
}

export function allSessionRefs(db: Db = getDb()): SessionRefRow[] {
  return (db.prepare('SELECT * FROM session_ref').all() as SessionRefDbRow[]).map(sessionRefRow)
}

export type SessionLinkRowState = 'starting' | 'live' | 'ended' | 'failed'

/** One link from a session to the session that started it, keyed by the started session's ref. */
export interface SessionLinkRow {
  childRef: string
  parentRef: string
  kind: 'started' | 'handoff'
  createdBy: 'agent' | 'user'
  /** Part of the origin's group in the sidebar (see `groupHeadRef`). */
  grouped: boolean
  state: SessionLinkRowState
  createdAt: number
  updatedAt: number
  /** When a client first prompted the child; null until one has. */
  clientPromptedAt: number | null
}

interface SessionLinkDbRow {
  child_ref: string
  parent_ref: string
  kind: string
  created_by: string
  grouped: number
  state: string
  created_at: number
  updated_at: number
  client_prompted_at: number | null
}

function sessionLinkRow(row: SessionLinkDbRow): SessionLinkRow {
  return {
    childRef: row.child_ref,
    parentRef: row.parent_ref,
    kind: row.kind === 'handoff' ? 'handoff' : 'started',
    createdBy: row.created_by === 'user' ? 'user' : 'agent',
    grouped: Number(row.grouped) === 1,
    state: row.state as SessionLinkRowState,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    clientPromptedAt: row.client_prompted_at == null ? null : Number(row.client_prompted_at)
  }
}

/** Record (or replace) the child's link. A session has at most one parent. */
export function upsertSessionLink(
  link: Omit<SessionLinkRow, 'createdAt' | 'updatedAt' | 'clientPromptedAt'> & { now?: number },
  db: Db = getDb()
): void {
  const now = link.now ?? Date.now()
  db.prepare(
    `INSERT INTO session_link
       (child_ref, parent_ref, kind, created_by, grouped, state, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(child_ref) DO UPDATE SET
       parent_ref = excluded.parent_ref, kind = excluded.kind,
       created_by = excluded.created_by, grouped = excluded.grouped,
       state = excluded.state, updated_at = excluded.updated_at`
  ).run(
    link.childRef,
    link.parentRef,
    link.kind,
    link.createdBy,
    link.grouped ? 1 : 0,
    link.state,
    now,
    now
  )
}

export function getSessionLink(childRef: string, db: Db = getDb()): SessionLinkRow | undefined {
  const row = db.prepare('SELECT * FROM session_link WHERE child_ref = ?').get(childRef) as
    SessionLinkDbRow | undefined
  return row ? sessionLinkRow(row) : undefined
}

export function sessionLinksByParent(parentRef: string, db: Db = getDb()): SessionLinkRow[] {
  return (
    db
      .prepare('SELECT * FROM session_link WHERE parent_ref = ? ORDER BY created_at, child_ref')
      .all(parentRef) as SessionLinkDbRow[]
  ).map(sessionLinkRow)
}

export function allSessionLinks(db: Db = getDb()): SessionLinkRow[] {
  return (
    db
      .prepare('SELECT * FROM session_link ORDER BY created_at, child_ref')
      .all() as SessionLinkDbRow[]
  ).map(sessionLinkRow)
}

/** Group or ungroup a link. Returns false when there is no such link or it is already there. */
export function setSessionLinkGrouped(
  childRef: string,
  grouped: boolean,
  now = Date.now(),
  db: Db = getDb()
): boolean {
  const info = db
    .prepare(
      'UPDATE session_link SET grouped = ?, updated_at = ? WHERE child_ref = ? AND grouped <> ?'
    )
    .run(grouped ? 1 : 0, now, childRef, grouped ? 1 : 0)
  return Number(info.changes) > 0
}

/**
 * A client prompt reached the session known by `id` (its routing or durable id):
 * if it is the child of a link and no client had prompted it yet, record when.
 * One statement, so the prompt path pays one indexed lookup and nothing for a
 * session with no link. Returns whether a link was marked.
 */
export function markSessionLinkClientPrompted(
  id: string,
  now = Date.now(),
  db: Db = getDb()
): boolean {
  const info = db
    .prepare(
      `UPDATE session_link SET client_prompted_at = ?
         WHERE client_prompted_at IS NULL
           AND child_ref IN (SELECT ref FROM session_ref WHERE routing_id = ? OR session_id = ?)`
    )
    .run(now, id, id)
  return Number(info.changes) > 0
}

/** Move a link to `state`. Returns false when there is no such link or it is already there. */
export function setSessionLinkState(
  childRef: string,
  state: SessionLinkRowState,
  now = Date.now(),
  db: Db = getDb()
): boolean {
  const info = db
    .prepare('UPDATE session_link SET state = ?, updated_at = ? WHERE child_ref = ? AND state <> ?')
    .run(state, now, childRef, state)
  return Number(info.changes) > 0
}

/**
 * `starting` is the short window between a Start (the user's click, or the agent's
 * `proposal_id`) winning the proposal and the new session existing: nothing else may
 * settle it then, so a dismissal or an expiry cannot close a card whose session is
 * already being made.
 */
export type SessionProposalRowState = 'pending' | 'starting' | 'started' | 'dismissed'

/** One proposed session. `placement` is JSON the service parses; the table does not look inside. */
export interface SessionProposalRow {
  id: string
  parentRef: string
  title: string
  prompt: string
  background: string
  placement: string
  state: SessionProposalRowState
  createdAt: number
  expiresAt: number
  startedRef: string | null
  dismissReason: string | null
}

interface SessionProposalDbRow {
  id: string
  parent_ref: string
  title: string
  prompt: string
  background: string
  placement: string
  state: string
  created_at: number
  expires_at: number
  started_ref: string | null
  dismiss_reason: string | null
}

function sessionProposalRow(row: SessionProposalDbRow): SessionProposalRow {
  return {
    id: row.id,
    parentRef: row.parent_ref,
    title: row.title,
    prompt: row.prompt,
    background: row.background,
    placement: row.placement,
    state:
      row.state === 'started' || row.state === 'dismissed' || row.state === 'starting'
        ? row.state
        : 'pending',
    createdAt: Number(row.created_at),
    expiresAt: Number(row.expires_at),
    startedRef: row.started_ref ?? null,
    dismissReason: row.dismiss_reason ?? null
  }
}

export function insertSessionProposal(
  p: Omit<SessionProposalRow, 'startedRef' | 'dismissReason' | 'state'>,
  db: Db = getDb()
): void {
  db.prepare(
    `INSERT INTO session_proposal
       (id, parent_ref, title, prompt, background, placement, state, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`
  ).run(p.id, p.parentRef, p.title, p.prompt, p.background, p.placement, p.createdAt, p.expiresAt)
}

export function getSessionProposal(id: string, db: Db = getDb()): SessionProposalRow | undefined {
  const row = db.prepare('SELECT * FROM session_proposal WHERE id = ?').get(id) as
    SessionProposalDbRow | undefined
  return row ? sessionProposalRow(row) : undefined
}

/** A parent's proposals, oldest first; `state` narrows them. */
export function sessionProposalsByParent(
  parentRef: string,
  state?: SessionProposalRowState,
  db: Db = getDb()
): SessionProposalRow[] {
  const rows = (
    state
      ? db
          .prepare(
            'SELECT * FROM session_proposal WHERE parent_ref = ? AND state = ? ORDER BY created_at, rowid'
          )
          .all(parentRef, state)
      : db
          .prepare('SELECT * FROM session_proposal WHERE parent_ref = ? ORDER BY created_at, rowid')
          .all(parentRef)
  ) as SessionProposalDbRow[]
  return rows.map(sessionProposalRow)
}

/** Where a proposal can go from a state. */
export type SessionProposalMove =
  | { state: 'pending' }
  | { state: 'starting' }
  | { state: 'started'; startedRef: string }
  | { state: 'dismissed'; reason: string }

/**
 * Move a proposal from `from` to `to`, only if it is still in `from`. Returns false
 * when it is unknown or already elsewhere, so two clicks, a click and a dismissal,
 * or a click and an expiry cannot both win.
 */
export function transitionSessionProposal(
  id: string,
  from: SessionProposalRowState,
  to: SessionProposalMove,
  db: Db = getDb()
): boolean {
  const info = db
    .prepare(
      `UPDATE session_proposal SET state = ?, started_ref = ?, dismiss_reason = ?
         WHERE id = ? AND state = ?`
    )
    .run(
      to.state,
      to.state === 'started' ? to.startedRef : null,
      to.state === 'dismissed' ? to.reason : null,
      id,
      from
    )
  return Number(info.changes) > 0
}

/** Move a PENDING proposal to `started` or `dismissed`; false if it is not pending (any longer). */
export function settleSessionProposal(
  id: string,
  to: { state: 'started'; startedRef: string } | { state: 'dismissed'; reason: string },
  db: Db = getDb()
): boolean {
  return transitionSessionProposal(id, 'pending', to, db)
}

/**
 * Keep a parent's proposal rows to `keep`: past it, delete the dismissed ones,
 * evicted first and oldest first. Pending, starting and started rows are never
 * deleted (a started one is how its session is known to have come from a proposal).
 * Returns how many were deleted.
 */
export function trimSessionProposals(parentRef: string, keep: number, db: Db = getDb()): number {
  const rows = db
    .prepare(
      'SELECT id, state, dismiss_reason FROM session_proposal WHERE parent_ref = ? ORDER BY created_at, rowid'
    )
    .all(parentRef) as Array<{ id: string; state: string; dismiss_reason: string | null }>
  let excess = rows.length - keep
  if (excess <= 0) return 0
  const doomed: string[] = []
  const picks = [
    (r: (typeof rows)[number]): boolean =>
      r.state === 'dismissed' && r.dismiss_reason === 'evicted',
    (r: (typeof rows)[number]): boolean => r.state === 'dismissed'
  ]
  for (const pick of picks) {
    for (const r of rows) {
      if (excess > 0 && pick(r) && !doomed.includes(r.id)) {
        doomed.push(r.id)
        excess--
      }
    }
  }
  for (const id of doomed) db.prepare('DELETE FROM session_proposal WHERE id = ?').run(id)
  return doomed.length
}

/** Did this session come from a proposal? (Its ref is the `started_ref` of one.) */
export function sessionProposalStartedRef(ref: string, db: Db = getDb()): boolean {
  return (
    db.prepare('SELECT 1 FROM session_proposal WHERE started_ref = ? LIMIT 1').get(ref) !==
    undefined
  )
}

// ---------------------------------------------------------------------------
// Dispatch targets — the X-Agent ledger (ADR-105)
// ---------------------------------------------------------------------------

/**
 * `running` a turn is in flight; `idle` between turns (the process may be released);
 * `interrupted` ended by its parent's cancel, a lost server or an app quit — resumable;
 * `stopped` by the user from its card: its session is kept, and only a message continues it
 * ({@link reopenDispatchTarget}); `failed` the last turn or resume failed, it may be retried; `ended`
 * its parent was deleted and its harness state is gone: never resumed. A resume that failed for a
 * transient reason (a busy host, a spawn error) leaves the previous state; only one that
 * cannot succeed (the transcript, session directory, opencode session
 * is gone) writes `failed`.
 */
export type DispatchTargetState =
  'running' | 'idle' | 'interrupted' | 'stopped' | 'failed' | 'ended'

/** One dispatch target: a harness session the dispatcher can resume from this row. */
export interface DispatchTargetRow {
  /** Absent for other engines or an unreadable agy record; an agy continuation must refuse the latter. */
  agyMcpNames?: string[]
  /**
   * The effort `dispatch_agent` asked for (ADR-116), as asked, never clamped. Absent: none was asked
   * (or a row from before v46, or a value this build does not know): the engine's starting effort.
   */
  effort?: EffortLevel
  /** Its ClaudeUI ref (`s-xxxxxx`). */
  id: string
  engine: EngineId
  /** The engine's own session id (Claude's `--session-id` uuid, pi's, opencode's thread). */
  harnessRef: string
  /** The dispatching session's durable id; moves with `SessionManager.rekey`. */
  parentSessionId: string
  parentEngine: EngineId
  parentToolUseId: string | null
  /** Where the target runs: its `workdir` when it was given one, else its parent's directory. A resume keeps it. */
  cwd: string
  /**
   * The dispatching session's own directory at launch (what its rules and the judge's scope come from);
   * equal to `cwd` for a target with no `workdir`, and for a row written before migration v40.
   */
  parentCwd: string
  model: string
  /** The parent's autonomy mode at launch. */
  launchMode: string
  accountKey: string | null
  /** JSON of the ADR-097 S9 caller restriction the target was created with. */
  callerRestriction: string | null
  name: string | null
  description: string | null
  /** The target was started with the `hand_back` tool (ADR-105 §3); false = a row from before it. */
  handBack: boolean
  state: DispatchTargetState
  createdAt: number
  lastActiveAt: number
}

/**
 * The ClaudeUI instance that runs a `running` target: its pid and a per-boot id (a pid alone
 * is reused). Kept beside the row, not in it: only the ledger store and the boot pass read it.
 */
export interface DispatchTargetOwner {
  pid: number
  boot: string
}

interface DispatchTargetDbRow {
  agy_mcp_names: string | null
  effort: string | null
  id: string
  engine: string
  harness_ref: string
  parent_session_id: string
  parent_engine: string
  parent_tool_use_id: string | null
  cwd: string
  parent_cwd: string | null
  model: string
  launch_mode: string
  account_key: string | null
  caller_restriction: string | null
  name: string | null
  description: string | null
  hand_back: number
  state: string
  created_at: number
  last_active_at: number
  owner_pid: number | null
  owner_boot: string | null
}

const DISPATCH_TARGET_STATES: readonly string[] = [
  'running',
  'idle',
  'interrupted',
  'stopped',
  'failed',
  'ended'
] satisfies DispatchTargetState[]

function dispatchTargetRow(row: DispatchTargetDbRow): DispatchTargetRow {
  let names: unknown
  try {
    if (row.agy_mcp_names != null) names = JSON.parse(row.agy_mcp_names)
  } catch {
    /* malformed is unknown, never an empty known set */
  }
  return {
    ...(Array.isArray(names) &&
    names.every((n) => typeof n === 'string' && /^[A-Za-z0-9_.-]+$/.test(n))
      ? { agyMcpNames: names }
      : {}),
    ...(row.effort && (EFFORT_LEVELS as readonly string[]).includes(row.effort)
      ? { effort: row.effort as EffortLevel }
      : {}),
    id: row.id,
    engine: row.engine as EngineId,
    harnessRef: row.harness_ref,
    parentSessionId: row.parent_session_id,
    parentEngine: row.parent_engine as EngineId,
    parentToolUseId: row.parent_tool_use_id,
    cwd: row.cwd,
    parentCwd: row.parent_cwd ?? row.cwd,
    model: row.model,
    launchMode: row.launch_mode,
    accountKey: row.account_key,
    callerRestriction: row.caller_restriction,
    name: row.name,
    description: row.description,
    handBack: Number(row.hand_back) === 1,
    state: DISPATCH_TARGET_STATES.includes(row.state)
      ? (row.state as DispatchTargetState)
      : 'failed',
    createdAt: Number(row.created_at),
    lastActiveAt: Number(row.last_active_at)
  }
}

/** The owner a row records, if it has one (a row written before v39, or one that is not `running`, has none). */
function dispatchTargetOwner(row: DispatchTargetDbRow): DispatchTargetOwner | null {
  return row.owner_pid !== null && row.owner_pid !== undefined && row.owner_boot
    ? { pid: Number(row.owner_pid), boot: row.owner_boot }
    : null
}

/**
 * Insert a target row. Returns false when the id or the (engine, harness_ref) pair is taken.
 * `owner`: the instance that runs it (the row is inserted `running`).
 */
export function insertDispatchTarget(
  row: DispatchTargetRow,
  db: Db = getDb(),
  owner: DispatchTargetOwner | null = null
): boolean {
  const info = db
    .prepare(
      `INSERT OR IGNORE INTO dispatch_target
         (id, engine, harness_ref, parent_session_id, parent_engine, parent_tool_use_id, cwd,
          parent_cwd, model, launch_mode, account_key, caller_restriction, name,
          description, hand_back, state, created_at, last_active_at, owner_pid, owner_boot, agy_mcp_names,
          effort)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      row.id,
      row.engine,
      row.harnessRef,
      row.parentSessionId,
      row.parentEngine,
      row.parentToolUseId,
      row.cwd,
      row.parentCwd,
      row.model,
      row.launchMode,
      row.accountKey,
      row.callerRestriction,
      row.name,
      row.description,
      row.handBack ? 1 : 0,
      row.state,
      row.createdAt,
      row.lastActiveAt,
      owner?.pid ?? null,
      owner?.boot ?? null,
      row.agyMcpNames ? JSON.stringify(row.agyMcpNames) : null,
      row.effort ?? null
    )
  return Number(info.changes) > 0
}

/**
 * Insert a target row AND its `session_ref` row (engine, harness id) in one
 * transaction, so a refused second insert leaves no orphan ref. Returns false, with
 * nothing written, when the id, the ref or the (engine, harness_ref) pair is taken.
 */
export function insertDispatchTargetWithRef(
  row: DispatchTargetRow,
  db: Db = getDb(),
  owner: DispatchTargetOwner | null = null
): boolean {
  db.prepare('BEGIN').run()
  try {
    const ok =
      insertSessionRef(
        { ref: row.id, engine: row.engine, sessionId: row.harnessRef, routingId: null },
        db
      ) && insertDispatchTarget(row, db, owner)
    db.prepare(ok ? 'COMMIT' : 'ROLLBACK').run()
    return ok
  } catch (err) {
    db.prepare('ROLLBACK').run()
    throw err
  }
}

export function getDispatchTarget(id: string, db: Db = getDb()): DispatchTargetRow | undefined {
  const row = db.prepare('SELECT * FROM dispatch_target WHERE id = ?').get(id) as
    DispatchTargetDbRow | undefined
  return row ? dispatchTargetRow(row) : undefined
}

/** The target the engine knows by this session id. */
export function getDispatchTargetByHarnessRef(
  engine: EngineId,
  harnessRef: string,
  db: Db = getDb()
): DispatchTargetRow | undefined {
  const row = db
    .prepare('SELECT * FROM dispatch_target WHERE engine = ? AND harness_ref = ?')
    .get(engine, harnessRef) as DispatchTargetDbRow | undefined
  return row ? dispatchTargetRow(row) : undefined
}

/** The targets a parent session owns, newest first. */
export function dispatchTargetsByParent(
  parentSessionId: string,
  db: Db = getDb()
): DispatchTargetRow[] {
  return (
    db
      .prepare(
        'SELECT * FROM dispatch_target WHERE parent_session_id = ? ORDER BY created_at DESC, id'
      )
      .all(parentSessionId) as DispatchTargetDbRow[]
  ).map(dispatchTargetRow)
}

/** Every target whose harness state may still exist (the boot sweep's candidates): stopped ones too. */
export function dispatchTargetsNotEnded(db: Db = getDb()): DispatchTargetRow[] {
  return (
    db
      .prepare("SELECT * FROM dispatch_target WHERE state <> 'ended' ORDER BY created_at, id")
      .all() as DispatchTargetDbRow[]
  ).map(dispatchTargetRow)
}

/** A `running` row and the instance it records as running it (null: written before v39). */
export type RunningDispatchTarget = DispatchTargetRow & { owner: DispatchTargetOwner | null }

/** Every target still marked `running` (at boot: the candidates the last process may have left behind). */
export function runningDispatchTargets(db: Db = getDb()): RunningDispatchTarget[] {
  return (
    db
      .prepare("SELECT * FROM dispatch_target WHERE state = 'running' ORDER BY created_at, id")
      .all() as DispatchTargetDbRow[]
  ).map((row) => ({ ...dispatchTargetRow(row), owner: dispatchTargetOwner(row) }))
}

/**
 * The instance recorded as running a target, whatever its state: a row stopped while another instance
 * ran it keeps that owner until the run there is over ({@link releaseDispatchTargetOwner}).
 */
export function dispatchTargetOwnerOf(id: string, db: Db = getDb()): DispatchTargetOwner | null {
  const row = db.prepare('SELECT * FROM dispatch_target WHERE id = ?').get(id) as
    DispatchTargetDbRow | undefined
  return row ? dispatchTargetOwner(row) : null
}

/** The mutable columns of a target row; an omitted key keeps its value. */
export type DispatchTargetPatch = Partial<
  Pick<
    DispatchTargetRow,
    'state' | 'harnessRef' | 'accountKey' | 'lastActiveAt' | 'name' | 'description'
  >
> & {
  /** The instance that runs the row; `null` clears it (the row is not `running`). */
  owner?: DispatchTargetOwner | null
}

/**
 * Which state may follow which (ADR-105 §5): `ended` is final; a `stopped` row takes `ended` only, so
 * a late write (a run that ends in another instance, a late turn state) never undoes the user's Stop,
 * and {@link reopenDispatchTarget} is the one way to continue it; any other state takes any. The owner
 * of a stopped or ended row is not touched here either.
 */
export function updateDispatchTarget(
  id: string,
  patch: DispatchTargetPatch,
  db: Db = getDb()
): void {
  db.prepare(
    `UPDATE dispatch_target
        SET state = CASE WHEN ? AND (state NOT IN ('stopped', 'ended')
                                     OR (state = 'stopped' AND ? = 'ended'))
                         THEN ? ELSE state END,
            harness_ref = CASE WHEN ? THEN ? ELSE harness_ref END,
            account_key = CASE WHEN ? THEN ? ELSE account_key END,
            last_active_at = CASE WHEN ? THEN ? ELSE last_active_at END,
            name = CASE WHEN ? THEN ? ELSE name END,
            description = CASE WHEN ? THEN ? ELSE description END,
            owner_pid = CASE WHEN ? AND state NOT IN ('stopped', 'ended') THEN ? ELSE owner_pid END,
            owner_boot = CASE WHEN ? AND state NOT IN ('stopped', 'ended') THEN ? ELSE owner_boot END
      WHERE id = ?`
  ).run(
    patch.state !== undefined ? 1 : 0,
    patch.state ?? null,
    patch.state ?? null,
    patch.harnessRef !== undefined ? 1 : 0,
    patch.harnessRef ?? null,
    patch.accountKey !== undefined ? 1 : 0,
    patch.accountKey ?? null,
    patch.lastActiveAt !== undefined ? 1 : 0,
    patch.lastActiveAt ?? null,
    patch.name !== undefined ? 1 : 0,
    patch.name ?? null,
    patch.description !== undefined ? 1 : 0,
    patch.description ?? null,
    patch.owner !== undefined ? 1 : 0,
    patch.owner?.pid ?? null,
    patch.owner !== undefined ? 1 : 0,
    patch.owner?.boot ?? null,
    id
  )
}

/**
 * Continue a stopped target: the one way out of `stopped` but `ended`. False when it was not stopped.
 * `owner` holds it from here, before its process starts: another instance sees it is taken.
 */
export function reopenDispatchTarget(
  id: string,
  owner: DispatchTargetOwner,
  db: Db = getDb()
): boolean {
  const info = db
    .prepare(
      `UPDATE dispatch_target SET state = 'interrupted', owner_pid = ?, owner_boot = ?
        WHERE id = ? AND state = 'stopped'`
    )
    .run(owner.pid, owner.boot, id)
  return Number(info.changes) > 0
}

/** This instance's run of a target is over: a row that was stopped under it no longer has an owner. */
export function releaseDispatchTargetOwner(id: string, boot: string, db: Db = getDb()): void {
  db.prepare(
    `UPDATE dispatch_target SET owner_pid = NULL, owner_boot = NULL
      WHERE id = ? AND owner_boot = ? AND state <> 'running'`
  ).run(id, boot)
}

/** A parent's session id changed (`SessionManager.rekey`): its targets follow. */
export function moveDispatchTargetParent(oldId: string, newId: string, db: Db = getDb()): void {
  if (oldId === newId) return
  db.prepare('UPDATE dispatch_target SET parent_session_id = ? WHERE parent_session_id = ?').run(
    newId,
    oldId
  )
}

/**
 * Boot pass: these rows were `running` under an owner that is gone (an app quit or a crash), so
 * they are `interrupted` and own nothing. Only rows still `running` change. Returns the ids that did (a
 * row another instance interrupted first is not among them).
 */
export function interruptDispatchTargets(ids: readonly string[], db: Db = getDb()): string[] {
  const stmt = db.prepare(
    `UPDATE dispatch_target SET state = 'interrupted', owner_pid = NULL, owner_boot = NULL
      WHERE id = ? AND state = 'running'`
  )
  const changed: string[] = []
  for (const id of ids) if (Number(stmt.run(id).changes) > 0) changed.push(id)
  return changed
}

// ── media_job (ClaudeUI-hosted image/video generation) ─────────────────────

export type MediaJobStatus =
  'queued' | 'running' | 'completed' | 'failed' | 'stopped' | 'interrupted'

export interface MediaJobRow {
  id: string
  /** The durable id of the session that asked. */
  sessionId: string
  cwd: string
  toolUseId: string | null
  kind: 'image' | 'video'
  status: MediaJobStatus
  modelRef: string
  modelLabel: string
  source: 'chatgpt-plan' | 'openai' | 'openrouter'
  path: string
  mime: string | null
  bytes: number | null
  blobHash: string | null
  providerJobId: string | null
  error: string | null
  createdAt: number
  startedAt: number | null
  endedAt: number | null
  costUsd: number | null
  usageJson: string | null
}

/** A `queued`/`running` row and the instance recorded as running it. */
export type ActiveMediaJob = MediaJobRow & { owner: DispatchTargetOwner | null }

interface MediaJobDbRow {
  id: string
  session_id: string
  cwd: string
  tool_use_id: string | null
  kind: string
  status: string
  model_ref: string
  model_label: string
  source: string
  path: string
  mime: string | null
  bytes: number | null
  blob_hash: string | null
  provider_job_id: string | null
  error: string | null
  created_at: number
  started_at: number | null
  ended_at: number | null
  cost_usd: number | null
  usage_json: string | null
  owner_pid: number | null
  owner_boot: string | null
}

const MEDIA_JOB_STATUSES: readonly string[] = [
  'queued',
  'running',
  'completed',
  'failed',
  'stopped',
  'interrupted'
]

function mediaJobRow(row: MediaJobDbRow): ActiveMediaJob {
  const num = (v: number | null): number | null =>
    v === null || v === undefined ? null : Number(v)
  return {
    id: row.id,
    sessionId: row.session_id,
    cwd: row.cwd,
    toolUseId: row.tool_use_id,
    kind: row.kind === 'video' ? 'video' : 'image',
    status: MEDIA_JOB_STATUSES.includes(row.status) ? (row.status as MediaJobStatus) : 'failed',
    modelRef: row.model_ref,
    modelLabel: row.model_label,
    source: row.source as MediaJobRow['source'],
    path: row.path,
    mime: row.mime,
    bytes: num(row.bytes),
    blobHash: row.blob_hash,
    providerJobId: row.provider_job_id,
    error: row.error,
    createdAt: Number(row.created_at),
    startedAt: num(row.started_at),
    endedAt: num(row.ended_at),
    costUsd: num(row.cost_usd),
    usageJson: row.usage_json,
    owner:
      row.owner_pid !== null && row.owner_pid !== undefined && row.owner_boot
        ? { pid: Number(row.owner_pid), boot: row.owner_boot }
        : null
  }
}

/** Insert a job row; `owner` is the instance that runs it (the row is `queued` or `running`). */
export function insertMediaJob(
  row: MediaJobRow,
  owner: DispatchTargetOwner | null,
  db: Db = getDb()
): void {
  db.prepare(
    `INSERT INTO media_job
       (id, session_id, cwd, tool_use_id, kind, status, model_ref, model_label, source, path, mime,
        bytes, blob_hash, provider_job_id, error, created_at, started_at, ended_at, cost_usd,
        usage_json, owner_pid, owner_boot)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    row.id,
    row.sessionId,
    row.cwd,
    row.toolUseId,
    row.kind,
    row.status,
    row.modelRef,
    row.modelLabel,
    row.source,
    row.path,
    row.mime,
    row.bytes,
    row.blobHash,
    row.providerJobId,
    row.error,
    row.createdAt,
    row.startedAt,
    row.endedAt,
    row.costUsd,
    row.usageJson,
    owner?.pid ?? null,
    owner?.boot ?? null
  )
}

export function getMediaJob(id: string, db: Db = getDb()): ActiveMediaJob | undefined {
  const row = db.prepare('SELECT * FROM media_job WHERE id = ?').get(id) as
    MediaJobDbRow | undefined
  return row ? mediaJobRow(row) : undefined
}

/** The completed job whose result the blob store knows by this hash (a `blob:get` miss re-interns from it). */
export function getMediaJobByBlobHash(hash: string, db: Db = getDb()): ActiveMediaJob | undefined {
  const row = db
    .prepare("SELECT * FROM media_job WHERE blob_hash = ? AND status = 'completed' LIMIT 1")
    .get(hash) as MediaJobDbRow | undefined
  return row ? mediaJobRow(row) : undefined
}

/** A session's jobs, oldest first. */
export function mediaJobsBySession(sessionId: string, db: Db = getDb()): MediaJobRow[] {
  return (
    db
      .prepare('SELECT * FROM media_job WHERE session_id = ? ORDER BY created_at, id')
      .all(sessionId) as MediaJobDbRow[]
  ).map(mediaJobRow)
}

/** Every job still `queued` or `running` (at boot: what the last process may have left behind). */
export function activeMediaJobs(db: Db = getDb()): ActiveMediaJob[] {
  return (
    db
      .prepare(
        "SELECT * FROM media_job WHERE status IN ('queued', 'running') ORDER BY created_at, id"
      )
      .all() as MediaJobDbRow[]
  ).map(mediaJobRow)
}

/** The mutable columns of a job row; an omitted key keeps its value. */
export type MediaJobPatch = Partial<
  Pick<
    MediaJobRow,
    | 'status'
    | 'path'
    | 'mime'
    | 'bytes'
    | 'blobHash'
    | 'providerJobId'
    | 'error'
    | 'startedAt'
    | 'endedAt'
    | 'costUsd'
    | 'usageJson'
  >
>

const MEDIA_JOB_COLUMNS: Record<keyof MediaJobPatch, string> = {
  status: 'status',
  path: 'path',
  mime: 'mime',
  bytes: 'bytes',
  blobHash: 'blob_hash',
  providerJobId: 'provider_job_id',
  error: 'error',
  startedAt: 'started_at',
  endedAt: 'ended_at',
  costUsd: 'cost_usd',
  usageJson: 'usage_json'
}

/**
 * Update a job. A row that ended (anything but `queued`/`running`) keeps its status and owns nothing:
 * the user's Stop or a boot sweep is never written over by a late provider answer. A status that ends
 * the job clears the owner.
 */
export function updateMediaJob(id: string, patch: MediaJobPatch, db: Db = getDb()): void {
  const sets: string[] = []
  const values: unknown[] = []
  for (const key of Object.keys(MEDIA_JOB_COLUMNS) as (keyof MediaJobPatch)[]) {
    if (patch[key] === undefined) continue
    sets.push(`${MEDIA_JOB_COLUMNS[key]} = ?`)
    values.push(patch[key])
  }
  if (patch.status && patch.status !== 'queued' && patch.status !== 'running') {
    sets.push('owner_pid = NULL', 'owner_boot = NULL')
  }
  if (sets.length === 0) return
  db.prepare(
    `UPDATE media_job SET ${sets.join(', ')} WHERE id = ? AND status IN ('queued', 'running')`
  ).run(...values, id)
}

/** A session's durable id changed (`SessionManager.rekey`): its jobs follow. */
export function moveMediaJobSession(oldId: string, newId: string, db: Db = getDb()): void {
  if (oldId === newId) return
  db.prepare('UPDATE media_job SET session_id = ? WHERE session_id = ?').run(newId, oldId)
}

/** Boot pass: these rows were active under an owner that is gone. Returns the ids that changed. */
export function interruptMediaJobs(ids: readonly string[], db: Db = getDb()): string[] {
  const stmt = db.prepare(
    `UPDATE media_job SET status = 'interrupted', ended_at = ?, owner_pid = NULL, owner_boot = NULL
      WHERE id = ? AND status IN ('queued', 'running')`
  )
  const changed: string[] = []
  const now = Date.now()
  for (const id of ids) if (Number(stmt.run(now, id).changes) > 0) changed.push(id)
  return changed
}

/**
 * What one target has spent, from the `origin = 'dispatch'` rows its turns wrote
 * (`session_id` = the harness id). Seeds the `dispatch.maxCostUsd` check of a target
 * resumed after its in-memory entry (and the running figure with it) was lost; a row
 * whose cost cannot be resolved counts as an unpriced turn, as it does live.
 */
export function dispatchTargetSpend(
  harnessRef: string,
  db: Db = getDb()
): { costUsd: number; unpricedTurns: number } {
  const rows = db
    .prepare(
      `SELECT ${DISPATCH_LEDGER_COLUMNS}
       FROM usage_event
       WHERE origin = 'dispatch' AND session_id = ?`
    )
    .all(harnessRef) as DispatchLedgerDbRow[]
  let costUsd = 0
  let unpricedTurns = 0
  for (const row of rows) {
    // The API-equivalent figure, not the display cost: it is what the live `maxCostUsd`
    // gate counts (ADR-071), so a subscription or free turn still moves the cap.
    const cost = row.api_cost_usd
    if (cost === null || cost === undefined || !Number.isFinite(cost)) unpricedTurns++
    else costUsd += cost
  }
  return { costUsd, unpricedTurns }
}

/** Every harness session id in the ledger — what the history readers must skip. */
export function allDispatchTargetHarnessRefs(db: Db = getDb()): string[] {
  return (
    db.prepare('SELECT harness_ref FROM dispatch_target').all() as { harness_ref: string }[]
  ).map((r) => r.harness_ref)
}

// ---------------------------------------------------------------------------
// Dispatch reports — what an X-Agent run handed back (ADR-105 §3)
// ---------------------------------------------------------------------------

/**
 * How a run ended: `delivered` (hand_back), `flagged` (hand_back, and the review put a security
 * warning above the report), `withheld`, `fallback` (no tool: its last message), or an end
 * without a report.
 */
export type DispatchReportStatus =
  'delivered' | 'flagged' | 'withheld' | 'fallback' | 'stopped' | 'failed' | 'timeout'

const DISPATCH_REPORT_STATUSES: readonly string[] = [
  'delivered',
  'flagged',
  'withheld',
  'fallback',
  'stopped',
  'failed',
  'timeout'
]

export interface DispatchReportRow {
  targetId: string
  /** 1-based, per target: the n-th run that ended. */
  run: number
  /** The dispatch_agent call that launched or continued this run (null: it carried none). */
  toolUseId: string | null
  status: DispatchReportStatus
  /** As received; sanitised at render and delivery time. Null unless `delivered`, `flagged` or `fallback`. */
  report: string | null
  /**
   * What the review of the report put above it (B-3c): a flagged report's security warning, or a
   * delivered one's "could not be reviewed" note. Null: not reviewed, or passed. Already defused.
   */
  warning: string | null
  createdAt: number
  /** Null until the result was handed to the parent's engine (a held one stays null until its flush). */
  deliveredAt: number | null
}

interface DispatchReportDbRow {
  target_id: string
  run: number
  tool_use_id: string | null
  status: string
  report: string | null
  warning: string | null
  created_at: number
  delivered_at: number | null
}

function dispatchReportRow(row: DispatchReportDbRow): DispatchReportRow {
  return {
    targetId: row.target_id,
    run: Number(row.run),
    toolUseId: row.tool_use_id,
    status: DISPATCH_REPORT_STATUSES.includes(row.status)
      ? (row.status as DispatchReportStatus)
      : 'failed',
    report: row.report,
    warning: row.warning ?? null,
    createdAt: Number(row.created_at),
    deliveredAt: row.delivered_at === null ? null : Number(row.delivered_at)
  }
}

/**
 * Store how a run ended as the target's next run (one row per run: the primary key). Returns
 * the row written, or undefined when a concurrent insert took the number. An over-long report
 * is cut at `REPORT_MAX_CHARS`.
 */
export function insertDispatchReport(
  input: {
    targetId: string
    toolUseId: string | null
    status: DispatchReportStatus
    report: string | null
    /** The review's words above the report (B-3c); omitted / null: none. */
    warning?: string | null
    createdAt: number
  },
  db: Db = getDb()
): DispatchReportRow | undefined {
  const report = input.report === null ? null : capReport(input.report)
  const info = db
    .prepare(
      `INSERT OR IGNORE INTO dispatch_report
         (target_id, run, tool_use_id, status, report, warning, created_at, delivered_at)
       SELECT ?, COALESCE(MAX(run), 0) + 1, ?, ?, ?, ?, ?, NULL FROM dispatch_report WHERE target_id = ?`
    )
    .run(
      input.targetId,
      input.toolUseId,
      input.status,
      report,
      input.warning ?? null,
      input.createdAt,
      input.targetId
    )
  if (Number(info.changes) === 0) return undefined
  return latestDispatchReport(input.targetId, db)
}

/** The target's newest report row (its last run that ended). */
export function latestDispatchReport(
  targetId: string,
  db: Db = getDb()
): DispatchReportRow | undefined {
  const row = db
    .prepare('SELECT * FROM dispatch_report WHERE target_id = ? ORDER BY run DESC LIMIT 1')
    .get(targetId) as DispatchReportDbRow | undefined
  return row ? dispatchReportRow(row) : undefined
}

/** Every run's row of each of these targets, oldest first (a history read joins a parent's cards in one query). */
export function dispatchReportsOf(
  targetIds: readonly string[],
  db: Db = getDb()
): DispatchReportRow[] {
  if (targetIds.length === 0) return []
  const marks = targetIds.map(() => '?').join(', ')
  return (
    db
      .prepare(
        `SELECT * FROM dispatch_report WHERE target_id IN (${marks}) ORDER BY target_id, run`
      )
      .all(...targetIds) as DispatchReportDbRow[]
  ).map(dispatchReportRow)
}

/** A run's report was handed to its parent's engine (ADR-105 §3): stamp it, once. */
export function markDispatchReportDelivered(
  targetId: string,
  run: number,
  now = Date.now(),
  db: Db = getDb()
): void {
  db.prepare(
    'UPDATE dispatch_report SET delivered_at = ? WHERE target_id = ? AND run = ? AND delivered_at IS NULL'
  ).run(now, targetId, run)
}

/** How many runs of this target have ended with a row. */
export function dispatchReportCount(targetId: string, db: Db = getDb()): number {
  const row = db
    .prepare('SELECT COUNT(*) AS n FROM dispatch_report WHERE target_id = ?')
    .get(targetId) as { n: number }
  return Number(row.n)
}

/**
 * Return all session metadata as a Record mapping sessionId → SessionMeta.
 * Mirrors the shape of UISessionConfig.sessionEngines.
 */
export function allSessionMeta(db: Db = getDb()): Record<string, SessionMeta> {
  const rows = db.prepare('SELECT * FROM session_meta').all() as SessionMetaRow[]
  const result: Record<string, SessionMeta> = {}
  for (const row of rows) {
    const meta = rowToMeta(row)
    if (meta) result[row.session_id] = meta
  }
  return result
}

/**
 * Ids of the rows that name Claude — the only rows the orphan prune
 * ({@link pruneOrphanClaudeSessionMeta}) may consider.
 *
 * Read from the raw column, not through {@link allSessionMeta}, which hides the rows
 * of an engine this build does not know.
 */
export function claudeSessionMetaIds(db: Db = getDb()): string[] {
  const rows = db
    .prepare(`SELECT session_id FROM session_meta WHERE engine_id = 'claude'`)
    .all() as Array<{ session_id: string }>
  return rows.map((r) => r.session_id)
}

/**
 * How many sessions this profile has per `engine_id`, as stored (the harness
 * upgrade sheet's "N sessions", ADR-082 §8). Engines with none are absent.
 */
export function sessionCountsByEngine(db: Db = getDb()): Record<string, number> {
  const rows = db
    .prepare('SELECT engine_id, COUNT(*) AS n FROM session_meta GROUP BY engine_id')
    .all() as Array<{ engine_id: string; n: number }>
  const counts: Record<string, number> = {}
  for (const row of rows) counts[row.engine_id] = Number(row.n)
  return counts
}

/**
 * Carry session metadata from oldId to newId (used on session rekey).
 * If oldId has no entry, a default 'claude' entry is written for newId.
 */
export function renameSessionMeta(oldId: string, newId: string, fallback?: SessionMeta): void {
  const db = getDb()
  const existing = db.prepare('SELECT * FROM session_meta WHERE session_id = ?').get(oldId) as
    SessionMetaRow | undefined

  if (existing) {
    db.prepare(
      `INSERT INTO session_meta
         (session_id, engine_id, vendor_id, model_id, effort, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         engine_id  = excluded.engine_id,
         vendor_id  = excluded.vendor_id,
         model_id   = excluded.model_id,
         effort     = excluded.effort,
         updated_at = excluded.updated_at`
    ).run(
      newId,
      existing.engine_id,
      existing.vendor_id,
      existing.model_id,
      existing.effort ?? null,
      Date.now()
    )
    db.prepare('DELETE FROM session_meta WHERE session_id = ?').run(oldId)
  } else if (fallback) {
    setSessionMeta(newId, fallback)
  } else {
    setSessionMeta(newId, { engineId: 'claude' })
  }
}

/**
 * Move a session's metadata row to its post-rekey id, on the HOST (the rekey
 * itself is core's — `SessionManager.rekey`). Unlike {@link renameSessionMeta} it
 * never mints a default row, and it never overwrites one that already exists at
 * `newId`: a row there was written by the engine under its stable id (an engine may,
 * with the model it actually runs) and is the more specific of the two, so the
 * old row is just dropped, its reasoning level kept when the new row has none.
 * A no-op when `oldId` has no row.
 */
export function moveSessionMeta(oldId: string, newId: string): void {
  if (oldId === newId) return
  const db = getDb()
  const hasOld = db.prepare('SELECT 1 FROM session_meta WHERE session_id = ?').get(oldId)
  if (!hasOld) return
  const hasNew = db.prepare('SELECT 1 FROM session_meta WHERE session_id = ?').get(newId)
  if (hasNew) {
    // The level rides along when the row there has none: it was the old id's session that ran it.
    db.prepare(
      `UPDATE session_meta
          SET effort = (SELECT effort FROM session_meta WHERE session_id = ?)
        WHERE session_id = ? AND effort IS NULL`
    ).run(oldId, newId)
    deleteSessionMeta(oldId)
  } else renameSessionMeta(oldId, newId)
}

// ---------------------------------------------------------------------------
// One-time import from sessions.json
// ---------------------------------------------------------------------------

/**
 * Import session metadata from a legacy sessionEngines record (from sessions.json).
 * Only runs if the session_meta table is empty — ensures a one-time migration.
 * Recognized engine IDs are preserved. Unknown legacy IDs retain the existing clamp.
 *
 * Call this after the first DB open, before any reads.
 */
export function importSessionEnginesOnce(
  sessionEngines: Record<string, { engineId: string; model?: ModelRef }>
): void {
  const db = getDb()
  const count = (db.prepare('SELECT COUNT(*) as n FROM session_meta').get() as { n: number }).n
  if (count > 0) return // already populated — skip

  const entries = Object.entries(sessionEngines)
  if (entries.length === 0) return

  const insert = db.prepare(
    `INSERT OR IGNORE INTO session_meta (session_id, engine_id, vendor_id, model_id, updated_at)
     VALUES (?, ?, ?, ?, ?)`
  )

  for (const [sessionId, entry] of entries) {
    // Do not infer recovery of previously clamped rows from model names.
    // A removed engine's entry (`codex`) is skipped, not clamped into a Claude row.
    if (entry.engineId === 'codex') continue
    const engineId: EngineId = isEngineId(entry.engineId) ? entry.engineId : 'claude'

    insert.run(
      sessionId,
      engineId,
      entry.model?.vendorId ?? null,
      entry.model?.modelId ?? null,
      Date.now()
    )
  }
}

// ---------------------------------------------------------------------------
// Account repository (Phase 4 — ADR-021)
// Stores AccountInfo metadata only. Credentials stay file-based (ADR-015).
// enabled / activeId pointer stays in accounts.json (simpler; no DB query
// needed on every spawn-env resolve in the hot path).
// ---------------------------------------------------------------------------

interface AccountRow {
  id: string
  email: string | null
  subscription_type: string | null
  organization: string | null
  created_at: number
  account_uuid: string | null
  organization_uuid: string | null
  organization_name: string | null
  billing_type: string | null
  identity_checked_at: number | null
}

function rowToAccountInfo(row: AccountRow): AccountInfo {
  return {
    id: row.id,
    email: row.email,
    subscriptionType: row.subscription_type,
    organization: row.organization,
    createdAt: row.created_at,
    accountUuid: row.account_uuid,
    organizationUuid: row.organization_uuid,
    organizationName: row.organization_name,
    billingType: (row.billing_type as BillingType | null) ?? null,
    identityCheckedAt: row.identity_checked_at
  }
}

/** Return all accounts from the DB, ordered by created_at ascending. */
export function getAllAccounts(): AccountInfo[] {
  const db = getDb()
  const rows = db.prepare('SELECT * FROM account ORDER BY created_at ASC').all() as AccountRow[]
  return rows.map(rowToAccountInfo)
}

/**
 * One account row by its local id, or null.
 *
 * A targeted read rather than a scan of {@link getAllAccounts}, because the
 * usage poll asks for the ACTIVE dir's row on every pass — it is where the
 * login-captured `organization` display name lives, and the profile endpoint
 * does not return one (S2e).
 */
export function getAccount(id: string): AccountInfo | null {
  const db = getDb()
  const row = db.prepare('SELECT * FROM account WHERE id = ?').get(id) as AccountRow | undefined
  return row ? rowToAccountInfo(row) : null
}

/** Insert or replace account metadata. Does NOT touch credentials. */
export function upsertAccount(info: AccountInfo): void {
  const db = getDb()
  db.prepare(
    `INSERT INTO account (id, email, subscription_type, organization, created_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       email             = excluded.email,
       subscription_type = excluded.subscription_type,
       organization      = excluded.organization`
  ).run(info.id, info.email, info.subscriptionType, info.organization, info.createdAt)
}

/**
 * Record what an account's credentials actually name (ADR-071 §6, S2e).
 *
 * The identity comes from a `/api/oauth/profile` read of THAT dir's own
 * credential — never from the shared `~/.claude.json`, which names whichever
 * cli.js process refetched last (migration v23 says what that cost). It is
 * written while the account is active, and on demand for a stored one, so the
 * limits provider can key a reading without making the account active.
 *
 * `identity_checked_at` is stamped with it: a credentials file newer than this
 * instant means a re-login, which is the one thing that invalidates the four.
 * A no-op when the id names no row: only a local multi-account dir has one.
 */
export function updateAccountIdentity(
  id: string,
  identity: {
    accountUuid: string
    organizationUuid?: string | undefined
    organizationName?: string | undefined
    billingType?: BillingType | undefined
  },
  checkedAt: number = Date.now()
): void {
  const db = getDb()
  db.prepare(
    `UPDATE account
        SET account_uuid        = ?,
            organization_uuid   = ?,
            organization_name   = ?,
            billing_type        = ?,
            identity_checked_at = ?
      WHERE id = ?`
  ).run(
    identity.accountUuid,
    identity.organizationUuid ?? null,
    identity.organizationName ?? null,
    identity.billingType ?? null,
    checkedAt,
    id
  )
}

/**
 * Set an account row's two uuids, nothing else (org name, billing type and
 * `identity_checked_at` stay, so the next usage poll still re-verifies).
 * A no-op when the id names no row.
 */
export function setAccountUuids(
  id: string,
  accountUuid: string | null,
  organizationUuid: string | null
): void {
  getDb()
    .prepare('UPDATE account SET account_uuid = ?, organization_uuid = ? WHERE id = ?')
    .run(accountUuid, organizationUuid, id)
}

// ---------------------------------------------------------------------------
// Key/value marker table (migration v23)
// ---------------------------------------------------------------------------

/** One durable marker, or null when it was never written. */
export function getMeta(key: string): string | null {
  const db = getDb()
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as
    { value: string } | undefined
  return row?.value ?? null
}

/** Write (or overwrite) one durable marker. */
export function setMeta(key: string, value: string): void {
  const db = getDb()
  db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(key, value)
}

/** Forget one durable marker. Nothing in production does; tests and repairs may. */
export function deleteMeta(key: string): void {
  const db = getDb()
  db.prepare('DELETE FROM meta WHERE key = ?').run(key)
}

/** Delete account metadata row. Credentials directory removal is handled by AccountManager. */
export function deleteAccountRow(id: string): void {
  const db = getDb()
  db.prepare('DELETE FROM account WHERE id = ?').run(id)
}

/**
 * One-time import from accounts.json AccountInfo array.
 * Only runs if the account table is empty (idempotent).
 * Call this at app start after the DB is open.
 */
export function importAccountsOnce(accounts: AccountInfo[]): void {
  const db = getDb()
  const count = (db.prepare('SELECT COUNT(*) as n FROM account').get() as { n: number }).n
  if (count > 0) return // already populated — skip

  if (accounts.length === 0) return

  const insert = db.prepare(
    `INSERT OR IGNORE INTO account (id, email, subscription_type, organization, created_at)
     VALUES (?, ?, ?, ?, ?)`
  )
  for (const acc of accounts) {
    insert.run(acc.id, acc.email, acc.subscriptionType, acc.organization, acc.createdAt)
  }
}

// ---------------------------------------------------------------------------
// Usage event repository (Phase 7 — Pass 1)
// Records one usage_event per turn from either engine. message_id is the dedup
// key — ON CONFLICT DO NOTHING ensures live + reconciler paths converge safely.
// ---------------------------------------------------------------------------

interface UsageEventDbRow {
  id: string
  ts: number
  engine_id: string
  vendor_id: string
  account_id: string | null
  account_uuid: string | null
  model_id: string
  input_tokens: number
  output_tokens: number
  cache_write_tokens: number
  cache_write_1h_tokens: number
  cache_read_tokens: number
  equiv_cost_usd: number | null
  engine_cost_usd: number | null
  session_id: string | null
  message_id: string
  source: string
  account_key: string
  account_label: string | null
  billing_type: string
  origin: string
  parent_routing_id: string | null
  api_cost_usd: number | null
  billed_cost_usd: number | null
}

function rowToUsageEvent(row: UsageEventDbRow): UsageEventRow {
  return {
    id: row.id,
    ts: row.ts,
    engineId: row.engine_id,
    vendorId: row.vendor_id,
    accountId: row.account_id,
    accountUuid: row.account_uuid,
    modelId: row.model_id,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    cacheWriteTokens: row.cache_write_tokens,
    cacheWrite1hTokens: row.cache_write_1h_tokens,
    cacheReadTokens: row.cache_read_tokens,
    equivCostUsd: row.equiv_cost_usd,
    engineCostUsd: row.engine_cost_usd,
    sessionId: row.session_id,
    messageId: row.message_id,
    source: row.source as 'live' | 'backfill',
    accountKey: row.account_key,
    accountLabel: row.account_label,
    // Both are stored strings, so a row written by a newer build (or hand-
    // edited) can carry a value this build has no name for. cost-rule.ts's
    // `default` branch is the conservative fallback for exactly that.
    billingType: row.billing_type as BillingType,
    origin: row.origin as UsageOrigin,
    parentRoutingId: row.parent_routing_id,
    apiCostUsd: row.api_cost_usd,
    billedCostUsd: row.billed_cost_usd
  }
}

// ---------------------------------------------------------------------------
// The row-written notifier (ADR-072 §7)
//
// Until ADR-072 nothing fired after a ledger write, so the hub client had no way
// to learn that a turn had landed short of polling the table. Module-level, like
// `onSecurestorageEnvChange`: it is one fact about the STORE, every writer goes
// through the two functions below, and a subscriber must outlive any single one
// of them.
//
// It fires ONCE PER CALL that actually inserted a row, not once per row: the
// subscriber debounces to a push a minute, so a batch of 300 backfilled turns
// has nothing to gain from 300 notifications. A call whose every row was a
// duplicate (`ON CONFLICT DO NOTHING`) fires nothing at all — there is no new
// spend to push.
// ---------------------------------------------------------------------------

type UsageEventWrittenListener = () => void

const usageEventWrittenListeners = new Set<UsageEventWrittenListener>()

/** Be told when a ledger write actually inserted something. Returns the unsubscribe. */
export function onUsageEventWritten(listener: UsageEventWrittenListener): () => void {
  usageEventWrittenListeners.add(listener)
  return () => {
    usageEventWrittenListeners.delete(listener)
  }
}

/** Drop every subscriber. Tests only — production keeps them for the process's life. */
export function resetUsageEventWrittenListeners(): void {
  usageEventWrittenListeners.clear()
}

function notifyUsageEventWritten(): void {
  for (const listener of usageEventWrittenListeners) {
    try {
      listener()
    } catch {
      // A listener that throws must not fail the write it is only observing —
      // the same rule `recordUsageEvent` already follows for the write itself.
    }
  }
}

const INSERT_USAGE_EVENT_SQL = `
  INSERT INTO usage_event (
    id, ts, engine_id, vendor_id, account_id, account_uuid,
    model_id, input_tokens, output_tokens,
    cache_write_tokens, cache_write_1h_tokens, cache_read_tokens,
    equiv_cost_usd, engine_cost_usd,
    session_id, message_id, source,
    account_key, account_label, billing_type, origin, parent_routing_id,
    api_cost_usd, billed_cost_usd
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(message_id) DO NOTHING
`

/** The bound parameters for {@link INSERT_USAGE_EVENT_SQL}, in column order. */
function usageEventParams(event: UsageEventInsert): unknown[] {
  return [
    event.id,
    event.ts,
    event.engineId,
    event.vendorId,
    event.accountId ?? null,
    event.accountUuid ?? null,
    event.modelId,
    event.inputTokens,
    event.outputTokens,
    event.cacheWriteTokens,
    event.cacheWrite1hTokens,
    event.cacheReadTokens,
    event.equivCostUsd ?? null,
    event.engineCostUsd ?? null,
    event.sessionId ?? null,
    event.messageId,
    event.source,
    // The three NOT NULL v18 columns mirror their SQL defaults here rather
    // than relying on them, so one statement covers every writer.
    event.accountKey ?? UNKNOWN_ACCOUNT_KEY,
    event.accountLabel ?? null,
    event.billingType ?? 'unknown',
    event.origin ?? 'session',
    event.parentRoutingId ?? null,
    event.apiCostUsd ?? null,
    event.billedCostUsd ?? null
  ]
}

/**
 * Insert a single usage event. Idempotent on message_id — duplicate inserts
 * (live turn + reconciler for the same turn) are silently dropped.
 */
export function insertUsageEvent(event: UsageEventInsert): void {
  const db = getDb()
  const inserted = db.prepare(INSERT_USAGE_EVENT_SQL).run(...usageEventParams(event)).changes
  if (inserted > 0) notifyUsageEventWritten()
}

/**
 * Batch-insert usage events. Each event is inserted idempotently; the batch
 * runs in a single transaction for efficiency.
 */
export function insertUsageEvents(events: UsageEventInsert[]): void {
  if (events.length === 0) return
  const db = getDb()
  const stmt = db.prepare(INSERT_USAGE_EVENT_SQL)
  // Wrap in a manual BEGIN/COMMIT for bulk efficiency. This is the same pattern
  // the reconciler will use in Pass 2 (bulk JSONL backfill).
  let inserted = 0
  db.prepare('BEGIN').run()
  try {
    for (const event of events) inserted += stmt.run(...usageEventParams(event)).changes
    db.prepare('COMMIT').run()
  } catch (err) {
    db.prepare('ROLLBACK').run()
    throw err
  }
  // After the COMMIT, so a subscriber that reads the table straight away sees
  // the rows it is being told about.
  if (inserted > 0) notifyUsageEventWritten()
}

/** Retrieve a single usage event by message_id (used in tests). */
export function getUsageEventByMessageId(messageId: string): UsageEventRow | undefined {
  const db = getDb()
  const row = db.prepare('SELECT * FROM usage_event WHERE message_id = ?').get(messageId) as
    UsageEventDbRow | undefined
  return row ? rowToUsageEvent(row) : undefined
}

/**
 * Retrieve all usage events with ts >= cutoff, ordered by ts ascending.
 * This is the source for the SQL-backed dashboard aggregation (Pass 2): the
 * block-grouping walk consumes a chronologically-sorted list, exactly like the
 * old JSONL scan did. Optionally filter by engineId.
 *
 * EVERY origin, dispatched turns included (ADR-071 §1): delegated work spends
 * the same account and the same rate-limit window as a session's own turn, and
 * the dashboard counts it. A caller that wants only one kind filters on
 * `origin` itself — there is no second, narrower reader to pick by accident.
 */
export function getUsageEventsSince(cutoffTs: number, engineId?: string): UsageEventRow[] {
  const db = getDb()
  const rows = engineId
    ? (db
        .prepare('SELECT * FROM usage_event WHERE ts >= ? AND engine_id = ? ORDER BY ts ASC')
        .all(cutoffTs, engineId) as UsageEventDbRow[])
    : (db
        .prepare('SELECT * FROM usage_event WHERE ts >= ? ORDER BY ts ASC')
        .all(cutoffTs) as UsageEventDbRow[])
  return rows.map(rowToUsageEvent)
}

// ---------------------------------------------------------------------------
// The hub cursor's reader (ADR-072 §2)
//
// `rowid`, and nothing else, because the hub's high-water mark has to be
// MONOTONIC: `id` is a random uuid and `ts` moves backwards every time the
// reconciler backfills a turn from a transcript. The three functions below are
// the only place in the app that names `usage_event`'s implicit rowid; every
// other reader is `ts`-keyed and stays that way.
// ---------------------------------------------------------------------------

/** A ledger row with the cursor value that orders it. */
export interface UsageEventCursorRow extends UsageEventRow {
  /** SQLite's implicit rowid — the hub's high-water mark, never displayed. */
  rowid: number
}

/**
 * The next `limit` rows after `rowid`, in rowid order.
 *
 * `unknown` rows are RETURNED, not filtered, even though ADR-072 §2 forbids
 * pushing them: the caller advances its cursor past whatever it read, and a row
 * the query hid would be a rowid the cursor could never pass. The skip is the
 * caller's, applied to the payload; the cursor moves either way.
 */
export function readUsageEventsAfterRowid(rowid: number, limit: number): UsageEventCursorRow[] {
  const db = getDb()
  const rows = db
    .prepare('SELECT rowid AS rowid, * FROM usage_event WHERE rowid > ? ORDER BY rowid ASC LIMIT ?')
    .all(rowid, limit) as Array<UsageEventDbRow & { rowid: number }>
  return rows.map((row) => ({ ...rowToUsageEvent(row), rowid: row.rowid }))
}

/**
 * The highest rowid in the ledger, or 0 when it is empty.
 *
 * Enabling sync USED to set the hub cursor to this (owner, 2026-09-21: start
 * fresh); the 2026-09-22 ruling in ADR-072 §2 replaced that with "every
 * attributed row is pushed, however old", so nothing seeds a cursor from it any
 * more and it is left as the plain ceiling over the ledger that it is.
 */
export function maxUsageEventRowid(): number {
  const db = getDb()
  const row = db.prepare('SELECT MAX(rowid) AS max_rowid FROM usage_event').get() as
    { max_rowid: number | null } | undefined
  return row?.max_rowid ?? 0
}

/** How many PUSHABLE rows sit past the cursor — attributed ones only (ADR-072 §2). */
export function countUsageEventsAfterRowid(rowid: number): number {
  const db = getDb()
  const row = db
    .prepare('SELECT COUNT(*) AS n FROM usage_event WHERE rowid > ? AND account_key <> ?')
    .get(rowid, UNKNOWN_ACCOUNT_KEY) as { n: number } | undefined
  return row?.n ?? 0
}

/**
 * The timestamp of the OLDEST ledger row, or null when the ledger is empty.
 *
 * `POST /v1/devices/self/resync` sends it, and the 90-day prune keeps moving it
 * forward — so a resync repairs at most the last 90 days on the hub and older
 * rows there are left alone. That is the designed bound (ADR-072 §2), not a
 * shortfall.
 */
export function oldestUsageEventTs(): number | null {
  const db = getDb()
  const row = db.prepare('SELECT MIN(ts) AS min_ts FROM usage_event').get() as
    { min_ts: number | null } | undefined
  return row?.min_ts ?? null
}

/**
 * The newest label each account key was last written under.
 *
 * `usage_bucket` carries no label — it is keyed by the machine-independent
 * account key and nothing else (ADR-071 §1), so the dashboard has to name its
 * accounts from somewhere. This is the second source it tries, after the limits
 * providers: a key this machine no longer holds credentials for still has the
 * email or the `<vendor> key …abcd` that the turns which spent it recorded.
 *
 * NEWEST, not any: a label is display-only and can change (an account renamed,
 * an organization added), and the latest one is what a person would recognise.
 * A key whose rows all carry a null label is absent rather than present-and-
 * empty, so a caller falls through to its own fallback instead of showing a
 * blank name. Bounded by `usage_event`'s 90-day retention, and served by
 * `idx_usage_event_account_key_ts`.
 */
export function latestAccountLabels(): Map<string, string> {
  const db = getDb()
  const rows = db
    .prepare(
      `SELECT e.account_key AS account_key, e.account_label AS account_label
         FROM usage_event e
         JOIN (SELECT account_key, MAX(ts) AS ts
                 FROM usage_event
                WHERE account_label IS NOT NULL
                GROUP BY account_key) newest
           ON newest.account_key = e.account_key AND newest.ts = e.ts
        WHERE e.account_label IS NOT NULL`
    )
    .all() as Array<{ account_key: string; account_label: string }>
  const labels = new Map<string, string>()
  // Two turns of one account can share the newest ts; the first of a tie wins,
  // as it does for a window sample.
  for (const row of rows) {
    if (!labels.has(row.account_key)) labels.set(row.account_key, row.account_label)
  }
  return labels
}

/** Count usage events (used in tests + reconciler diagnostics). */
export function countUsageEvents(): number {
  const db = getDb()
  return (db.prepare('SELECT COUNT(*) as n FROM usage_event').get() as { n: number }).n
}

// ---------------------------------------------------------------------------
// Window sample repository (Phase 7 — Pass 1)
// One row per usage-window observation (account_uuid + ts + used_percent +
// canonical_end). Used in Pass 2 for the WLS regression and block alignment.
// ---------------------------------------------------------------------------

interface WindowSampleDbRow {
  id: string
  ts: number
  account_uuid: string
  used_percent: number
  canonical_end: number
  account_key: string
  window_kind: string
  window_minutes: number | null
}

function rowToWindowSample(row: WindowSampleDbRow): WindowSampleRow {
  return {
    id: row.id,
    ts: row.ts,
    accountUuid: row.account_uuid,
    usedPercent: row.used_percent,
    canonicalEnd: row.canonical_end,
    accountKey: row.account_key,
    windowKind: row.window_kind,
    windowMinutes: row.window_minutes
  }
}

/**
 * Record a window-utilization sample. Each row captures one observation of
 * account_uuid + used_percent + canonical_end at timestamp ts.
 * No dedup key — multiple samples per window are normal (one per poll cycle).
 */
export function recordWindowSample(sample: WindowSampleRow): void {
  const db = getDb()
  db.prepare(
    `INSERT INTO usage_window_sample
       (id, ts, account_uuid, used_percent, canonical_end, account_key, window_kind, window_minutes)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    sample.id,
    sample.ts,
    sample.accountUuid,
    sample.usedPercent,
    sample.canonicalEnd,
    sample.accountKey,
    sample.windowKind,
    sample.windowMinutes
  )
}

/**
 * The NEWEST sample of every window kind this account key has one for.
 *
 * What an INACTIVE account's limits are answered from when the caller may not
 * spend a refresh grant on it (ADR-071 §6): the last thing we saw, with its own
 * `ts` so the reader can say how old it is. `unknown` is a real key here — the
 * bucket every pre-v21 row landed in — so callers that mean "this account" must
 * not pass it.
 */
export function latestWindowSamples(accountKey: string): WindowSampleRow[] {
  const db = getDb()
  const rows = db
    .prepare(
      `SELECT * FROM usage_window_sample s
        WHERE s.account_key = ?
          AND s.ts = (SELECT MAX(t.ts) FROM usage_window_sample t
                       WHERE t.account_key = s.account_key AND t.window_kind = s.window_kind)
        ORDER BY s.window_kind`
    )
    .all(accountKey) as WindowSampleDbRow[]
  // Two samples of one kind can share the newest ts (a poll that wrote both
  // halves of a window in the same millisecond); one row per kind is the
  // contract, so the first of a tie wins.
  const newest = new Map<string, WindowSampleRow>()
  for (const row of rows) {
    if (!newest.has(row.window_kind)) newest.set(row.window_kind, rowToWindowSample(row))
  }
  return [...newest.values()]
}

/**
 * Retrieve the MOST RECENT `limit` window samples for an account, returned in
 * ascending ts order (used in tests + Pass 2 WLS).
 *
 * M-DB2: this selects DESC + reverses (rather than `ORDER BY ts ASC LIMIT`).
 * usage_window_sample is never pruned per-window and accumulates one row per
 * poll cycle, so past `limit` lifetime samples an ASC LIMIT returns the OLDEST
 * rows and the ACTIVE window's samples (needed by buildDbProjectionSamples,
 * which filters on `canonicalEnd === currentWindowEnd`) never appear — the WLS
 * projection then silently falls back to the in-memory ring forever. Taking the
 * newest `limit` guarantees the current window is always represented; reversing
 * restores the ascending contract callers expect.
 *
 * FIVE-HOUR SAMPLES ONLY. The table held nothing else until v21; it now holds
 * the weekly and per-model series too, and this `limit` is a budget — sharing it
 * across four kinds would quarter the 5-hour history the projection regresses
 * over, on exactly the accounts (Max, with scoped weeklies) that have the most
 * of it. The projection means the 5-hour window, so it says so.
 */
export function getWindowSamples(accountUuid: string, limit = 100): WindowSampleRow[] {
  const db = getDb()
  const rows = db
    .prepare(
      `SELECT * FROM usage_window_sample
        WHERE account_uuid = ? AND window_kind = '5h'
        ORDER BY ts DESC LIMIT ?`
    )
    .all(accountUuid, limit) as WindowSampleDbRow[]
  // Reverse the DESC page back to ascending ts for consumers.
  return rows.reverse().map(rowToWindowSample)
}

// ---------------------------------------------------------------------------
// Usage-table pruning (M-DB3)
// usage_event and usage_window_sample were never pruned in production and grew
// without bound. Both are only ever READ over recent horizons, so we sweep the
// rest on a bounded, once-per-open cadence (see getDb) — never per-insert.
// ---------------------------------------------------------------------------

const MS_PER_DAY = 24 * 60 * 60 * 1000
// usage_event is read only at a 7-day lookback (block-usage's getUsageEventsSince
// callers) and older hours live durably in usage_bucket, so 90d is a very
// conservative floor that keeps well over a week of margin for the reconciler.
const USAGE_EVENT_RETENTION_DAYS = 90
// usage_window_sample is read as the newest-N per account for the ACTIVE (a few
// hours old) window, so 30d never risks the current window while capping growth.
const WINDOW_SAMPLE_RETENTION_DAYS = 30

/**
 * Prune the unbounded usage tables (M-DB3). Deletes usage_event rows older than
 * `usageEventDays` (default 90) and usage_window_sample rows older than
 * `windowSampleDays` (default 30). Both retentions far exceed every read path,
 * so the current 5h window's samples (M-DB2) and the 7d event scan window always
 * survive. A bounded periodic sweep — run once per DB open, never per-insert.
 * Returns the delete counts for diagnostics/tests. Idempotent (a second call
 * with the same clock deletes nothing).
 *
 * `usage_bucket` is NEVER pruned: it is the durable history the 90-day event
 * retention exists to make affordable (ADR-071 §1), and an hour's bucket cannot
 * be rebuilt once its events are gone.
 */
export function pruneUsageTables(
  now: number = Date.now(),
  retention: { usageEventDays?: number; windowSampleDays?: number } = {}
): { usageEventsDeleted: number; windowSamplesDeleted: number } {
  const db = getDb()
  const eventCutoff = now - (retention.usageEventDays ?? USAGE_EVENT_RETENTION_DAYS) * MS_PER_DAY
  const wsCutoff = now - (retention.windowSampleDays ?? WINDOW_SAMPLE_RETENTION_DAYS) * MS_PER_DAY
  const e = db.prepare('DELETE FROM usage_event WHERE ts < ?').run(eventCutoff)
  const w = db.prepare('DELETE FROM usage_window_sample WHERE ts < ?').run(wsCutoff)
  return { usageEventsDeleted: e.changes, windowSamplesDeleted: w.changes }
}

// ---------------------------------------------------------------------------
// Usage bucket repository (ADR-071 §1 — hourly buckets, kept forever)
//
// `usage_bucket` is the durable half of the metering store: `usage_event` is
// pruned at 90 days, so a bucket is what a chart still has after that. One row
// per (hour, account, billing type, engine, vendor, model, origin), recomputed
// from the ledger for the recent hours and never touched again once the rollup
// window has passed them by (see BlockUsageService.rollupUsageBucketsFromDb).
//
// Hourly and in UTC, because a bucket outlives the machine that wrote it:
// ADR-072's hub holds this same table from several machines, and only a UTC
// hour can be grouped into the local day of whoever is looking.
//
// NEVER expose the raw db.
// ---------------------------------------------------------------------------

/** One hourly usage bucket. */
export interface UsageBucketRow {
  /** Start of the hour, in ms since the epoch, floored in UTC. */
  hourUtc: number
  accountKey: string
  billingType: BillingType
  engineId: string
  vendorId: string
  modelId: string
  origin: UsageOrigin
  inputTokens: number
  outputTokens: number
  cacheWriteTokens: number
  /** The 1h-TTL SUBSET of cacheWriteTokens — not additive with it. */
  cacheWrite1hTokens: number
  cacheReadTokens: number
  /** Sum of the KNOWN `api_cost_usd` values in the hour. */
  apiCostUsd: number
  /** Sum of the KNOWN `billed_cost_usd` values in the hour. */
  billedCostUsd: number
  /**
   * Sum of `api_cost_usd` over the hour's rows that recorded NO bill — the
   * `api` half of the per-row `billed ?? api` rule, so that
   * `billedCostUsd + unbilledApiCostUsd` is the hour's Σ(billed ?? api).
   * A row with neither figure is in `unknownApiCostCount` alone.
   */
  unbilledApiCostUsd: number
  /** How many of `requestCount` turns had no API-equivalent cost at all. */
  unknownApiCostCount: number
  /** How many of `requestCount` turns had no known bill. */
  unknownBilledCostCount: number
  requestCount: number
  /** 'rollup' — recomputed from usage_event; 'seed' — migrated from daily_usage. */
  source: 'rollup' | 'seed'
  /** Monotonic revision, stamped by the write. ADR-072 pulls "since rev". */
  rev: number
}

/** A bucket as a WRITER hands it over — the store issues the `rev`. */
export type UsageBucketWrite = Omit<UsageBucketRow, 'rev'>

interface UsageBucketDbRow {
  hour_utc: number
  account_key: string
  billing_type: string
  engine_id: string
  vendor_id: string
  model_id: string
  origin: string
  input_tokens: number
  output_tokens: number
  cache_write_tokens: number
  cache_write_1h_tokens: number
  cache_read_tokens: number
  api_cost_usd: number
  billed_cost_usd: number
  unbilled_api_cost_usd: number
  unknown_api_cost_count: number
  unknown_billed_cost_count: number
  request_count: number
  source: string
  rev: number
}

function rowToUsageBucket(row: UsageBucketDbRow): UsageBucketRow {
  return {
    hourUtc: row.hour_utc,
    accountKey: row.account_key,
    // Both are stored strings and can carry a value this build has no name
    // for — the cost rule's `default` branch is the fallback, as for a row.
    billingType: row.billing_type as BillingType,
    engineId: row.engine_id,
    vendorId: row.vendor_id,
    modelId: row.model_id,
    origin: row.origin as UsageOrigin,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    cacheWriteTokens: row.cache_write_tokens,
    cacheWrite1hTokens: row.cache_write_1h_tokens,
    cacheReadTokens: row.cache_read_tokens,
    apiCostUsd: row.api_cost_usd,
    billedCostUsd: row.billed_cost_usd,
    unbilledApiCostUsd: row.unbilled_api_cost_usd,
    unknownApiCostCount: row.unknown_api_cost_count,
    unknownBilledCostCount: row.unknown_billed_cost_count,
    requestCount: row.request_count,
    source: row.source as 'rollup' | 'seed',
    rev: row.rev
  }
}

const UPSERT_USAGE_BUCKET_SQL = `
  INSERT INTO usage_bucket (
    hour_utc, account_key, billing_type, engine_id, vendor_id, model_id, origin,
    input_tokens, output_tokens, cache_write_tokens, cache_write_1h_tokens,
    cache_read_tokens, api_cost_usd, billed_cost_usd, unbilled_api_cost_usd,
    unknown_api_cost_count, unknown_billed_cost_count,
    request_count, source, rev
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(hour_utc, account_key, billing_type, engine_id, vendor_id, model_id, origin)
  DO UPDATE SET
    input_tokens              = excluded.input_tokens,
    output_tokens             = excluded.output_tokens,
    cache_write_tokens        = excluded.cache_write_tokens,
    cache_write_1h_tokens     = excluded.cache_write_1h_tokens,
    cache_read_tokens         = excluded.cache_read_tokens,
    api_cost_usd              = excluded.api_cost_usd,
    billed_cost_usd           = excluded.billed_cost_usd,
    unbilled_api_cost_usd     = excluded.unbilled_api_cost_usd,
    unknown_api_cost_count    = excluded.unknown_api_cost_count,
    unknown_billed_cost_count = excluded.unknown_billed_cost_count,
    request_count             = excluded.request_count,
    source                    = excluded.source,
    rev                       = excluded.rev
`

/**
 * The next revision number, from the one-row counter, consumed inside the
 * writing transaction.
 *
 * A COUNTER, not `MAX(rev) + 1` over the buckets themselves. One process owns
 * this database, so either would be race-free, and the MAX is the smaller
 * mechanism — but it is not monotonic: delete every row (the seed cleanup can,
 * on a database whose buckets are all seeds) and the maximum falls back to
 * zero, so the next write REUSES a revision a puller has already seen and its
 * "everything since rev N" silently skips those rows. Monotonicity is the whole
 * contract (ADR-072 §3), and a counter is the only thing that keeps it across a
 * delete.
 */
function nextUsageBucketRev(db: SqliteDatabase): number {
  const row = db.prepare('SELECT next_rev FROM usage_bucket_rev WHERE id = 1').get() as
    { next_rev: number } | undefined
  const rev = row?.next_rev ?? 1
  db.prepare('INSERT OR REPLACE INTO usage_bucket_rev (id, next_rev) VALUES (1, ?)').run(rev + 1)
  return rev
}

/**
 * Replace a set of buckets, all under ONE fresh `rev`, in a single transaction.
 * Returns the rev they were written under (0 when there was nothing to write).
 */
export function upsertUsageBuckets(rows: UsageBucketWrite[]): number {
  if (rows.length === 0) return 0
  const db = getDb()
  db.prepare('BEGIN').run()
  try {
    const rev = nextUsageBucketRev(db)
    const stmt = db.prepare(UPSERT_USAGE_BUCKET_SQL)
    for (const r of rows) {
      stmt.run(
        r.hourUtc,
        r.accountKey,
        r.billingType,
        r.engineId,
        r.vendorId,
        r.modelId,
        r.origin,
        r.inputTokens,
        r.outputTokens,
        r.cacheWriteTokens,
        r.cacheWrite1hTokens,
        r.cacheReadTokens,
        r.apiCostUsd,
        r.billedCostUsd,
        r.unbilledApiCostUsd,
        r.unknownApiCostCount,
        r.unknownBilledCostCount,
        r.requestCount,
        r.source,
        rev
      )
    }
    db.prepare('COMMIT').run()
    return rev
  } catch (err) {
    db.prepare('ROLLBACK').run()
    throw err
  }
}

/**
 * Buckets at or after `sinceHourUtc`, oldest hour first (the chart's source).
 *
 * Bounded on purpose: buckets are hourly and kept forever, so an all-time read
 * grows without limit behind a chart that shows a fixed window. `idx_usage_
 * bucket_hour` serves the range. Pass 0 for everything.
 */
export function getUsageBucketsSince(sinceHourUtc: number): UsageBucketRow[] {
  const db = getDb()
  const rows = db
    .prepare('SELECT * FROM usage_bucket WHERE hour_utc >= ? ORDER BY hour_utc ASC')
    .all(sinceHourUtc) as UsageBucketDbRow[]
  return rows.map(rowToUsageBucket)
}

/**
 * Drop the SEED buckets sitting at the given hours.
 *
 * A seed bucket is a whole day of the retired `daily_usage` table parked at
 * midday UTC (migration v20). The rollup recomputes whole LOCAL DAYS from the
 * ledger, so the moment it covers a day, that day's seed is a second, coarser
 * copy of the same spend — and the chart would add the two together. The rollup
 * passes the midday instant of each day it has just rebuilt; only `source =
 * 'seed'` rows are touched, so a rollup bucket that happens to sit at midday is
 * safe.
 */
export function deleteSeedUsageBuckets(hourUtcs: number[]): void {
  if (hourUtcs.length === 0) return
  const db = getDb()
  const stmt = db.prepare("DELETE FROM usage_bucket WHERE source = 'seed' AND hour_utc = ?")
  db.prepare('BEGIN').run()
  try {
    for (const hour of hourUtcs) stmt.run(hour)
    db.prepare('COMMIT').run()
  } catch (err) {
    db.prepare('ROLLBACK').run()
    throw err
  }
}

// ---------------------------------------------------------------------------
// Window-value repository (ADR-071 §7)
//
// The SQL half of `usage-window-ledger.ts`, which owns the RULE: what a window
// spans, which windows a recompute touches, when one closes, and what the
// derived figures are. Nothing here decides any of that — these are the four
// statements the rule needs, kept beside every other repository because `getDb`
// is module-private. `UsageWindowRow` itself lives in `shared/types.ts`: the
// dashboard reads these rows over IPC, and the renderer may not import `core/`.
// ---------------------------------------------------------------------------

interface UsageWindowDbRow {
  account_key: string
  window_kind: string
  canonical_end: number
  window_start: number
  peak_percent: number
  api_cost_usd: number
  billed_cost_usd: number
  unknown_cost_count: number
  input_tokens: number
  output_tokens: number
  cache_write_tokens: number
  cache_read_tokens: number
  sample_count: number
  closed: number
  updated_at: number
  window_minutes: number | null
}

function rowToUsageWindow(row: UsageWindowDbRow): UsageWindowRow {
  return {
    accountKey: row.account_key,
    windowKind: row.window_kind,
    canonicalEnd: row.canonical_end,
    windowStart: row.window_start,
    windowMinutes: row.window_minutes,
    peakPercent: row.peak_percent,
    apiCostUsd: row.api_cost_usd,
    billedCostUsd: row.billed_cost_usd,
    unknownCostCount: row.unknown_cost_count,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    cacheWriteTokens: row.cache_write_tokens,
    cacheReadTokens: row.cache_read_tokens,
    sampleCount: row.sample_count,
    closed: row.closed !== 0,
    updatedAt: row.updated_at
  }
}

/** The identity of a window, plus what its samples say about it. */
export interface WindowSampleGroup {
  accountKey: string
  windowKind: string
  canonicalEnd: number
  peakPercent: number
  sampleCount: number
  /**
   * The length the samples of this window state, or null when none does.
   * `MAX` rather than a pick: SQLite's aggregate skips NULLs, so a window
   * sampled once before v25 and once after knows its length from the newer row.
   */
  windowMinutes: number | null
}

/**
 * Every window the samples since `sinceTs` name, with the peak each one saw.
 *
 * `unknown` is excluded for the reason migration v22 gives: it is one bucket
 * shared by every account whose identity was never captured, so a peak over it
 * belongs to no account.
 */
export function windowSampleGroups(sinceTs: number): WindowSampleGroup[] {
  const db = getDb()
  const rows = db
    .prepare(
      `SELECT account_key, window_kind, canonical_end,
              MAX(used_percent) AS peak_percent,
              COUNT(*) AS sample_count,
              MAX(window_minutes) AS window_minutes
         FROM usage_window_sample
        WHERE account_key <> 'unknown' AND ts >= ?
        GROUP BY account_key, window_kind, canonical_end`
    )
    .all(sinceTs) as Array<{
    account_key: string
    window_kind: string
    canonical_end: number
    peak_percent: number
    sample_count: number
    window_minutes: number | null
  }>
  return rows.map((r) => ({
    accountKey: r.account_key,
    windowKind: r.window_kind,
    canonicalEnd: r.canonical_end,
    peakPercent: r.peak_percent,
    sampleCount: r.sample_count,
    windowMinutes: r.window_minutes
  }))
}

/**
 * Create rows for windows that have none, leaving every existing row alone.
 *
 * `OR IGNORE` is the whole point: a window already in the table keeps the sums
 * it has, and a CLOSED one is not resurrected by a late sample.
 */
export function insertMissingUsageWindows(
  windows: ReadonlyArray<
    Pick<
      UsageWindowRow,
      'accountKey' | 'windowKind' | 'canonicalEnd' | 'windowStart' | 'windowMinutes'
    >
  >
): number {
  if (windows.length === 0) return 0
  const db = getDb()
  const stmt = db.prepare(
    `INSERT OR IGNORE INTO usage_window
       (account_key, window_kind, canonical_end, window_start, window_minutes)
     VALUES (?, ?, ?, ?, ?)`
  )
  let inserted = 0
  db.prepare('BEGIN').run()
  try {
    for (const w of windows) {
      inserted += stmt.run(
        w.accountKey,
        w.windowKind,
        w.canonicalEnd,
        w.windowStart,
        w.windowMinutes
      ).changes
    }
    db.prepare('COMMIT').run()
  } catch (err) {
    db.prepare('ROLLBACK').run()
    throw err
  }
  return inserted
}

/** Every window still open — the set a recompute is allowed to touch. */
export function getOpenUsageWindows(): UsageWindowRow[] {
  const db = getDb()
  const rows = db
    .prepare('SELECT * FROM usage_window WHERE closed = 0 ORDER BY canonical_end ASC')
    .all() as UsageWindowDbRow[]
  return rows.map(rowToUsageWindow)
}

/** Windows matching the filter, newest end first. Closed windows included — they ARE the history. */
export function listUsageWindows(
  opts: { accountKey?: string; kind?: string; sinceTs?: number } = {}
): UsageWindowRow[] {
  const db = getDb()
  const clauses: string[] = ['canonical_end >= ?']
  const params: Array<string | number> = [opts.sinceTs ?? 0]
  if (opts.accountKey !== undefined) {
    clauses.push('account_key = ?')
    params.push(opts.accountKey)
  }
  if (opts.kind !== undefined) {
    clauses.push('window_kind = ?')
    params.push(opts.kind)
  }
  const rows = db
    .prepare(
      `SELECT * FROM usage_window
        WHERE ${clauses.join(' AND ')}
        ORDER BY canonical_end DESC, account_key ASC, window_kind ASC`
    )
    .all(...params) as UsageWindowDbRow[]
  return rows.map(rowToUsageWindow)
}

/** Replace the value rows a recompute has just rebuilt. */
export function upsertUsageWindows(rows: ReadonlyArray<UsageWindowRow>): void {
  if (rows.length === 0) return
  const db = getDb()
  const stmt = db.prepare(
    `INSERT INTO usage_window (
       account_key, window_kind, canonical_end, window_start, peak_percent,
       api_cost_usd, billed_cost_usd, unknown_cost_count,
       input_tokens, output_tokens, cache_write_tokens, cache_read_tokens,
       sample_count, closed, updated_at, window_minutes
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(account_key, window_kind, canonical_end) DO UPDATE SET
       window_start       = excluded.window_start,
       window_minutes     = excluded.window_minutes,
       peak_percent       = excluded.peak_percent,
       api_cost_usd       = excluded.api_cost_usd,
       billed_cost_usd    = excluded.billed_cost_usd,
       unknown_cost_count = excluded.unknown_cost_count,
       input_tokens       = excluded.input_tokens,
       output_tokens      = excluded.output_tokens,
       cache_write_tokens = excluded.cache_write_tokens,
       cache_read_tokens  = excluded.cache_read_tokens,
       sample_count       = excluded.sample_count,
       closed             = excluded.closed,
       updated_at         = excluded.updated_at`
  )
  db.prepare('BEGIN').run()
  try {
    for (const r of rows) {
      stmt.run(
        r.accountKey,
        r.windowKind,
        r.canonicalEnd,
        r.windowStart,
        r.peakPercent,
        r.apiCostUsd,
        r.billedCostUsd,
        r.unknownCostCount,
        r.inputTokens,
        r.outputTokens,
        r.cacheWriteTokens,
        r.cacheReadTokens,
        r.sampleCount,
        r.closed ? 1 : 0,
        r.updatedAt,
        r.windowMinutes
      )
    }
    db.prepare('COMMIT').run()
  } catch (err) {
    db.prepare('ROLLBACK').run()
    throw err
  }
}

/** The cost and token columns of one account's turns, for a half-open `[startTs, endTs)` span. */
export interface LedgerCostRow {
  apiCostUsd: number | null
  billedCostUsd: number | null
  inputTokens: number
  outputTokens: number
  cacheWriteTokens: number
  cacheReadTokens: number
}

/**
 * One account's ledger rows inside a window, ALL origins (ADR-071 §1): a
 * dispatched turn and a subagent's turn spend the same subscription as the
 * session's own, so all three count toward what the window delivered.
 *
 * HALF-OPEN on purpose. `canonical_end` is the next window's start, so a row
 * exactly at it belongs to that window and to this one it would be a double
 * count.
 *
 * ROWS, NOT `SUM()`. A SQL sum skips a NULL silently, so it cannot tell "no
 * turns" from "no turn could be priced", and it would absorb a non-finite REAL
 * as if it were a figure. The caller adds the finite values and COUNTS the rest
 * (ADR-030), which needs the rows one at a time.
 *
 * `cache_write_1h_tokens` is deliberately absent: it is the 1h-TTL SUBSET of
 * `cache_write_tokens`, so summing both would count those tokens twice.
 */
export function getLedgerCostRows(
  accountKey: string,
  startTs: number,
  endTs: number
): LedgerCostRow[] {
  const db = getDb()
  const rows = db
    .prepare(
      `SELECT api_cost_usd, billed_cost_usd,
              input_tokens, output_tokens, cache_write_tokens, cache_read_tokens
         FROM usage_event
        WHERE account_key = ? AND ts >= ? AND ts < ?`
    )
    .all(accountKey, startTs, endTs) as Array<{
    api_cost_usd: number | null
    billed_cost_usd: number | null
    input_tokens: number
    output_tokens: number
    cache_write_tokens: number
    cache_read_tokens: number
  }>
  return rows.map((r) => ({
    apiCostUsd: r.api_cost_usd,
    billedCostUsd: r.billed_cost_usd,
    inputTokens: r.input_tokens,
    outputTokens: r.output_tokens,
    cacheWriteTokens: r.cache_write_tokens,
    cacheReadTokens: r.cache_read_tokens
  }))
}

// ---------------------------------------------------------------------------
// The one-shot Claude identity re-key (S2e)
//
// The SQL half of `claude-account-identity.ts`, which owns the RULE — which
// rows moved to the wrong account, how far back, and when the repair may run.
// Nothing here decides any of that; it is the four statements the rule needs,
// in one transaction, because a half-applied re-key would leave the ledger and
// the buckets disagreeing about the same hours.
// ---------------------------------------------------------------------------

/** What the rule hands over: where the rows are, and where they belong. */
export interface ClaudeIdentityRepairPlan {
  /** The account key the rows were wrongly written under. */
  staleKey: string
  /** The account they actually belong to. */
  accountKey: string
  accountLabel: string | null
  accountUuid: string
  billingType: BillingType
  /** Rows at or after this instant move; earlier ones predate the mistake. */
  since: number
  /** `since` floored to its hour — the first bucket the span covers. */
  bucketSinceHourUtc: number
  /**
   * The first hour a bucket may be DELETED at: the rollup's own reach. Deleting
   * an hour it will never rebuild would simply lose that hour's spend, so a
   * span older than the rollup's window keeps its (mis-keyed) buckets and the
   * caller reports how many were left behind.
   */
  bucketDeleteFromHourUtc: number
}

export interface ClaudeIdentityRepairCounts {
  events: number
  samples: number
  windows: number
  buckets: number
  bucketsLeftBehind: number
}

/**
 * Move one account's rows onto another key, for a time span, atomically.
 *
 * `usage_event` and `usage_window_sample` are UPDATED — they are the record of
 * what happened and only their attribution was wrong. `usage_window` and
 * `usage_bucket` are DELETED instead, because both are DERIVED: the next
 * `recomputeUsageWindows` re-seeds a window from the re-keyed samples, and the
 * next rollup rebuilds an hour from the re-keyed ledger. Updating a
 * `usage_window` row's key would also collide with the primary key whenever the
 * correct account already owns that window.
 */
export function repairClaudeAccountKey(plan: ClaudeIdentityRepairPlan): ClaudeIdentityRepairCounts {
  const db = getDb()
  db.prepare('BEGIN').run()
  try {
    // ENGINE-FILTERED, unlike the three below: `usage_event` is the one table
    // holding other engines' rows, and only Claude's attribution was read off
    // the shared file.
    const events = db
      .prepare(
        `UPDATE usage_event
            SET account_key  = ?,
                account_label = ?,
                account_uuid  = ?,
                billing_type  = ?
          WHERE engine_id = 'claude' AND account_key = ? AND ts >= ?`
      )
      .run(
        plan.accountKey,
        plan.accountLabel,
        plan.accountUuid,
        plan.billingType,
        plan.staleKey,
        plan.since
      ).changes

    const samples = db
      .prepare(
        `UPDATE usage_window_sample
            SET account_key = ?, account_uuid = ?
          WHERE account_key = ? AND ts >= ?`
      )
      .run(plan.accountKey, plan.accountUuid, plan.staleKey, plan.since).changes

    const windows = db
      .prepare('DELETE FROM usage_window WHERE account_key = ? AND canonical_end >= ?')
      .run(plan.staleKey, plan.since).changes

    const leftBehind = db
      .prepare(
        `SELECT COUNT(*) AS n FROM usage_bucket
          WHERE account_key = ? AND hour_utc >= ? AND hour_utc < ?`
      )
      .get(plan.staleKey, plan.bucketSinceHourUtc, plan.bucketDeleteFromHourUtc) as { n: number }

    const buckets = db
      .prepare('DELETE FROM usage_bucket WHERE account_key = ? AND hour_utc >= ?')
      .run(plan.staleKey, plan.bucketDeleteFromHourUtc).changes

    db.prepare('COMMIT').run()
    return { events, samples, windows, buckets, bucketsLeftBehind: leftBehind.n }
  } catch (err) {
    db.prepare('ROLLBACK').run()
    throw err
  }
}

// ---------------------------------------------------------------------------
// Dispatched-turn readers (ADR-033 M4-B, on ADR-071 §1's ledger)
//
// `dispatched_usage` is gone (migration v20). A dispatched turn is a
// `usage_event` row with `origin = 'dispatch'` and the dispatching session in
// `parent_routing_id` — the same two facts the old table's `from_routing_id`
// and its separateness carried, plus the token split, the account, the billing
// type and both costs it had nowhere to put.
//
// Both readers keep the shapes their callers already consume (the Delegated
// section over IPC, and the per-session dispatched-cost breakdown), so nothing
// above them changed. What changed is the money: a dispatched turn's cost is
// now whatever the ONE cost rule says for its billing type, like every other
// row, instead of a figure the dispatcher resolved and stored on its own.
// ---------------------------------------------------------------------------

/**
 * A dispatched row's target model as the dispatcher ENCODED it, rebuilt from
 * the vendor and model the ledger stores separately.
 *
 * `dispatchModelRef` split it on the way in (`engineMeta.decodeModelValue`),
 * and the callers of both readers key on the encoded form — the session
 * breakdown merges these rows with the LIVE ones `addDispatchedCost` records
 * under exactly that string, so a decoded id here would split one target into
 * two rows after a resume.
 *
 * The round trip is exact because the WRITE side canonicalises first
 * (`canonicalDispatchModel`): opencode and pi decode a bare id to their default
 * vendor, so an uncanonicalised `gpt-5-codex` would come back out of here as
 * `opencode/gpt-5-codex` and be the very second row this function exists to
 * prevent. A row written before that canonicalisation shipped — or by an engine
 * whose encoding changed — can still differ, and the live half is what moves in
 * that case, not this.
 *
 * `ENGINE_META` rather than `engineMeta()`, because an engine id this build has
 * never heard of must read back verbatim, not throw inside a DB read.
 */
function dispatchTargetModel(engineId: string, vendorId: string, modelId: string): string {
  const meta = ENGINE_META[engineId as keyof typeof ENGINE_META]
  if (!meta) return modelId
  return meta.encodeModelValue({ engineId: engineId as EngineId, vendorId, modelId })
}

/** The ledger columns both dispatched-turn readers need. */
interface DispatchLedgerDbRow {
  engine_id: string
  vendor_id: string
  model_id: string
  billing_type: string
  input_tokens: number
  output_tokens: number
  cache_write_tokens: number
  cache_read_tokens: number
  api_cost_usd: number | null
  billed_cost_usd: number | null
}

/** The display cost of one dispatched row, or null when nothing could price it. */
function dispatchRowCostUsd(row: DispatchLedgerDbRow): number | null {
  return displayCostFromRow({
    billingType: row.billing_type as BillingType,
    apiCostUsd: row.api_cost_usd,
    billedCostUsd: row.billed_cost_usd
  })
}

const DISPATCH_LEDGER_COLUMNS = `engine_id, vendor_id, model_id, billing_type,
  input_tokens, output_tokens, cache_write_tokens, cache_read_tokens,
  api_cost_usd, billed_cost_usd`

// ---------------------------------------------------------------------------
// Slice C — cross-engine dispatched cost in the dispatching session's own
// cost breakdown (TopBar tooltip). Scoped to ONE dispatching session, for
// BaseSession.seedDispatchedCosts()'s durability-across-reloads seed.
// ---------------------------------------------------------------------------

/**
 * Per-(targetEngine, targetModel) cost totals for ONE dispatching session,
 * UNPRICED turns excluded — a turn that recorded no resolvable cost adds
 * nothing, and a target whose every turn was unpriced gets no row at all
 * rather than a spurious $0 group. Feeds BaseSession.seedDispatchedCosts() on
 * session construction/resume so a reloaded session's dispatched-cost
 * breakdown survives instead of resetting to zero (parity with Slice B's
 * costBaseUsd seeding).
 */
export function dispatchedCostsByRouting(
  fromRoutingId: string
): Array<{ targetEngine: string; targetModel: string; costUsd: number }> {
  const db = getDb()
  const rows = db
    .prepare(
      `SELECT ${DISPATCH_LEDGER_COLUMNS}
       FROM usage_event
       WHERE origin = 'dispatch' AND parent_routing_id = ?`
    )
    .all(fromRoutingId) as DispatchLedgerDbRow[]

  const byTarget = new Map<string, { targetEngine: string; targetModel: string; costUsd: number }>()
  for (const row of rows) {
    const costUsd = dispatchRowCostUsd(row)
    if (costUsd === null) continue
    const targetModel = dispatchTargetModel(row.engine_id, row.vendor_id, row.model_id)
    const key = `${row.engine_id}|${targetModel}`
    const agg = byTarget.get(key)
    if (agg) agg.costUsd += costUsd
    else byTarget.set(key, { targetEngine: row.engine_id, targetModel, costUsd })
  }
  return [...byTarget.values()]
}

/**
 * The same rename for `usage_event.parent_routing_id` (ADR-071 §1). A `child`
 * or `dispatch` row names the session that spawned the work, and a subagent
 * turn can finish while the session is still on its renderer-minted temporary
 * id — so without this the row keeps pointing at an id that no longer exists
 * and its spend can never be traced back to the session that caused it.
 */
export function renameUsageEventParent(oldRoutingId: string, newRoutingId: string): void {
  const db = getDb()
  db.prepare('UPDATE usage_event SET parent_routing_id = ? WHERE parent_routing_id = ?').run(
    newRoutingId,
    oldRoutingId
  )
}

// ---------------------------------------------------------------------------
// Remote-server config repository (Phase 1 — persisted remote-server config)
// Single-row table (id fixed to 1). password_salt/password_hash/kdf_params
// NEVER cross IPC (see remote:get-config in main/index.ts) — they're read
// here only by remote-auth.ts (credential verification) and the accessors
// below. setRemoteConfig/setRemotePassword each preserve the columns owned
// by the OTHER accessor (read-modify-write against the current row).
// ---------------------------------------------------------------------------

/**
 * Default pinned `tailscale serve` HTTPS port (ADR-042) — mirrors the v8 column
 * default. 443 is what makes the URL a bare `https://<node>.ts.net`.
 */
export const DEFAULT_TLS_HTTPS_PORT = 443

/**
 * Default idle window for a stepped-up `shell` grant, in minutes (ADR-052
 * decision 5 / security.md §"Grant decay"). Mirrors the v10 column default.
 */
export const DEFAULT_SHELL_GRANT_IDLE_MINUTES = 10

/**
 * Defaults for the ADR-054 step-up columns. Mirrors of the v12 column defaults,
 * used by the in-code COALESCE for rows written before that migration.
 */
export const DEFAULT_STEP_UP_TIER: StepUpTier = 'medium'
export const DEFAULT_STEP_UP_MUTATION_IDLE_MINUTES = 60
export const DEFAULT_SESSION_MAX_AGE_HOURS = 4

/**
 * The closed vocabulary of STORABLE policy values, as a runtime value — the IPC
 * validator and the row mapper both need to test membership, and duplicating the
 * literals is how a mode would end up accepted in one place and rejected in the
 * other.
 *
 * `password` is deliberately ABSENT even though it is a legal
 * {@link RemoteAuthPolicy}: it is what AUTO resolves to with nothing enrolled,
 * never something an operator pins. Pinning it would mean "keep accepting a
 * password after I enrol a passkey", which is what `passwordBreakGlass` already
 * says, on a knob that already exists.
 *
 * `passkey-for-grants` was removed by ADR-054 and `legacy` by ADR-056 (migrations
 * v12 and v13 rewrite the stored rows); neither is accepted on the write path any
 * more, which is what stops a client re-creating a value the code no longer
 * branches on.
 */
export const REMOTE_AUTH_POLICIES: readonly RemoteAuthPolicy[] = ['passkey-always', 'off']

/** The closed step-up tier vocabulary, same single-source reasoning. */
export const STEP_UP_TIERS: readonly StepUpTier[] = ['strong', 'medium', 'off']

/**
 * Parse `remote_config.auth_policy`. Fails to AUTO (`null`), never to `off`:
 * the master switch must only ever be reachable by an explicit, audited write.
 */
export function parseAuthPolicy(raw: string | null | undefined): RemoteAuthPolicy | null {
  if (raw == null) return null
  return (REMOTE_AUTH_POLICIES as readonly string[]).includes(raw)
    ? (raw as RemoteAuthPolicy)
    : null
}

/**
 * Parse `remote_config.step_up_tier`. Fails CLOSED-ish to `medium`, never to
 * `off`: a corrupt or hand-edited value must land on the default posture rather
 * than silently disable every freshness check. There is no AUTO here — unlike
 * the auth policy, the tier has a real default rather than a resolved one.
 */
export function parseStepUpTier(raw: string | null | undefined): StepUpTier {
  if (raw == null) return DEFAULT_STEP_UP_TIER
  return (STEP_UP_TIERS as readonly string[]).includes(raw)
    ? (raw as StepUpTier)
    : DEFAULT_STEP_UP_TIER
}

interface RemoteConfigDbRow {
  id: number
  port: number
  bind_host: string | null
  autostart: number
  tls_mode: number
  tls_https_port: number
  last_serve_https_port: number | null
  last_serve_local_port: number | null
  allow_terminal: number
  shell_grant_idle_minutes: number
  auth_policy: string | null
  password_break_glass: number
  /**
   * DEAD since migration v13 (ADR-056 retired the ambient tailnet grant the
   * exemption named). Still SELECTed by `SELECT *` and still written by its
   * column default, never read or set by any code path. Declared optional so the
   * mapper stays honest about the fact that nothing depends on it.
   */
  passkey_tailnet_exempt?: number
  /**
   * Persistent LAN channel key, 32 bytes hex, or NULL until the first start that
   * serves a non-loopback bind (ADR-056 item C). A SECRET — it never reaches
   * `sanitizedRemoteConfig` / `authcfg:get`.
   */
  lan_e2e_key: string | null
  /** ADR-064 (v14). Host-side master switch for the `ide` capability, 0/1. */
  allow_ide: number
  /**
   * ADR-064 (v14). Optional override for the VS Code CLI the host spawns, or
   * NULL for auto-detection. HOST-ANCHORED because the host EXECUTES it.
   */
  ide_cli_path: string | null
  step_up_tier: string | null
  step_up_mutation_idle_minutes: number
  session_max_age_hours: number
  audit_retention_days: number
  password_salt: string | null
  password_hash: string | null
  kdf_params: string | null
  password_updated_at: number | null
  updated_at: number
}

export interface RemoteConfigRow {
  port: number
  bindHost: string | null
  autostart: boolean
  tlsMode: number
  /** Pinned `tailscale serve` HTTPS port (ADR-042). Default 443. */
  tlsHttpsPort: number
  /** HTTPS port of the last CONFIRMED serve entry we created, or null. */
  lastServeHttpsPort: number | null
  /** Loopback port that entry proxied to — the proof it is ours. */
  lastServeLocalPort: number | null
  /** Desktop-side master switch for remote terminals (ADR-052). Default OFF. */
  allowTerminal: boolean
  /** Idle decay window for a stepped-up `shell` grant, in minutes. */
  shellGrantIdleMinutes: number
  /**
   * Stored auth policy (ADR-052 decision 3), or `null` for AUTO. An
   * unrecognised string in the column reads as `null` — a corrupt/hand-edited
   * row must fall back to AUTO, never to `off`.
   */
  authPolicy: RemoteAuthPolicy | null
  /** Break-glass password accepted under the passkey modes. Default ON. */
  passwordBreakGlass: boolean
  /**
   * Persistent LAN E2E channel key (32-byte hex), or null before the first
   * non-loopback start. A SECRET: read by the handshake and by the two
   * session-gated link verbs, and never by the config sanitizer.
   */
  lanE2eKey: string | null
  /**
   * Host-side master switch for the remote IDE (ADR-064). Default OFF, and the
   * same host-anchored write path as {@link RemoteConfigRow.allowTerminal}.
   */
  allowIde: boolean
  /**
   * Optional VS Code CLI override, or null for auto-detection. Host-anchored
   * because the host SPAWNS it — see the v14 migration comment.
   */
  ideCliPath: string | null
  /**
   * Stored step-up tier (ADR-054 decision 1). Never null — an unrecognised
   * column value reads as `medium`. This is the RAW setting; auth-mode `off`
   * forces the EFFECTIVE tier to `off` (`resolveStepUpTier`), which is a
   * decision the policy layer makes, not the repository.
   */
  stepUpTier: StepUpTier
  /** Strong-tier idle window for NON-shell mutations, in minutes. Default 60. */
  stepUpMutationIdleMinutes: number
  /** Strong-tier absolute session lifetime, in hours. Default 4. */
  sessionMaxAgeHours: number
  /**
   * Audit retention in days, ALREADY CLAMPED to the 30-day floor. Clamping
   * happens here (at read) rather than at write so a hand-edited column that
   * says 5 degrades to 30 instead of quietly purging a month of trail.
   */
  auditRetentionDays: number
  passwordSalt: string | null
  passwordHash: string | null
  kdfParams: string | null
  passwordUpdatedAt: number | null
  updatedAt: number
}

function rowToRemoteConfig(row: RemoteConfigDbRow): RemoteConfigRow {
  return {
    port: row.port,
    bindHost: row.bind_host,
    autostart: row.autostart === 1,
    tlsMode: row.tls_mode,
    // COALESCE in code rather than SQL: a DB written by a build that predates
    // v8 and re-opened by an even newer build still reads through this mapper.
    tlsHttpsPort: row.tls_https_port ?? DEFAULT_TLS_HTTPS_PORT,
    lastServeHttpsPort: row.last_serve_https_port ?? null,
    lastServeLocalPort: row.last_serve_local_port ?? null,
    // Same in-code COALESCE reasoning as tlsHttpsPort: a row written by a build
    // that predates v10 must read as "terminal off, default decay", never as
    // `undefined` (which would be falsy for the toggle but NaN-ish for the window).
    allowTerminal: row.allow_terminal === 1,
    shellGrantIdleMinutes: row.shell_grant_idle_minutes ?? DEFAULT_SHELL_GRANT_IDLE_MINUTES,
    // Same in-code COALESCE reasoning again for the v11 columns. `auth_policy`
    // additionally VALIDATES: anything outside the closed set (including a
    // hand-edited row) reads as AUTO, so a typo can never silently mean `off`.
    authPolicy: parseAuthPolicy(row.auth_policy),
    passwordBreakGlass: (row.password_break_glass ?? 1) === 1,
    // v13 (ADR-056). Null until the first non-loopback start generates one.
    lanE2eKey: row.lan_e2e_key ?? null,
    // v14 (ADR-064). Same in-code COALESCE reasoning as `allow_terminal`: a row
    // written by a build that predates v14 must read as "IDE off, no override",
    // never as `undefined`.
    allowIde: row.allow_ide === 1,
    ideCliPath: row.ide_cli_path ?? null,
    // v12 (ADR-054). Same in-code COALESCE reasoning once more, plus the
    // retention CLAMP — see `RemoteConfigRow.auditRetentionDays`.
    stepUpTier: parseStepUpTier(row.step_up_tier),
    stepUpMutationIdleMinutes:
      row.step_up_mutation_idle_minutes ?? DEFAULT_STEP_UP_MUTATION_IDLE_MINUTES,
    sessionMaxAgeHours: row.session_max_age_hours ?? DEFAULT_SESSION_MAX_AGE_HOURS,
    auditRetentionDays: clampAuditRetentionDays(row.audit_retention_days),
    passwordSalt: row.password_salt,
    passwordHash: row.password_hash,
    kdfParams: row.kdf_params,
    passwordUpdatedAt: row.password_updated_at,
    updatedAt: row.updated_at
  }
}

function getRemoteConfigDbRow(db: Db): RemoteConfigDbRow | undefined {
  return db.prepare('SELECT * FROM remote_config WHERE id = 1').get() as
    RemoteConfigDbRow | undefined
}

/** Read the singleton remote-server config row, or null if never written. */
export function getRemoteConfig(): RemoteConfigRow | null {
  const db = getDb()
  const row = getRemoteConfigDbRow(db)
  return row ? rowToRemoteConfig(row) : null
}

/**
 * Upsert the singleton remote-server config row. Only touches
 * port/bind_host/autostart/tls_mode/tls_https_port — password columns AND the
 * last-serve record are left untouched on an existing row (SQLite
 * `INSERT ... ON CONFLICT DO UPDATE` only reassigns the columns named in the
 * SET clause) and take their column default on first insert. Fields omitted
 * from `partial` keep their current value (or the column default if the row
 * doesn't exist yet).
 */
export function setRemoteConfig(partial: {
  port?: number
  bindHost?: string | null
  autostart?: boolean
  tlsMode?: number
  tlsHttpsPort?: number
  allowTerminal?: boolean
  shellGrantIdleMinutes?: number
  /** ADR-064 host-side master switch for the remote IDE. */
  allowIde?: boolean
  /**
   * ADR-064 VS Code CLI override. `null` is MEANINGFUL (clear the override and
   * go back to auto-detection), so it is distinguished from `undefined` (leave
   * alone) — same convention as `bindHost`.
   */
  ideCliPath?: string | null
  /** `null` is a MEANINGFUL value here (restore AUTO), so it is distinguished
   *  from `undefined` (leave alone) — same convention as `bindHost`. */
  authPolicy?: RemoteAuthPolicy | null
  passwordBreakGlass?: boolean
  stepUpTier?: StepUpTier
  stepUpMutationIdleMinutes?: number
  sessionMaxAgeHours?: number
  auditRetentionDays?: number
}): void {
  const db = getDb()
  const existing = getRemoteConfigDbRow(db)
  const port = partial.port ?? existing?.port ?? 0
  const bindHost = partial.bindHost !== undefined ? partial.bindHost : (existing?.bind_host ?? null)
  const autostart =
    partial.autostart !== undefined ? (partial.autostart ? 1 : 0) : (existing?.autostart ?? 0)
  const tlsMode = partial.tlsMode ?? existing?.tls_mode ?? 0
  const tlsHttpsPort = partial.tlsHttpsPort ?? existing?.tls_https_port ?? DEFAULT_TLS_HTTPS_PORT
  const allowTerminal =
    partial.allowTerminal !== undefined
      ? partial.allowTerminal
        ? 1
        : 0
      : (existing?.allow_terminal ?? 0)
  const shellGrantIdleMinutes =
    partial.shellGrantIdleMinutes ??
    existing?.shell_grant_idle_minutes ??
    DEFAULT_SHELL_GRANT_IDLE_MINUTES
  const allowIde =
    partial.allowIde !== undefined ? (partial.allowIde ? 1 : 0) : (existing?.allow_ide ?? 0)
  const ideCliPath =
    partial.ideCliPath !== undefined ? partial.ideCliPath : (existing?.ide_cli_path ?? null)
  const authPolicy =
    partial.authPolicy !== undefined ? partial.authPolicy : (existing?.auth_policy ?? null)
  const passwordBreakGlass =
    partial.passwordBreakGlass !== undefined
      ? partial.passwordBreakGlass
        ? 1
        : 0
      : (existing?.password_break_glass ?? 1)
  const stepUpTier =
    partial.stepUpTier ?? parseStepUpTier(existing?.step_up_tier ?? DEFAULT_STEP_UP_TIER)
  const stepUpMutationIdleMinutes =
    partial.stepUpMutationIdleMinutes ??
    existing?.step_up_mutation_idle_minutes ??
    DEFAULT_STEP_UP_MUTATION_IDLE_MINUTES
  const sessionMaxAgeHours =
    partial.sessionMaxAgeHours ?? existing?.session_max_age_hours ?? DEFAULT_SESSION_MAX_AGE_HOURS
  // Stored verbatim (no clamp): the floor is applied on READ so a value written
  // by a hand-edit or an older build degrades safely rather than being rewritten
  // underneath whoever put it there.
  const auditRetentionDays =
    partial.auditRetentionDays ?? existing?.audit_retention_days ?? DEFAULT_AUDIT_RETENTION_DAYS

  db.prepare(
    `INSERT INTO remote_config (
       id, port, bind_host, autostart, tls_mode, tls_https_port,
       allow_terminal, shell_grant_idle_minutes,
       allow_ide, ide_cli_path,
       auth_policy, password_break_glass,
       step_up_tier, step_up_mutation_idle_minutes, session_max_age_hours,
       audit_retention_days, updated_at
     )
     VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       port                          = excluded.port,
       bind_host                     = excluded.bind_host,
       autostart                     = excluded.autostart,
       tls_mode                      = excluded.tls_mode,
       tls_https_port                = excluded.tls_https_port,
       allow_terminal                = excluded.allow_terminal,
       shell_grant_idle_minutes      = excluded.shell_grant_idle_minutes,
       allow_ide                     = excluded.allow_ide,
       ide_cli_path                  = excluded.ide_cli_path,
       auth_policy                   = excluded.auth_policy,
       password_break_glass          = excluded.password_break_glass,
       step_up_tier                  = excluded.step_up_tier,
       step_up_mutation_idle_minutes = excluded.step_up_mutation_idle_minutes,
       session_max_age_hours         = excluded.session_max_age_hours,
       audit_retention_days          = excluded.audit_retention_days,
       updated_at                    = excluded.updated_at`
  ).run(
    port,
    bindHost,
    autostart,
    tlsMode,
    tlsHttpsPort,
    allowTerminal,
    shellGrantIdleMinutes,
    allowIde,
    ideCliPath,
    authPolicy,
    passwordBreakGlass,
    stepUpTier,
    stepUpMutationIdleMinutes,
    sessionMaxAgeHours,
    auditRetentionDays,
    Date.now()
  )
}

/**
 * Persist the LAN E2E channel key (ADR-056 item C).
 *
 * Deliberately NARROW — it names ONLY `lan_e2e_key` in both the INSERT and the
 * SET clause, exactly like {@link setLastServeRecord} and for the same reason: a
 * lazy key generation happens during `start()` and a rotation happens from the
 * settings editor, either of which can race a Settings write, and neither may
 * clobber the config or password columns.
 *
 * `setRemoteConfig` deliberately does NOT carry this field: a channel key is not
 * a config field, on the same reasoning that keeps `authcfg:set-password` out of
 * `authcfg:apply`'s batch.
 */
export function setLanE2eKey(keyHex: string): void {
  const db = getDb()
  db.prepare(
    `INSERT INTO remote_config (id, lan_e2e_key, updated_at)
     VALUES (1, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       lan_e2e_key = excluded.lan_e2e_key,
       updated_at  = excluded.updated_at`
  ).run(keyHex, Date.now())
}

/**
 * Record the serve entry we just confirmed (ADR-042 decision 3): the HTTPS port
 * and the loopback port it proxies to. Deliberately narrow — it names ONLY the
 * two last-serve columns in both the INSERT and the SET clause, so it can never
 * clobber the config or password columns (a serve success can land at any time,
 * including concurrently with a Settings write).
 */
export function setLastServeRecord(httpsPort: number, localPort: number): void {
  const db = getDb()
  db.prepare(
    `INSERT INTO remote_config (id, last_serve_https_port, last_serve_local_port, updated_at)
     VALUES (1, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       last_serve_https_port = excluded.last_serve_https_port,
       last_serve_local_port = excluded.last_serve_local_port,
       updated_at            = excluded.updated_at`
  ).run(httpsPort, localPort, Date.now())
}

/**
 * NULL out the last-serve record — called after a CONFIRMED `disableServe`, or
 * when reconciliation finds the live config no longer matches the record.
 * No-op when no row exists (nothing to clear).
 */
export function clearLastServeRecord(): void {
  const db = getDb()
  const existing = getRemoteConfigDbRow(db)
  if (!existing) return
  db.prepare(
    `UPDATE remote_config SET
       last_serve_https_port = NULL,
       last_serve_local_port = NULL,
       updated_at = ?
     WHERE id = 1`
  ).run(Date.now())
}

/**
 * Upsert the password credential columns, preserving the config columns
 * (port/bindHost/autostart/tlsMode) untouched on an existing row. `salt` and
 * `hash` are lowercase hex; `kdfParams` is the JSON blob from
 * remote-auth.ts's computeStoredCredential.
 */
export function setRemotePassword(salt: string, hash: string, kdfParams: string): void {
  const db = getDb()
  const existing = getRemoteConfigDbRow(db)
  const now = Date.now()

  db.prepare(
    `INSERT INTO remote_config (
       id, port, bind_host, autostart, tls_mode,
       password_salt, password_hash, kdf_params, password_updated_at, updated_at
     ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       password_salt       = excluded.password_salt,
       password_hash       = excluded.password_hash,
       kdf_params          = excluded.kdf_params,
       password_updated_at = excluded.password_updated_at,
       updated_at          = excluded.updated_at`
  ).run(
    existing?.port ?? 0,
    existing?.bind_host ?? null,
    existing?.autostart ?? 0,
    existing?.tls_mode ?? 0,
    salt,
    hash,
    kdfParams,
    now,
    now
  )
}

/**
 * NULL out the password credential columns (salt/hash/kdf_params/updated_at).
 * No-op if the row doesn't exist yet (nothing to clear).
 */
export function clearRemotePassword(): void {
  const db = getDb()
  const existing = getRemoteConfigDbRow(db)
  if (!existing) return
  db.prepare(
    `UPDATE remote_config SET
       password_salt = NULL,
       password_hash = NULL,
       kdf_params = NULL,
       password_updated_at = NULL,
       updated_at = ?
     WHERE id = 1`
  ).run(Date.now())
}

// ---------------------------------------------------------------------------
// WebAuthn credential repository (ADR-052 decision 1 / security.md §Passkeys)
//
// Public keys only. `publicKey` is the COSE-encoded PUBLIC half handed over at
// registration; the private key never leaves the authenticator's enclave, so a
// stolen operational.db leaks nothing that can authenticate. Nothing here is
// ever exposed verbatim over a wire — the management verbs project a
// deliberately narrower row (see `webauthn:credentials`).
// ---------------------------------------------------------------------------

/** One enrolled passkey. `credId` is base64url — the id the wire speaks. */
export interface WebauthnCredentialRow {
  credId: string
  /** COSE public key bytes. NEVER leaves the main process. */
  publicKey: Buffer
  /** Authenticator transports (`['internal','hybrid']`, …), or null. */
  transports: string[] | null
  nickname: string | null
  createdAt: number
  lastUsedAt: number | null
  /** Synced/multi-device credential (iCloud Keychain, Google PM, …). */
  backedUp: boolean
  aaguid: string | null
  /** Recorded, NEVER enforced — synced passkeys legitimately report 0. */
  signCount: number
}

interface WebauthnCredentialDbRow {
  cred_id: string
  public_key: Buffer | Uint8Array
  transports: string | null
  nickname: string | null
  created_at: number
  last_used_at: number | null
  backed_up: number
  aaguid: string | null
  sign_count: number
}

function rowToWebauthnCredential(row: WebauthnCredentialDbRow): WebauthnCredentialRow {
  let transports: string[] | null = null
  if (row.transports) {
    try {
      const parsed: unknown = JSON.parse(row.transports)
      // A hand-edited / corrupt column must not crash the auth path; it is
      // opaque metadata we only ever echo back to the browser.
      if (Array.isArray(parsed))
        transports = parsed.filter((t): t is string => typeof t === 'string')
    } catch {
      transports = null
    }
  }
  return {
    credId: row.cred_id,
    // node:sqlite (the vitest shim) hands back a Uint8Array where
    // better-sqlite3 hands back a Buffer; normalize so callers see one type.
    publicKey: Buffer.isBuffer(row.public_key) ? row.public_key : Buffer.from(row.public_key),
    transports,
    nickname: row.nickname,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
    backedUp: row.backed_up === 1,
    aaguid: row.aaguid,
    signCount: row.sign_count
  }
}

/** Insert a freshly verified credential. Throws on a duplicate `credId`
 *  (the PRIMARY KEY) — which is exactly what `excludeCredentials` prevents. */
export function insertWebauthnCredential(cred: {
  credId: string
  publicKey: Uint8Array
  transports?: string[] | null
  nickname?: string | null
  createdAt?: number
  backedUp?: boolean
  aaguid?: string | null
  signCount?: number
}): void {
  const db = getDb()
  db.prepare(
    `INSERT INTO webauthn_credential (
       cred_id, public_key, transports, nickname, created_at, last_used_at,
       backed_up, aaguid, sign_count
     ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?)`
  ).run(
    cred.credId,
    Buffer.from(cred.publicKey),
    cred.transports && cred.transports.length > 0 ? JSON.stringify(cred.transports) : null,
    cred.nickname ?? null,
    cred.createdAt ?? Date.now(),
    cred.backedUp ? 1 : 0,
    cred.aaguid ?? null,
    cred.signCount ?? 0
  )
}

/** Every enrolled credential, oldest first (enrollment order is the useful one). */
export function listWebauthnCredentials(): WebauthnCredentialRow[] {
  const db = getDb()
  const rows = db
    .prepare('SELECT * FROM webauthn_credential ORDER BY created_at ASC, cred_id ASC')
    .all() as WebauthnCredentialDbRow[]
  return rows.map(rowToWebauthnCredential)
}

/** One credential by base64url id, or null. */
export function getWebauthnCredential(credId: string): WebauthnCredentialRow | null {
  const db = getDb()
  const row = db.prepare('SELECT * FROM webauthn_credential WHERE cred_id = ?').get(credId) as
    WebauthnCredentialDbRow | undefined
  return row ? rowToWebauthnCredential(row) : null
}

/**
 * How many credentials are enrolled. This is what AUTO policy resolution reads,
 * so it is a COUNT rather than `listWebauthnCredentials().length` — it runs on
 * every connection and must not deserialize every public key to answer.
 */
export function countWebauthnCredentials(): number {
  const db = getDb()
  const row = db.prepare('SELECT COUNT(*) AS n FROM webauthn_credential').get() as
    { n: number } | undefined
  return Number(row?.n ?? 0)
}

/** Delete one credential. Returns false when nothing matched. */
export function deleteWebauthnCredential(credId: string): boolean {
  const db = getDb()
  return db.prepare('DELETE FROM webauthn_credential WHERE cred_id = ?').run(credId).changes > 0
}

/**
 * Record the post-assertion facts: last use, the authenticator's sign counter
 * (stored, never compared) and the current backup state — a credential the user
 * later syncs to iCloud flips `backedUp` on a subsequent assertion, and the
 * management UI shows that flag.
 */
export function touchWebauthnCredential(
  credId: string,
  update: { lastUsedAt: number; signCount: number; backedUp: boolean }
): void {
  const db = getDb()
  db.prepare(
    `UPDATE webauthn_credential SET
       last_used_at = ?,
       sign_count   = ?,
       backed_up    = ?
     WHERE cred_id = ?`
  ).run(update.lastUsedAt, update.signCount, update.backedUp ? 1 : 0, credId)
}

/** Rename one credential (`null` clears the nickname). False when no such row. */
export function renameWebauthnCredential(credId: string, nickname: string | null): boolean {
  const db = getDb()
  return (
    db
      .prepare('UPDATE webauthn_credential SET nickname = ? WHERE cred_id = ?')
      .run(nickname, credId).changes > 0
  )
}

// ---------------------------------------------------------------------------
// Audit log repository (SyncCore phase 1 — ADR-051/052, security.md §Audit)
//
// APPEND-ONLY BY CONSTRUCTION, with exactly ONE sanctioned deletion path.
// This module exports `appendAuditLog`, `listAuditLog` and — as of ADR-054
// decision 5 — `pruneAuditLog`. There is still no UPDATE and no row-targeted
// delete: the prune is a MOVING WINDOW keyed on `ts` alone, so it can drop old
// history but can never be aimed at a particular event, which is the property
// that matters for a trail. Retention is uniform (auth rows purge on the same
// window as command rows — the owner considered and declined an auth-forever
// exception) and floors at 30 days.
// ---------------------------------------------------------------------------

/** One audited command dispatch. `kind` is always 'command' today — queries aren't audited. */
export interface AuditLogRow {
  id: number
  ts: number
  /** Per-connection uuid (one per authenticated socket / per host surface per run). */
  connectionId: string
  /**
   * The `IdentityMethod` the connection was admitted under: 'password' |
   * 'webauthn' | 'webauthn-resumed' | 'enroll-token' | 'none' | 'host' | 'agent'
   * ('agent': a session tool acting for an agent session, slice 1c).
   *
   * TEXT rather than an enum because it is a HISTORICAL record — rows written by
   * an older build keep whatever vocabulary that build had, and the retired
   * values ('token' and 'tailnet-identity', both gone in ADR-056; 'desktop',
   * renamed to 'host' on 2026-08-20) may still be sitting in a local DB. Nothing
   * reads this column back for a decision, so there is no migration.
   */
  method: string
  /**
   * Tailnet login / passkey nickname when known; for `host`, WHICH host surface
   * ('desktop-renderer' or 'server-console'); else the method name.
   */
  label: string
  capability: string
  kind: string
  channel: string
  sessionId: string | null
  outcome: 'ok' | 'error'
  /**
   * Explicit INTENT for auth-event rows (ADR-054 decision 5): "passkey login
   * accepted; conferred admin+enroll", "step-up tier medium→strong", "session
   * expired (max-age 4h)". NULL on ordinary command rows, whose channel and
   * capability already say everything there is to say.
   *
   * It exists because `capability` on an `auth:*` row carries a convention a
   * reader has to know (it names what the event is ABOUT, not what the
   * connection held); `detail` removes the need to know it.
   */
  detail: string | null
}

interface AuditLogDbRow {
  id: number
  ts: number
  connection_id: string
  method: string
  label: string
  capability: string
  kind: string
  channel: string
  session_id: string | null
  outcome: string
  detail: string | null
}

function rowToAuditLog(row: AuditLogDbRow): AuditLogRow {
  return {
    id: row.id,
    ts: row.ts,
    connectionId: row.connection_id,
    method: row.method,
    label: row.label,
    capability: row.capability,
    kind: row.kind,
    channel: row.channel,
    sessionId: row.session_id,
    outcome: row.outcome === 'error' ? 'error' : 'ok',
    // In-code COALESCE for a row written before v12.
    detail: row.detail ?? null
  }
}

/**
 * Append one audit row (`id` auto-assigned). The ONLY write path for audit_log.
 *
 * `detail` is optional at the call site so every existing command-path caller
 * keeps compiling unchanged and lands a NULL, which is exactly the value a
 * command row should carry.
 */
export function appendAuditLog(
  entry: Omit<AuditLogRow, 'id' | 'detail'> & { detail?: string | null }
): void {
  const db = getDb()
  db.prepare(
    `INSERT INTO audit_log (
       ts, connection_id, method, label, capability, kind, channel, session_id, outcome, detail
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    entry.ts,
    entry.connectionId,
    entry.method,
    entry.label,
    entry.capability,
    entry.kind,
    entry.channel,
    entry.sessionId ?? null,
    entry.outcome,
    entry.detail ?? null
  )
}

/**
 * Read audit rows newest-first. `before` is an EXCLUSIVE `ts` upper bound, so
 * paging is `before = oldestReturned.ts` (ties at the same millisecond are
 * broken by the descending id, and a page boundary landing inside a tie group
 * is why paging should carry the id once a UI needs it — not yet).
 */
export function listAuditLog(opts: { limit?: number; before?: number } = {}): AuditLogRow[] {
  const db = getDb()
  const limit = Math.max(1, Math.min(opts.limit ?? 100, 1000))
  const rows = (
    opts.before === undefined
      ? db.prepare('SELECT * FROM audit_log ORDER BY ts DESC, id DESC LIMIT ?').all(limit)
      : db
          .prepare('SELECT * FROM audit_log WHERE ts < ? ORDER BY ts DESC, id DESC LIMIT ?')
          .all(opts.before, limit)
  ) as AuditLogDbRow[]
  return rows.map(rowToAuditLog)
}

/**
 * Audit retention (ADR-054 decision 5): a uniform moving purge, default 365
 * days, configurable with a hard 30-day FLOOR.
 *
 * The floor is not decoration. Retention is settable from a web client now
 * (`authcfg:apply`), so "0 days" would otherwise be a one-call erase of
 * the trail that records the erasure — a stepped-up but stolen session must not
 * be able to do that. 30 days is short enough to be a real privacy knob and long
 * enough that an incident is still reconstructable.
 */
export const DEFAULT_AUDIT_RETENTION_DAYS = 365
export const MIN_AUDIT_RETENTION_DAYS = 30

/** Apply the floor (and reject nonsense) to a raw retention value. */
export function clampAuditRetentionDays(raw: number | null | undefined): number {
  if (raw == null || !Number.isFinite(raw)) return DEFAULT_AUDIT_RETENTION_DAYS
  return Math.max(MIN_AUDIT_RETENTION_DAYS, Math.trunc(raw))
}

/**
 * How often the periodic audit sweep runs. Retention is measured in DAYS, so
 * the cadence only has to be well inside a day for the window to hold on a
 * long-lived desktop session; the sweep also runs once on DB open.
 */
const AUDIT_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000

/**
 * Delete audit rows older than the configured retention window. Bounded,
 * best-effort, and idempotent (a second call on the same clock deletes nothing)
 * — the M-DB3 usage-prune pattern, applied to the one table ADR-054 gave a
 * retention policy.
 *
 * Reads the window from `remote_config` when the caller does not name one, and
 * ALWAYS through {@link clampAuditRetentionDays}, so no call path can purge
 * below the floor. A config read failure falls back to the default rather than
 * to something aggressive: the failure mode of a wedged config read must be
 * "keep more", never "delete more".
 */
export function pruneAuditLog(now: number = Date.now(), retentionDays?: number): number {
  const db = getDb()
  let days: number
  if (retentionDays !== undefined) {
    days = clampAuditRetentionDays(retentionDays)
  } else {
    try {
      days = getRemoteConfig()?.auditRetentionDays ?? DEFAULT_AUDIT_RETENTION_DAYS
    } catch {
      days = DEFAULT_AUDIT_RETENTION_DAYS
    }
  }
  const cutoff = now - days * MS_PER_DAY
  return db.prepare('DELETE FROM audit_log WHERE ts < ?').run(cutoff).changes
}

// ---------------------------------------------------------------------------
// The usage hub (ADR-072) — this device's client state, and the other machines'
// rows.
//
// NEVER expose `client_secret` past the one caller that needs it.
// `getHubConfigRow` returns it because exactly one does — the request signer in
// `usage-hub/config.ts`, which hands it straight to a header and returns it to
// nothing. Every read that reaches an IPC channel goes through `getHubConfig()`
// there, which answers `hasSecret: boolean`. Same discipline as `remote_config`'s
// password hash, and for the same reason: a remote client can write settings, so
// the credential is in the database.
// ---------------------------------------------------------------------------

/** The `usage_hub_config` row as stored, secret included. */
export interface HubConfigRow {
  url: string
  deviceName: string
  clientId: string
  /** The Access service-token secret. Never crosses an IPC boundary. */
  clientSecret: string | null
  enabled: boolean
  /** High-water mark over `usage_event`'s rowid (ADR-072 §2). */
  cursorRowid: number
  /** Highest bucket `rev` pulled from the hub. */
  remoteRev: number
  /** Highest window `rev` pulled from the hub — its own counter, not the buckets'. */
  remoteWindowRev: number
  /** The hub's bucket-rebuild generation; a change truncates the remote tables. */
  remoteEpoch: number | null
  lastPushAt: number | null
  lastPullAt: number | null
  lastError: string | null
  updatedAt: number
}

interface HubConfigDbRow {
  url: string
  device_name: string
  client_id: string
  client_secret: string | null
  enabled: number
  cursor_rowid: number
  remote_rev: number
  remote_window_rev: number
  remote_epoch: number | null
  last_push_at: number | null
  last_pull_at: number | null
  last_error: string | null
  updated_at: number
}

/** The stored hub row, or null when sync has never been configured on this machine. */
export function getHubConfigRow(): HubConfigRow | null {
  const db = getDb()
  const row = db.prepare('SELECT * FROM usage_hub_config WHERE id = 1').get() as
    HubConfigDbRow | undefined
  if (!row) return null
  return {
    url: row.url,
    deviceName: row.device_name,
    clientId: row.client_id,
    clientSecret: row.client_secret,
    enabled: row.enabled !== 0,
    cursorRowid: row.cursor_rowid,
    remoteRev: row.remote_rev,
    remoteWindowRev: row.remote_window_rev,
    remoteEpoch: row.remote_epoch,
    lastPushAt: row.last_push_at,
    lastPullAt: row.last_pull_at,
    lastError: row.last_error,
    updatedAt: row.updated_at
  }
}

/**
 * The columns a patch may name, mapped to their SQL names.
 *
 * A table, not string interpolation of the caller's keys: this is the one place
 * a column name reaches an UPDATE statement, and a map means an unknown key is
 * ignored rather than concatenated.
 */
const HUB_CONFIG_COLUMNS: Record<string, string> = {
  url: 'url',
  deviceName: 'device_name',
  clientId: 'client_id',
  clientSecret: 'client_secret',
  enabled: 'enabled',
  cursorRowid: 'cursor_rowid',
  remoteRev: 'remote_rev',
  remoteWindowRev: 'remote_window_rev',
  remoteEpoch: 'remote_epoch',
  lastPushAt: 'last_push_at',
  lastPullAt: 'last_pull_at',
  lastError: 'last_error'
}

/**
 * Create or update the single hub row, touching only the fields the patch names.
 *
 * A patch, not a whole row, because the writers are unrelated: the settings
 * channel writes the URL and the name, the push loop the cursor, the pull loop
 * the rev and the epoch. Each must be able to write its own field without
 * restating — or accidentally reverting — another's.
 */
export function upsertHubConfig(patch: Partial<HubConfigRow>, now: number = Date.now()): void {
  const db = getDb()
  const columns: string[] = []
  const params: unknown[] = []
  for (const [key, column] of Object.entries(HUB_CONFIG_COLUMNS)) {
    if (!(key in patch)) continue
    const value = patch[key as keyof HubConfigRow]
    if (value === undefined) continue
    columns.push(column)
    params.push(typeof value === 'boolean' ? (value ? 1 : 0) : value)
  }
  db.prepare('INSERT OR IGNORE INTO usage_hub_config (id, updated_at) VALUES (1, ?)').run(now)
  if (columns.length === 0) return
  const assignments = columns.map((column) => `${column} = ?`).join(', ')
  db.prepare(`UPDATE usage_hub_config SET ${assignments}, updated_at = ? WHERE id = 1`).run(
    ...params,
    now
  )
}

/**
 * Forget the hub: the row, the secret with it, and every cached remote row.
 *
 * One transaction, because a half-forgotten hub is the worst of the three
 * states — other machines' rows still on screen with no credential left to
 * refresh them.
 */
export function deleteHubConfig(): void {
  const db = getDb()
  db.prepare('BEGIN').run()
  try {
    db.prepare('DELETE FROM usage_hub_config WHERE id = 1').run()
    db.prepare('DELETE FROM remote_usage_bucket').run()
    db.prepare('DELETE FROM remote_usage_window').run()
    db.prepare('DELETE FROM remote_limits').run()
    db.prepare('DELETE FROM remote_credits').run()
    db.prepare('DELETE FROM remote_device').run()
    db.prepare('DELETE FROM remote_account').run()
    db.prepare('COMMIT').run()
  } catch (err) {
    db.prepare('ROLLBACK').run()
    throw err
  }
}

/**
 * Drop every cached remote row, leaving the config alone.
 *
 * What a changed hub `epoch` triggers: a bucket rebuild on the hub can REMOVE an
 * hour outright, and "everything since rev N" has no way to say that something
 * is gone (ADR-072 §3). The only correct answer is to forget and pull from zero.
 */
export function truncateHubRemoteTables(): void {
  const db = getDb()
  db.prepare('BEGIN').run()
  try {
    db.prepare('DELETE FROM remote_usage_bucket').run()
    db.prepare('DELETE FROM remote_usage_window').run()
    db.prepare('DELETE FROM remote_limits').run()
    db.prepare('DELETE FROM remote_credits').run()
    // The device list and the account list are both pulled whole on every pass,
    // so dropping them costs one request each and keeps "forget the cache"
    // meaning all of it.
    db.prepare('DELETE FROM remote_device').run()
    db.prepare('DELETE FROM remote_account').run()
    db.prepare('COMMIT').run()
  } catch (err) {
    db.prepare('ROLLBACK').run()
    throw err
  }
}

/** One other machine's hourly bucket — {@link UsageBucketRow} plus whose it is. */
export interface RemoteUsageBucketRow extends UsageBucketRow {
  deviceId: string
}

/** One other machine's window-value row — {@link UsageWindowRow} plus whose it is. */
export interface RemoteUsageWindowRow extends UsageWindowRow {
  deviceId: string
}

/** The latest limit reading for one account key and window kind, from whichever machine saw it. */
export interface RemoteLimitRow {
  accountKey: string
  windowKind: string
  deviceId: string
  /**
   * The label as the HUB returned it — masked for a device caller (ADR-072 §6).
   * A machine that holds a credential for the key shows its own full label
   * instead; this is the fallback for an account only another machine uses.
   */
  labelMasked: string | null
  vendorId: string
  plan: string | null
  windowMinutes: number | null
  usedPercent: number
  resetsAt: string | null
  observedAt: number
}

/** Store a page of pulled buckets, replacing any row already held for the same key. */
export function upsertRemoteUsageBuckets(rows: ReadonlyArray<RemoteUsageBucketRow>): void {
  if (rows.length === 0) return
  const db = getDb()
  const stmt = db.prepare(
    `INSERT INTO remote_usage_bucket (
       device_id, hour_utc, account_key, billing_type, engine_id, vendor_id, model_id, origin,
       input_tokens, output_tokens, cache_write_tokens, cache_write_1h_tokens, cache_read_tokens,
       api_cost_usd, billed_cost_usd, unbilled_api_cost_usd,
       unknown_api_cost_count, unknown_billed_cost_count, request_count, source, rev
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(device_id, hour_utc, account_key, billing_type, engine_id, vendor_id,
                 model_id, origin)
     DO UPDATE SET
       input_tokens              = excluded.input_tokens,
       output_tokens             = excluded.output_tokens,
       cache_write_tokens        = excluded.cache_write_tokens,
       cache_write_1h_tokens     = excluded.cache_write_1h_tokens,
       cache_read_tokens         = excluded.cache_read_tokens,
       api_cost_usd              = excluded.api_cost_usd,
       billed_cost_usd           = excluded.billed_cost_usd,
       unbilled_api_cost_usd     = excluded.unbilled_api_cost_usd,
       unknown_api_cost_count    = excluded.unknown_api_cost_count,
       unknown_billed_cost_count = excluded.unknown_billed_cost_count,
       request_count             = excluded.request_count,
       source                    = excluded.source,
       rev                       = excluded.rev`
  )
  db.prepare('BEGIN').run()
  try {
    for (const r of rows) {
      stmt.run(
        r.deviceId,
        r.hourUtc,
        r.accountKey,
        r.billingType,
        r.engineId,
        r.vendorId,
        r.modelId,
        r.origin,
        r.inputTokens,
        r.outputTokens,
        r.cacheWriteTokens,
        r.cacheWrite1hTokens,
        r.cacheReadTokens,
        r.apiCostUsd,
        r.billedCostUsd,
        r.unbilledApiCostUsd,
        r.unknownApiCostCount,
        r.unknownBilledCostCount,
        r.requestCount,
        r.source,
        r.rev
      )
    }
    db.prepare('COMMIT').run()
  } catch (err) {
    db.prepare('ROLLBACK').run()
    throw err
  }
}

/** Store pulled window-value rows, replacing what was held for the same window. */
export function upsertRemoteUsageWindows(rows: ReadonlyArray<RemoteUsageWindowRow>): void {
  if (rows.length === 0) return
  const db = getDb()
  const stmt = db.prepare(
    `INSERT INTO remote_usage_window (
       device_id, account_key, window_kind, canonical_end, window_start, window_minutes,
       peak_percent, api_cost_usd, billed_cost_usd, unknown_cost_count,
       input_tokens, output_tokens, cache_write_tokens, cache_read_tokens,
       sample_count, closed, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(device_id, account_key, window_kind, canonical_end) DO UPDATE SET
       window_start       = excluded.window_start,
       window_minutes     = excluded.window_minutes,
       peak_percent       = excluded.peak_percent,
       api_cost_usd       = excluded.api_cost_usd,
       billed_cost_usd    = excluded.billed_cost_usd,
       unknown_cost_count = excluded.unknown_cost_count,
       input_tokens       = excluded.input_tokens,
       output_tokens      = excluded.output_tokens,
       cache_write_tokens = excluded.cache_write_tokens,
       cache_read_tokens  = excluded.cache_read_tokens,
       sample_count       = excluded.sample_count,
       closed             = excluded.closed,
       updated_at         = excluded.updated_at`
  )
  db.prepare('BEGIN').run()
  try {
    for (const r of rows) {
      stmt.run(
        r.deviceId,
        r.accountKey,
        r.windowKind,
        r.canonicalEnd,
        r.windowStart,
        r.windowMinutes,
        r.peakPercent,
        r.apiCostUsd,
        r.billedCostUsd,
        r.unknownCostCount,
        r.inputTokens,
        r.outputTokens,
        r.cacheWriteTokens,
        r.cacheReadTokens,
        r.sampleCount,
        r.closed ? 1 : 0,
        r.updatedAt
      )
    }
    db.prepare('COMMIT').run()
  } catch (err) {
    db.prepare('ROLLBACK').run()
    throw err
  }
}

/**
 * Store the hub's latest reading per account key and window kind.
 *
 * Keyed WITHOUT the device: this table answers "what is the account at", which is
 * one number however many machines watched it, and `device_id` records which one
 * saw it last. A reading OLDER than the stored one is dropped rather than
 * written, so two pulls landing out of order cannot move a meter backwards.
 */
export function upsertRemoteLimits(rows: ReadonlyArray<RemoteLimitRow>): void {
  if (rows.length === 0) return
  const db = getDb()
  const stmt = db.prepare(
    `INSERT INTO remote_limits (
       account_key, window_kind, device_id, label_masked, vendor_id, plan,
       window_minutes, used_percent, resets_at, observed_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(account_key, window_kind) DO UPDATE SET
       device_id      = excluded.device_id,
       label_masked   = excluded.label_masked,
       vendor_id      = excluded.vendor_id,
       plan           = excluded.plan,
       window_minutes = excluded.window_minutes,
       used_percent   = excluded.used_percent,
       resets_at      = excluded.resets_at,
       observed_at    = excluded.observed_at
     WHERE excluded.observed_at >= remote_limits.observed_at`
  )
  db.prepare('BEGIN').run()
  try {
    for (const r of rows) {
      stmt.run(
        r.accountKey,
        r.windowKind,
        r.deviceId,
        r.labelMasked,
        r.vendorId,
        r.plan,
        r.windowMinutes,
        r.usedPercent,
        r.resetsAt,
        r.observedAt
      )
    }
    db.prepare('COMMIT').run()
  } catch (err) {
    db.prepare('ROLLBACK').run()
    throw err
  }
}

/**
 * The cached remote buckets at or after `sinceHourUtc`, oldest hour first.
 *
 * The twin of {@link getUsageBucketsSince}, and bounded for the same reason.
 * S5c's combined scope folds these in beside the local ones through the same
 * code; S5a needs it so "the calling device's own rows are never stored" is
 * asserted against the table rather than inferred.
 */
export function getRemoteUsageBucketsSince(sinceHourUtc: number): RemoteUsageBucketRow[] {
  const db = getDb()
  const rows = db
    .prepare('SELECT * FROM remote_usage_bucket WHERE hour_utc >= ? ORDER BY hour_utc ASC')
    .all(sinceHourUtc) as Array<UsageBucketDbRow & { device_id: string }>
  return rows.map((row) => ({ ...rowToUsageBucket(row), deviceId: row.device_id }))
}

/**
 * The cached remote window-value rows matching the filter, newest end first.
 *
 * The twin of {@link listUsageWindows} and takes the same three filters, because
 * S5c's combined Plan value tab asks the two tables the same question and then
 * prefers the hub's answer per window (ADR-072 §4). `device_id` rides along: a
 * window the hub has rolled up over every machine still arrives attributed to
 * whichever device last touched it, and a reader that has two rows for one
 * window needs something to choose by.
 */
export function getRemoteUsageWindows(
  opts: { accountKey?: string; kind?: string; sinceTs?: number } = {}
): RemoteUsageWindowRow[] {
  const db = getDb()
  const clauses: string[] = ['canonical_end >= ?']
  const params: Array<string | number> = [opts.sinceTs ?? 0]
  if (opts.accountKey !== undefined) {
    clauses.push('account_key = ?')
    params.push(opts.accountKey)
  }
  if (opts.kind !== undefined) {
    clauses.push('window_kind = ?')
    params.push(opts.kind)
  }
  const rows = db
    .prepare(
      `SELECT * FROM remote_usage_window
        WHERE ${clauses.join(' AND ')}
        ORDER BY canonical_end DESC, account_key ASC, window_kind ASC`
    )
    .all(...params) as Array<UsageWindowDbRow & { device_id: string }>
  return rows.map((row) => ({ ...rowToUsageWindow(row), deviceId: row.device_id }))
}

/**
 * Every relayed limit reading, newest observation first.
 *
 * One row per account key and window kind — the table is keyed that way — so
 * this is "what the hub last heard about every account", which is what ADR-072
 * §4's relay is: a machine where an account is not active shows the reading
 * another machine already paid a refresh grant for.
 */
/**
 * One account's credits as the hub relayed them (ADR-072 §4, amended
 * 2026-10-01). Either half is null when the reading did not carry it.
 */
export interface RemoteCreditRow {
  accountKey: string
  deviceId: string
  /** Masked by the hub, as {@link RemoteLimitRow.labelMasked} is. */
  labelMasked: string | null
  vendorId: string
  plan: string | null
  credits: { unlimited: boolean; balance: string | null } | null
  allowance: {
    used: number
    limit: number
    remainingPercent: number
    resetsAt: string | null
  } | null
  observedAt: number
}

/**
 * Store the hub's latest credits per account. Keyed by the account alone, and an
 * OLDER reading than the stored one moves nothing, as {@link upsertRemoteLimits}.
 */
export function upsertRemoteCredits(rows: ReadonlyArray<RemoteCreditRow>): void {
  if (rows.length === 0) return
  const db = getDb()
  const stmt = db.prepare(
    `INSERT INTO remote_credits (
       account_key, device_id, label_masked, vendor_id, plan,
       credits_unlimited, credits_balance,
       allowance_used, allowance_limit, allowance_remaining_percent, allowance_resets_at,
       observed_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(account_key) DO UPDATE SET
       device_id                   = excluded.device_id,
       label_masked                = excluded.label_masked,
       vendor_id                   = excluded.vendor_id,
       plan                        = excluded.plan,
       credits_unlimited           = excluded.credits_unlimited,
       credits_balance             = excluded.credits_balance,
       allowance_used              = excluded.allowance_used,
       allowance_limit             = excluded.allowance_limit,
       allowance_remaining_percent = excluded.allowance_remaining_percent,
       allowance_resets_at         = excluded.allowance_resets_at,
       observed_at                 = excluded.observed_at
     WHERE excluded.observed_at >= remote_credits.observed_at`
  )
  db.prepare('BEGIN').run()
  try {
    for (const row of rows) {
      stmt.run(
        row.accountKey,
        row.deviceId,
        row.labelMasked,
        row.vendorId,
        row.plan,
        row.credits === null ? null : row.credits.unlimited ? 1 : 0,
        row.credits?.balance ?? null,
        row.allowance?.used ?? null,
        row.allowance?.limit ?? null,
        row.allowance?.remainingPercent ?? null,
        row.allowance?.resetsAt ?? null,
        row.observedAt
      )
    }
    db.prepare('COMMIT').run()
  } catch (err) {
    db.prepare('ROLLBACK').run()
    throw err
  }
}

export function listRemoteCredits(): RemoteCreditRow[] {
  const rows = getDb()
    .prepare(`SELECT * FROM remote_credits ORDER BY account_key ASC`)
    .all() as Array<{
    account_key: string
    device_id: string
    label_masked: string | null
    vendor_id: string
    plan: string | null
    credits_unlimited: number | null
    credits_balance: string | null
    allowance_used: number | null
    allowance_limit: number | null
    allowance_remaining_percent: number | null
    allowance_resets_at: string | null
    observed_at: number
  }>
  return rows.map((row) => ({
    accountKey: row.account_key,
    deviceId: row.device_id,
    labelMasked: row.label_masked,
    vendorId: row.vendor_id,
    plan: row.plan,
    credits:
      row.credits_unlimited === null
        ? null
        : { unlimited: row.credits_unlimited === 1, balance: row.credits_balance },
    allowance:
      row.allowance_used === null
        ? null
        : {
            used: row.allowance_used,
            limit: row.allowance_limit ?? 0,
            remainingPercent: row.allowance_remaining_percent ?? 0,
            resetsAt: row.allowance_resets_at
          },
    observedAt: row.observed_at
  }))
}

export function listRemoteLimits(): RemoteLimitRow[] {
  const db = getDb()
  const rows = db
    .prepare(
      `SELECT * FROM remote_limits
        ORDER BY observed_at DESC, account_key ASC, window_kind ASC`
    )
    .all() as Array<{
    account_key: string
    window_kind: string
    device_id: string
    label_masked: string | null
    vendor_id: string
    plan: string | null
    window_minutes: number | null
    used_percent: number
    resets_at: string | null
    observed_at: number
  }>
  return rows.map((row) => ({
    accountKey: row.account_key,
    windowKind: row.window_kind,
    deviceId: row.device_id,
    labelMasked: row.label_masked,
    vendorId: row.vendor_id,
    plan: row.plan,
    windowMinutes: row.window_minutes,
    usedPercent: row.used_percent,
    resetsAt: row.resets_at,
    observedAt: row.observed_at
  }))
}

/** One other machine, as `GET /v1/devices` described it (ADR-072 §6). */
export interface RemoteDeviceRow {
  deviceId: string
  deviceName: string
  os: string
  appVersion: string
  /** When the hub last accepted a write from that device. */
  lastPushAt: number
  retired: boolean
}

/**
 * Replace the cached machine list with what the hub just answered.
 *
 * REPLACE, not upsert: `GET /v1/devices` returns the whole list every time, so a
 * merge would keep a device the hub no longer knows about — and the only reason
 * a device disappears from that answer is that the owner removed it.
 */
export function replaceRemoteDevices(rows: ReadonlyArray<RemoteDeviceRow>): void {
  const db = getDb()
  db.prepare('BEGIN').run()
  try {
    db.prepare('DELETE FROM remote_device').run()
    const stmt = db.prepare(
      `INSERT INTO remote_device
         (device_id, device_name, os, app_version, last_push_at, retired)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    for (const r of rows) {
      stmt.run(r.deviceId, r.deviceName, r.os, r.appVersion, r.lastPushAt, r.retired ? 1 : 0)
    }
    db.prepare('COMMIT').run()
  } catch (err) {
    db.prepare('ROLLBACK').run()
    throw err
  }
}

/** The cached machine list, most recently pushed first. */
export function listRemoteDevices(): RemoteDeviceRow[] {
  const db = getDb()
  const rows = db
    .prepare('SELECT * FROM remote_device ORDER BY last_push_at DESC, device_id ASC')
    .all() as Array<{
    device_id: string
    device_name: string
    os: string
    app_version: string
    last_push_at: number
    retired: number
  }>
  return rows.map((row) => ({
    deviceId: row.device_id,
    deviceName: row.device_name,
    os: row.os,
    appVersion: row.app_version,
    lastPushAt: row.last_push_at,
    retired: row.retired !== 0
  }))
}

/** One account the hub has seen, as `GET /v1/accounts` described it (ADR-072 §6). */
export interface RemoteAccountRow {
  accountKey: string
  vendorId: string
  /** Masked by the hub for a device caller; null when the hub was never told a label. */
  labelMasked: string | null
  /** The newest instant the hub saw the account on any row, in milliseconds. */
  lastSeenAt: number
}

/**
 * Replace the cached account list with what the hub just answered.
 *
 * REPLACE, like the machine list and for the same reason: the route is not
 * paged, so the answer IS the list, and a merge would keep naming an account
 * the hub has forgotten. Unlike the machine list this one keeps THIS machine's
 * accounts too — an account is not a per-device fact, and the dashboard prefers
 * a locally read label over anything from here anyway.
 */
export function replaceRemoteAccounts(rows: ReadonlyArray<RemoteAccountRow>): void {
  const db = getDb()
  db.prepare('BEGIN').run()
  try {
    db.prepare('DELETE FROM remote_account').run()
    const stmt = db.prepare(
      `INSERT INTO remote_account (account_key, vendor_id, label_masked, last_seen_at)
       VALUES (?, ?, ?, ?)`
    )
    for (const r of rows) {
      stmt.run(r.accountKey, r.vendorId, r.labelMasked, r.lastSeenAt)
    }
    db.prepare('COMMIT').run()
  } catch (err) {
    db.prepare('ROLLBACK').run()
    throw err
  }
}

/** The cached account list, most recently seen first. */
export function listRemoteAccounts(): RemoteAccountRow[] {
  const db = getDb()
  const rows = db
    .prepare('SELECT * FROM remote_account ORDER BY last_seen_at DESC, account_key ASC')
    .all() as Array<{
    account_key: string
    vendor_id: string
    label_masked: string | null
    last_seen_at: number
  }>
  return rows.map((row) => ({
    accountKey: row.account_key,
    vendorId: row.vendor_id,
    labelMasked: row.label_masked,
    lastSeenAt: row.last_seen_at
  }))
}
