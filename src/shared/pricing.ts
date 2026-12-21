/**
 * Internal pricing table — equivalent API cost (USD) per model.
 *
 * Resolution order:
 *   1. Built-in table (this file) — exact equivalent cost for Anthropic/OpenAI/Google models.
 *      Authoritative; supplemental entries never override these.
 *   2. Supplemental table — registered at runtime by main via registerSupplementalPricing()
 *      (the models.dev catalog, `opencode-pricing.ts`, persisted to ~/.claude/ui/opencode-prices.json).
 *   3. Engine-reported cost (fallback/real-spend) — used by the recorder as engine_cost_usd.
 *
 * shared/ — no DB imports, no electron, no node-only APIs. Pure computation.
 */

export type VendorId = string

/** Per-model pricing in USD per million tokens. */
export interface ModelPricing {
  /** Standard input per MTok */
  inputPerMTok: number
  /** Standard output per MTok */
  outputPerMTok: number
  /** 5-minute TTL cache write (1.25× input for Anthropic) */
  cacheWritePerMTok: number
  /** 1-hour TTL cache write (2× input for Anthropic) */
  cacheWrite1hPerMTok: number
  /** Cache read per MTok */
  cacheReadPerMTok: number
}

/** A pricing entry: match string is tested with String.includes (case-insensitive). */
export interface PricingEntry {
  vendorId: VendorId
  match: string
  pricing: ModelPricing
}

/** Token counts passed to equivalentCostUsd. */
export interface TokenCostInput {
  inputTokens: number
  outputTokens: number
  /** 5-minute TTL cache write tokens */
  cacheWriteTokens: number
  /** 1-hour TTL cache write tokens */
  cacheWrite1hTokens: number
  /** Cache read tokens */
  cacheReadTokens: number
}

// ---------------------------------------------------------------------------
// Anthropic pricing (ported from block-usage.ts MODEL_PRICING)
// ---------------------------------------------------------------------------

const ANTHROPIC_PRICING: PricingEntry[] = [
  // Fable 5.2 / Mythos 5.2 — cli.js 2.1.321 `tier_8_40_cache_read_0_20`: $8/$40,
  // cache write 5m $10 / 1h $16, cache read $0.20/MTok. Must precede the generic
  // 'fable'/'mythos' entries (first substring match wins).
  {
    vendorId: 'anthropic',
    match: 'fable-5-2',
    pricing: {
      inputPerMTok: 8,
      outputPerMTok: 40,
      cacheWritePerMTok: 10,
      cacheWrite1hPerMTok: 16,
      cacheReadPerMTok: 0.2
    }
  },
  {
    vendorId: 'anthropic',
    match: 'mythos-5-2',
    pricing: {
      inputPerMTok: 8,
      outputPerMTok: 40,
      cacheWritePerMTok: 10,
      cacheWrite1hPerMTok: 16,
      cacheReadPerMTok: 0.2
    }
  },
  // Fable 5.1 / Mythos 5.1 — cli.js 2.1.261 `tier_10_50_cache_read_0_25`:
  // same $10/$50 as 5.0 but cache reads at $0.25/MTok (vs $1). Must precede
  // the generic 'fable'/'mythos' entries (first substring match wins).
  {
    vendorId: 'anthropic',
    match: 'fable-5-1',
    pricing: {
      inputPerMTok: 10,
      outputPerMTok: 50,
      cacheWritePerMTok: 12.5,
      cacheWrite1hPerMTok: 20,
      cacheReadPerMTok: 0.25
    }
  },
  {
    vendorId: 'anthropic',
    match: 'mythos-5-1',
    pricing: {
      inputPerMTok: 10,
      outputPerMTok: 50,
      cacheWritePerMTok: 12.5,
      cacheWrite1hPerMTok: 20,
      cacheReadPerMTok: 0.25
    }
  },
  // Fable 5 / Mythos 5 — 2× Opus 4.8 ($10/$50)
  {
    vendorId: 'anthropic',
    match: 'fable',
    pricing: {
      inputPerMTok: 10,
      outputPerMTok: 50,
      cacheWritePerMTok: 12.5,
      cacheWrite1hPerMTok: 20,
      cacheReadPerMTok: 1
    }
  },
  {
    vendorId: 'anthropic',
    match: 'mythos',
    pricing: {
      inputPerMTok: 10,
      outputPerMTok: 50,
      cacheWritePerMTok: 12.5,
      cacheWrite1hPerMTok: 20,
      cacheReadPerMTok: 1
    }
  },
  // Opus 4.5+ (cheaper — must be matched before 'opus-4' which catches 4.0/4.1)
  {
    vendorId: 'anthropic',
    match: 'opus-4-5',
    pricing: {
      inputPerMTok: 5,
      outputPerMTok: 25,
      cacheWritePerMTok: 6.25,
      cacheWrite1hPerMTok: 10,
      cacheReadPerMTok: 0.5
    }
  },
  {
    vendorId: 'anthropic',
    match: 'opus-4-6',
    pricing: {
      inputPerMTok: 5,
      outputPerMTok: 25,
      cacheWritePerMTok: 6.25,
      cacheWrite1hPerMTok: 10,
      cacheReadPerMTok: 0.5
    }
  },
  {
    vendorId: 'anthropic',
    match: 'opus-4-7',
    pricing: {
      inputPerMTok: 5,
      outputPerMTok: 25,
      cacheWritePerMTok: 6.25,
      cacheWrite1hPerMTok: 10,
      cacheReadPerMTok: 0.5
    }
  },
  {
    vendorId: 'anthropic',
    match: 'opus-4-8',
    pricing: {
      inputPerMTok: 5,
      outputPerMTok: 25,
      cacheWritePerMTok: 6.25,
      cacheWrite1hPerMTok: 10,
      cacheReadPerMTok: 0.5
    }
  },
  // Opus 4.0 / 4.1 (older, more expensive)
  {
    vendorId: 'anthropic',
    match: 'opus-4',
    pricing: {
      inputPerMTok: 15,
      outputPerMTok: 75,
      cacheWritePerMTok: 18.75,
      cacheWrite1hPerMTok: 30,
      cacheReadPerMTok: 1.5
    }
  },
  // Opus 5.6 / 5.5 — Claude Code 2.1.354 tier_4_20_cache_read_0_20.
  ...['opus-5-6', 'opus-5-5'].map((match) => ({
    vendorId: 'anthropic',
    match,
    pricing: {
      inputPerMTok: 4,
      outputPerMTok: 20,
      cacheWritePerMTok: 5,
      cacheWrite1hPerMTok: 8,
      cacheReadPerMTok: 0.2
    }
  })),
  // Opus fallback (assume newer pricing)
  {
    vendorId: 'anthropic',
    match: 'opus',
    pricing: {
      inputPerMTok: 5,
      outputPerMTok: 25,
      cacheWritePerMTok: 6.25,
      cacheWrite1hPerMTok: 10,
      cacheReadPerMTok: 0.5
    }
  },
  // Sonnet 5.6 / 5.5 — Claude Code 2.1.354 tier_2_10_cache_read_0_10.
  // Must precede Sonnet 5, whose cache reads cost twice as much.
  ...['sonnet-5-6', 'sonnet-5-5'].map((match) => ({
    vendorId: 'anthropic',
    match,
    pricing: {
      inputPerMTok: 2,
      outputPerMTok: 10,
      cacheWritePerMTok: 2.5,
      cacheWrite1hPerMTok: 4,
      cacheReadPerMTok: 0.1
    }
  })),
  // Sonnet 5 — cli.js `tier_2_10`. Must precede the generic 'sonnet' entry
  // (first substring match wins).
  {
    vendorId: 'anthropic',
    match: 'sonnet-5',
    pricing: {
      inputPerMTok: 2,
      outputPerMTok: 10,
      cacheWritePerMTok: 2.5,
      cacheWrite1hPerMTok: 4,
      cacheReadPerMTok: 0.2
    }
  },
  // Sonnet 3.x / 4.x
  {
    vendorId: 'anthropic',
    match: 'sonnet',
    pricing: {
      inputPerMTok: 3,
      outputPerMTok: 15,
      cacheWritePerMTok: 3.75,
      cacheWrite1hPerMTok: 6,
      cacheReadPerMTok: 0.3
    }
  },
  // Haiku 5.5 — cli.js 2.1.293 `haiku_55`. Its long-prompt tier (5× every rate
  // above 100K prompt tokens) is NOT modelled, as with OpenAI's >200k tier below:
  // the base rate is the honest estimate. `claude-haiku-4-5` does not contain
  // 'haiku-5', so this entry cannot catch Haiku 4.5.
  {
    vendorId: 'anthropic',
    match: 'haiku-5',
    pricing: {
      inputPerMTok: 0.1,
      outputPerMTok: 0.5,
      cacheWritePerMTok: 0.125,
      cacheWrite1hPerMTok: 0.2,
      cacheReadPerMTok: 0.01
    }
  },
  // Haiku 4.x
  {
    vendorId: 'anthropic',
    match: 'haiku-4',
    pricing: {
      inputPerMTok: 1,
      outputPerMTok: 5,
      cacheWritePerMTok: 1.25,
      cacheWrite1hPerMTok: 2,
      cacheReadPerMTok: 0.1
    }
  },
  // Haiku 3.5
  {
    vendorId: 'anthropic',
    match: 'haiku-3',
    pricing: {
      inputPerMTok: 0.8,
      outputPerMTok: 4,
      cacheWritePerMTok: 1,
      cacheWrite1hPerMTok: 1.6,
      cacheReadPerMTok: 0.08
    }
  },
  // Haiku fallback. Kept at its historical rates: dated Haiku 3.x ids
  // (`claude-3-5-haiku-20241022`) land here, and usage history is priced from
  // this table, so moving it would re-price old transcripts. Live sessions price
  // by the model cli.js reports (ADR-100), not by the bare alias.
  {
    vendorId: 'anthropic',
    match: 'haiku',
    pricing: {
      inputPerMTok: 1,
      outputPerMTok: 5,
      cacheWritePerMTok: 1.25,
      cacheWrite1hPerMTok: 2,
      cacheReadPerMTok: 0.1
    }
  }
]

/**
 * The Anthropic entries as a vendor-less `{ match, pricing }` list, in declared
 * order (first substring match wins — `opus-4-5` MUST precede `opus-4`).
 *
 * Single source of truth for main/services/block-usage.ts, whose model→price
 * lookup is Anthropic-only (it reads ~/.claude JSONL transcripts) and used to
 * carry a byte-identical copy of this table. Derived once at module load — the
 * lookup runs per JSONL entry, so it must not allocate per call.
 */
export const ANTHROPIC_MODEL_PRICING: ReadonlyArray<{ match: string; pricing: ModelPricing }> =
  ANTHROPIC_PRICING.map(({ match, pricing }) => ({ match, pricing }))

// ---------------------------------------------------------------------------
// OpenAI pricing (best-effort, flagship models)
// For models OLDER than the 5.6 line, cache fields use 0.5× input for cache read
// and OpenAI has no separate cache-write cost (writes are billed as standard
// input), so cacheWrite/cacheWrite1h are set equal to inputPerMTok. The 5.6/6
// line DOES publish a cache-write rate (1.25× input) and its own cached-input
// rate (0.1× input) — those entries carry the published numbers verbatim.
// ---------------------------------------------------------------------------

const OPENAI_PRICING: PricingEntry[] = [
  // ── The OpenAI models ChatGPT subscriptions offer (ADR-066) ─────────────────────────
  //
  // Sources, both fetched 2026-09-13 and in agreement to the cent:
  //   1. developers.openai.com/api/docs/pricing — the standard-tier rows
  //      (Model | Input | Cached input | Cache writes | Output), per MTok:
  //        gpt-6-astra   $10.00 | $1.00 | $12.50 | $50.00
  //        gpt-5.6-sol    $4.00 | $0.40 |  $5.00 | $20.00
  //        gpt-5.6-terra  $2.00 | $0.20 |  $2.50 | $12.00
  //        gpt-5.6-luna   $0.20 | $0.02 |  $0.25 |  $1.20
  //        gpt-5.2        $1.75 | $0.175|      — | $14.00
  //   2. models.dev/api.json, provider `openai` — the same figures as
  //      cost.input / cache_read / cache_write / output (this is the table
  //      opencode's own pricing comes from, so the two engines agree).
  //
  // The >200k-context tier (2× input, and 1.5× output on the 5.6/6 line) and the
  // priority/batch tiers are NOT modelled: nothing on the wire says which tier a
  // turn billed at, and guessing one would be worse than the base rate. The
  // hidden models (`gpt-daybreak-*`, `codex-auto-review`) have no public price
  // and are deliberately absent, so the lookup returns null for them instead of
  // a fabricated number.
  {
    vendorId: 'openai',
    match: 'gpt-6-astra',
    pricing: {
      inputPerMTok: 10,
      outputPerMTok: 50,
      cacheWritePerMTok: 12.5,
      cacheWrite1hPerMTok: 12.5,
      cacheReadPerMTok: 1
    }
  },
  {
    vendorId: 'openai',
    match: 'gpt-5.6-sol',
    pricing: {
      inputPerMTok: 4,
      outputPerMTok: 20,
      cacheWritePerMTok: 5,
      cacheWrite1hPerMTok: 5,
      cacheReadPerMTok: 0.4
    }
  },
  {
    vendorId: 'openai',
    match: 'gpt-5.6-terra',
    pricing: {
      inputPerMTok: 2,
      outputPerMTok: 12,
      cacheWritePerMTok: 2.5,
      cacheWrite1hPerMTok: 2.5,
      cacheReadPerMTok: 0.2
    }
  },
  {
    vendorId: 'openai',
    match: 'gpt-5.6-luna',
    pricing: {
      inputPerMTok: 0.2,
      outputPerMTok: 1.2,
      cacheWritePerMTok: 0.25,
      cacheWrite1hPerMTok: 0.25,
      cacheReadPerMTok: 0.02
    }
  },
  // GPT-5.x — source: developers.openai.com/api/docs/pricing, fetched 2026-07.
  // Order matters: substring matching means '-pro'/'-mini'/'-nano' variants MUST
  // precede their base entry (e.g. 'gpt-5.4-mini' before 'gpt-5.4'), mirroring the
  // existing gpt-4o-mini-before-gpt-4o pattern below. '-fast' / '-spark' variants
  // intentionally have NO entries here and fall through to substring-match their
  // base model — a notional estimate only (OpenAI's priority-tier multiplier is
  // 2.5×, but the opencode model id ↔ tier mapping is unconfirmed, so we don't
  // guess a separate rate).
  {
    vendorId: 'openai',
    match: 'gpt-5.5-pro',
    pricing: {
      inputPerMTok: 30,
      outputPerMTok: 180,
      cacheWritePerMTok: 30,
      cacheWrite1hPerMTok: 30,
      // No official cached-input price for -pro models — 0.5× input per this
      // file's stated cache-read convention (see OPENAI_PRICING block comment).
      cacheReadPerMTok: 15
    }
  },
  {
    vendorId: 'openai',
    match: 'gpt-5.5',
    pricing: {
      inputPerMTok: 5,
      outputPerMTok: 30,
      cacheWritePerMTok: 5,
      cacheWrite1hPerMTok: 5,
      cacheReadPerMTok: 0.5
    }
  },
  {
    vendorId: 'openai',
    match: 'gpt-5.4-pro',
    pricing: {
      inputPerMTok: 30,
      outputPerMTok: 180,
      cacheWritePerMTok: 30,
      cacheWrite1hPerMTok: 30,
      // No official cached-input price for -pro models — 0.5× input (see above).
      cacheReadPerMTok: 15
    }
  },
  {
    vendorId: 'openai',
    match: 'gpt-5.4-mini',
    pricing: {
      inputPerMTok: 0.75,
      outputPerMTok: 4.5,
      cacheWritePerMTok: 0.75,
      cacheWrite1hPerMTok: 0.75,
      cacheReadPerMTok: 0.075
    }
  },
  {
    vendorId: 'openai',
    match: 'gpt-5.4-nano',
    pricing: {
      inputPerMTok: 0.2,
      outputPerMTok: 1.25,
      cacheWritePerMTok: 0.2,
      cacheWrite1hPerMTok: 0.2,
      cacheReadPerMTok: 0.02
    }
  },
  {
    vendorId: 'openai',
    match: 'gpt-5.4',
    pricing: {
      inputPerMTok: 2.5,
      outputPerMTok: 15,
      cacheWritePerMTok: 2.5,
      cacheWrite1hPerMTok: 2.5,
      cacheReadPerMTok: 0.25
    }
  },
  {
    vendorId: 'openai',
    match: 'gpt-5.3-codex',
    pricing: {
      inputPerMTok: 1.75,
      outputPerMTok: 14,
      cacheWritePerMTok: 1.75,
      cacheWrite1hPerMTok: 1.75,
      cacheReadPerMTok: 0.175
    }
  },
  // gpt-5.2 — still listed by the ChatGPT catalog, and priced by both sources above
  // ($1.75 / $0.175 cached / $14.00); no cache-write rate is published for it.
  {
    vendorId: 'openai',
    match: 'gpt-5.2',
    pricing: {
      inputPerMTok: 1.75,
      outputPerMTok: 14,
      cacheWritePerMTok: 1.75,
      cacheWrite1hPerMTok: 1.75,
      cacheReadPerMTok: 0.175
    }
  },
  // GPT-4o
  {
    vendorId: 'openai',
    match: 'gpt-4o-mini',
    pricing: {
      inputPerMTok: 0.15,
      outputPerMTok: 0.6,
      cacheWritePerMTok: 0.15,
      cacheWrite1hPerMTok: 0.15,
      cacheReadPerMTok: 0.075
    }
  },
  {
    vendorId: 'openai',
    match: 'gpt-4o',
    pricing: {
      inputPerMTok: 2.5,
      outputPerMTok: 10,
      cacheWritePerMTok: 2.5,
      cacheWrite1hPerMTok: 2.5,
      cacheReadPerMTok: 1.25
    }
  },
  // GPT-4.1 — source: the models.dev catalog opencode-pricing.ts persists
  // (provider `openai`, snapshot of 2026-09-27). Without these three the ids
  // fell through to the `gpt-4` entry below and were priced at $30/$60 (ADR-081
  // §5). `-mini` / `-nano` MUST precede `gpt-4.1`, and all three `gpt-4`.
  {
    vendorId: 'openai',
    match: 'gpt-4.1-mini',
    pricing: {
      inputPerMTok: 0.4,
      outputPerMTok: 1.6,
      cacheWritePerMTok: 0.4,
      cacheWrite1hPerMTok: 0.4,
      cacheReadPerMTok: 0.1
    }
  },
  {
    vendorId: 'openai',
    match: 'gpt-4.1-nano',
    pricing: {
      inputPerMTok: 0.1,
      outputPerMTok: 0.4,
      cacheWritePerMTok: 0.1,
      cacheWrite1hPerMTok: 0.1,
      cacheReadPerMTok: 0.025
    }
  },
  {
    vendorId: 'openai',
    match: 'gpt-4.1',
    pricing: {
      inputPerMTok: 2,
      outputPerMTok: 8,
      cacheWritePerMTok: 2,
      cacheWrite1hPerMTok: 2,
      cacheReadPerMTok: 0.5
    }
  },
  // o3 / o4
  //
  // o3-pro — same source as GPT-4.1 above. It MUST precede `o3`, which it used
  // to match. The snapshot carries no cached-input discount for it and prices a
  // cached token at the input rate, so this does too (not this file's 0.5×
  // convention for -pro models: here there is a source to follow).
  {
    vendorId: 'openai',
    match: 'o3-pro',
    pricing: {
      inputPerMTok: 20,
      outputPerMTok: 80,
      cacheWritePerMTok: 20,
      cacheWrite1hPerMTok: 20,
      cacheReadPerMTok: 20
    }
  },
  {
    vendorId: 'openai',
    match: 'o4-mini',
    pricing: {
      inputPerMTok: 1.1,
      outputPerMTok: 4.4,
      cacheWritePerMTok: 1.1,
      cacheWrite1hPerMTok: 1.1,
      cacheReadPerMTok: 0.275
    }
  },
  {
    vendorId: 'openai',
    match: 'o3-mini',
    pricing: {
      inputPerMTok: 1.1,
      outputPerMTok: 4.4,
      cacheWritePerMTok: 1.1,
      cacheWrite1hPerMTok: 1.1,
      cacheReadPerMTok: 0.275
    }
  },
  // o3 — source: the models.dev catalog opencode-pricing.ts persists (provider
  // `openai`, snapshot of 2026-09-27). The old $10/$40 predates OpenAI's price
  // cut and, because this table wins over the snapshot, priced o3 5× too high.
  {
    vendorId: 'openai',
    match: 'o3',
    pricing: {
      inputPerMTok: 2,
      outputPerMTok: 8,
      cacheWritePerMTok: 2,
      cacheWrite1hPerMTok: 2,
      cacheReadPerMTok: 0.5
    }
  },
  // GPT-4-turbo fallback
  {
    vendorId: 'openai',
    match: 'gpt-4-turbo',
    pricing: {
      inputPerMTok: 10,
      outputPerMTok: 30,
      cacheWritePerMTok: 10,
      cacheWrite1hPerMTok: 10,
      cacheReadPerMTok: 5
    }
  },
  // GPT-4 fallback
  {
    vendorId: 'openai',
    match: 'gpt-4',
    pricing: {
      inputPerMTok: 30,
      outputPerMTok: 60,
      cacheWritePerMTok: 30,
      cacheWrite1hPerMTok: 30,
      cacheReadPerMTok: 15
    }
  },
  // GPT-3.5
  {
    vendorId: 'openai',
    match: 'gpt-3.5',
    pricing: {
      inputPerMTok: 0.5,
      outputPerMTok: 1.5,
      cacheWritePerMTok: 0.5,
      cacheWrite1hPerMTok: 0.5,
      cacheReadPerMTok: 0.25
    }
  }
]

// ---------------------------------------------------------------------------
// Google pricing (best-effort, flagship models)
// Gemini does not have formal cache-write/read costs via the API; we model
// cache fields as 0 (a conservative no-cost assumption).
// ---------------------------------------------------------------------------

const GOOGLE_PRICING: PricingEntry[] = [
  // Gemini 2.0 Flash
  {
    vendorId: 'google',
    match: 'gemini-2.0-flash',
    pricing: {
      inputPerMTok: 0.1,
      outputPerMTok: 0.4,
      cacheWritePerMTok: 0,
      cacheWrite1hPerMTok: 0,
      cacheReadPerMTok: 0.025
    }
  },
  // Gemini 1.5 Pro
  {
    vendorId: 'google',
    match: 'gemini-1.5-pro',
    pricing: {
      inputPerMTok: 1.25,
      outputPerMTok: 5,
      cacheWritePerMTok: 0,
      cacheWrite1hPerMTok: 0,
      cacheReadPerMTok: 0.3125
    }
  },
  // Gemini 1.5 Flash
  {
    vendorId: 'google',
    match: 'gemini-1.5-flash',
    pricing: {
      inputPerMTok: 0.075,
      outputPerMTok: 0.3,
      cacheWritePerMTok: 0,
      cacheWrite1hPerMTok: 0,
      cacheReadPerMTok: 0.01875
    }
  },
  // Gemini 2.5 Pro
  {
    vendorId: 'google',
    match: 'gemini-2.5-pro',
    pricing: {
      inputPerMTok: 1.25,
      outputPerMTok: 10,
      cacheWritePerMTok: 0,
      cacheWrite1hPerMTok: 0,
      cacheReadPerMTok: 0.3125
    }
  },
  // Gemini 2.5 Flash
  {
    vendorId: 'google',
    match: 'gemini-2.5-flash',
    pricing: {
      inputPerMTok: 0.15,
      outputPerMTok: 0.6,
      cacheWritePerMTok: 0,
      cacheWrite1hPerMTok: 0,
      cacheReadPerMTok: 0.0375
    }
  },
  // Gemini fallback
  {
    vendorId: 'google',
    match: 'gemini',
    pricing: {
      inputPerMTok: 1.25,
      outputPerMTok: 5,
      cacheWritePerMTok: 0,
      cacheWrite1hPerMTok: 0,
      cacheReadPerMTok: 0
    }
  }
]

// ---------------------------------------------------------------------------
// Aggregate pricing table
// ---------------------------------------------------------------------------

const PRICING_TABLE: PricingEntry[] = [...ANTHROPIC_PRICING, ...OPENAI_PRICING, ...GOOGLE_PRICING]

/** The vendors this file prices itself. Derived — never a second hand-kept list. */
const BUILTIN_VENDOR_IDS: ReadonlySet<VendorId> = new Set(PRICING_TABLE.map((e) => e.vendorId))

// ---------------------------------------------------------------------------
// Supplemental pricing (registered at runtime by main — pure; no I/O here)
// ---------------------------------------------------------------------------

/**
 * Runtime-registered supplemental entries, populated by opencode-pricing.ts
 * from models.dev. Replace-all semantics: each registerSupplementalPricing()
 * call replaces the previous batch (one source of truth per refresh).
 * Built-in PRICING_TABLE entries take precedence — supplemental is consulted
 * only when the built-in table returns null.
 *
 * Held as maps, not as the raw array: the batch is the whole models.dev catalog
 * (~7,400 entries across 222 providers) and findPricing runs per usage row, so
 * a linear scan cost ~30 µs a lookup. The maps are built once per registration.
 *
 * `supplementalByVendor` doubles as the set of recognised supplemental vendors:
 * a vendor is recognised when it is a KEY here, whatever its map contains.
 */
let supplementalByVendor: ReadonlyMap<VendorId, ReadonlyMap<string, ModelPricing>> = new Map()
/** Index for findPricing's cross-vendor fallback (step 3a) — see that doc comment. */
let supplementalAnyVendor: ReadonlyMap<string, ModelPricing> = new Map()

/** A free listing says nothing about what some other provider charges. */
function isFreeListing(pricing: ModelPricing): boolean {
  return pricing.inputPerMTok === 0 && pricing.outputPerMTok === 0
}

/**
 * Register models.dev-sourced (or any external) pricing entries.
 * Called by core/services/opencode-pricing.ts after fetching + persisting prices.
 * Pure: no I/O, no electron — main owns file persistence and calls this.
 *
 * Replace-all semantics: the entire supplemental batch is replaced on each call.
 * Built-in Anthropic/OpenAI/Google entries remain authoritative and are never replaced.
 *
 * Within a vendor, the FIRST entry for a model id wins, matching the scan order
 * this replaced. The cross-vendor index is built deliberately rather than in
 * plain registration order, because the batch now spans every provider
 * models.dev knows — resellers and free tiers included — and the fallback it
 * serves is a guess for a vendor we do not recognise at all. Its order is:
 * entries under a built-in vendor id first, then the rest in registration
 * order, first insert wins, and a free listing is never indexed.
 */
export function registerSupplementalPricing(entries: PricingEntry[]): void {
  const byVendor = new Map<VendorId, Map<string, ModelPricing>>()
  for (const entry of entries) {
    let models = byVendor.get(entry.vendorId)
    if (!models) {
      models = new Map()
      byVendor.set(entry.vendorId, models)
    }
    if (!models.has(entry.match)) models.set(entry.match, entry.pricing)
  }

  const anyVendor = new Map<string, ModelPricing>()
  for (const firstParty of [true, false]) {
    for (const entry of entries) {
      if (BUILTIN_VENDOR_IDS.has(entry.vendorId) !== firstParty) continue
      if (isFreeListing(entry.pricing)) continue
      if (!anyVendor.has(entry.match)) anyVendor.set(entry.match, entry.pricing)
    }
  }

  supplementalByVendor = byVendor
  supplementalAnyVendor = anyVendor
}

/**
 * Look up ModelPricing for a (vendorId, modelId) pair.
 * Resolution order:
 *   1. Built-in PRICING_TABLE (authoritative — Anthropic/OpenAI/Google).
 *      Matched by SUBSTRING (entry.match) so a single family entry (`sonnet`)
 *      covers every dated variant (`claude-sonnet-4-6`).
 *   2. Supplemental table (models.dev prices, registered at runtime).
 *      Matched by EXACT equality — entries are full models.dev model ids, so a
 *      shorter id (`claude-haiku-4-5`) must NOT shadow a longer variant
 *      (`claude-haiku-4-5-20251001`) the way substring matching would.
 *   3. Vendor-agnostic fallback — ONLY when vendorId itself is unrecognized (no
 *      entry, built-in or supplemental, is registered under it at all). This
 *      covers routing a model through a custom/gateway opencode provider (e.g. a
 *      company's internal OpenAI proxy, vendorId = the provider's own id) whose
 *      models are otherwise priced identically to a known vendor's. It does NOT
 *      run for a known vendor with an unpriced model (e.g. `openai` + a brand-new
 *      model id) — that stays a genuine miss, preserving existing vendor-scoped
 *      resolution:
 *        a. Exact modelId match in the cross-vendor supplemental index. The
 *           supplemental batch is the whole models.dev catalog, so one model id
 *           is often listed by a first-party vendor AND by resellers at their
 *           own margins, and by free tiers at 0. The index therefore prefers a
 *           built-in vendor's listing (see BUILTIN_VENDOR_IDS), then falls back
 *           to registration order, and never indexes a free listing — a gateway
 *           we cannot identify is not billing us at somebody else's free rate.
 *        b. Substring match across ALL built-in tables, in PRICING_TABLE's
 *           declared order (anthropic → openai → google). If the same match
 *           string existed under multiple vendors this picks the first
 *           declared — deterministic, documented here rather than disambiguated.
 * Returns null when no entry matches (caller falls back to engine-reported cost).
 */
function findPricing(vendorId: VendorId, modelId: string): ModelPricing | null {
  const lower = modelId.toLowerCase()
  let vendorRecognized = false
  for (const entry of PRICING_TABLE) {
    if (entry.vendorId === vendorId) {
      vendorRecognized = true
      if (lower.includes(entry.match)) return entry.pricing
    }
  }
  const vendorModels = supplementalByVendor.get(vendorId)
  if (vendorModels) {
    vendorRecognized = true
    const hit = vendorModels.get(lower)
    if (hit) return hit
  }
  if (vendorRecognized) return null

  const crossVendor = supplementalAnyVendor.get(lower)
  if (crossVendor) return crossVendor
  for (const entry of PRICING_TABLE) {
    if (lower.includes(entry.match)) return entry.pricing
  }
  return null
}

/**
 * Compute equivalent API cost (USD) from token counts.
 *
 * Returns null when the (vendorId, modelId) pair is not in the internal table —
 * the caller should fall back to engine-reported cost or tokens-only display.
 *
 * The cacheWrite / cacheWrite1h split mirrors Anthropic's billing model:
 * - cacheWriteTokens: 5-minute TTL cache writes (1.25× input rate)
 * - cacheWrite1hTokens: 1-hour TTL cache writes (2× input rate); MUST be ≤ cacheWriteTokens
 *   (they are the 1h-TTL SUBSET of cacheWriteTokens, not additive). The guard below
 *   clamps automatically; callers that don't distinguish the split pass 0 for
 *   cacheWrite1hTokens and everything is billed at the 5m rate.
 *
 * For non-Anthropic vendors, cacheWrite1h is set equal to cacheWrite in the table
 * (same rate), so passing either 0 or the full amount is equivalent.
 */
export function equivalentCostUsd(
  vendorId: VendorId,
  modelId: string,
  tokens: TokenCostInput
): number | null {
  const p = findPricing(vendorId, modelId)
  if (!p) return null

  const { inputTokens, outputTokens, cacheWriteTokens, cacheWrite1hTokens, cacheReadTokens } =
    tokens

  // Clamp: the 1h subset cannot exceed the total cache-write tokens.
  const cache1h = Math.min(Math.max(cacheWrite1hTokens, 0), cacheWriteTokens)
  const cache5m = cacheWriteTokens - cache1h

  return (
    (inputTokens / 1_000_000) * p.inputPerMTok +
    (outputTokens / 1_000_000) * p.outputPerMTok +
    (cache5m / 1_000_000) * p.cacheWritePerMTok +
    (cache1h / 1_000_000) * p.cacheWrite1hPerMTok +
    (cacheReadTokens / 1_000_000) * p.cacheReadPerMTok
  )
}
