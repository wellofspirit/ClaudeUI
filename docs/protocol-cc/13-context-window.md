# 13 — Context window resolution

How cli.js decides a model's context window size, and how ClaudeUI mirrors it.
This is not a wire-protocol concern (nothing crosses stdio), but it lives here
because it's reverse-engineered cli.js behavior that drifts with Claude Code's
tested version (`src/shared/harness-manifests/claude.json#tested`) and ClaudeUI
replicates it independently.

**2.1.353 (2026-12-20):** `initialize.models` matched 2.1.346 on the official and patched
macOS binaries. No model ID or context-anchor drift was found in the arm64 string pool.
The AOT image does not expose a full source-level pricing or capability table.

Verified against cli.js **2.1.268**. The 2.1.268 catalog is byte-identical to
2.1.261's except for `effort_cost_index` on fable-5-1/mythos-5-1 (which we do
not mirror) and a new `CLAUDE_CODE_MODEL_CAPABILITIES` env override — same 30
models, same context/pricing/capability records.

**2.1.334 (2026-12-03):** baked catalog compared against 2.1.333 (pristine darwin-arm64 concats): identical
except `claude-opus-5-5.capabilities` gains `artifact_design_cards` (@2411108; not mirrored). Pricing
tiers, windows, aliases, defaults, default effort and output limits are unchanged. The `modelPricing`
settings schema (@1034898; a settings key, not the catalog) gains `cacheWrite5m`, `cacheWrite1h`,
`cacheWrite` and `longPrompt {abovePromptTokens, input, output, cacheRead, cacheWrite5m, cacheWrite1h}`;
ClaudeUI has no reader for it, so there is no mirror change. The auto-compact window moved: 13.6.

**2.1.333 (2026-12-01):** baked catalog compared against 2.1.330: same 24 models, ids, windows, pricing
tiers, `latest_per_family` and first-party alias targets (`opus` → `claude-opus-5-5`, `sonnet` →
`claude-sonnet-5-5`, `haiku` → `claude-haiku-5-5`, `fable` → `claude-fable-5-2`); `alias_migration` is
still `{}`. Only `aliases.*.per_provider` moved (bundle @2225479): foundry `opus` → `claude-opus-5-5`
(was `claude-opus-4-6`), vertex and foundry `sonnet` → `claude-sonnet-5-5` and mantle `sonnet` →
`claude-sonnet-5` (all three were `claude-sonnet-4-5`). ClaudeUI mirrors first-party targets only
(13 §13.4), so there is no mirror change.

**2.1.330 (2026-11-23):** baked catalog compared record by record against 2.1.326: same 24 models,
ids, aliases (`opus` → `claude-opus-5-5`, `sonnet` → `claude-sonnet-5-5`, `haiku` →
`claude-haiku-5-5`, `fable` → `claude-fable-5-2`), `latest_per_family`, windows, pricing tiers,
`default_effort` and output limits; `alias_migration` is still `{}`. Only capability flags were
added, and none is mirrored: `send_user_file_input_whole` on `claude-opus-4-8` and `claude-opus-5`,
and `script_output_cost` on `claude-fable-5-2`. The resolver is unchanged.

**2.1.326 (2026-11-17):** baked catalog compared record by record against 2.1.321: same 24 models,
aliases, windows, pricing tiers, `default_effort` and output limits; only `vertex_fast_mode` was
added to the capabilities of `claude-fable-5-2` and `claude-mythos-5-2` (not mirrored). The
resolver changed: an unrecognised model id is assumed 1M (2.1.323, was 200K) and
`CLAUDE_CODE_MAX_CONTEXT_TOKENS` sets the window of any unrecognised id (2.1.325, was non-`claude-`
ids only); 13.1 rows 5–7 and 13.4 now mirror both. `IMPLICIT_1M_BASE_MODELS` gained
`claude-mythos-preview` (cli.js's 1M special id).

**2.1.321 (2026-11-10):** two new models, compared field by field against 2.1.319's catalog (22 → 24
models; `schema_version`, `alias_migration` (still `{}`) and every other record identical):

- `claude-fable-5-2` (Fable 5.2): `window:1e6, native_1m, supports_1m_beta`, 128K output, pricing
  `tier_8_40_cache_read_0_20` — input $8, output $40, cache write $10 (5m) / $16 (1h), cache read
  $0.20, web search $0.01 (a new tier; Fable 5.1 stays `tier_10_50_cache_read_0_25`),
  `default_effort:"medium"` (Fable 5.1 was `high`), no `effort_cost_index`, `fallback_3p:
"claude-fable-5-1"`, `advisor_rank:10`, capabilities `effort`, `max_effort`, `xhigh_effort`,
  `adaptive_thinking`, `fast_mode`, `refusal_fallback`, `fable_5_2_prompt_bundle` and the rest of the
  Fable 5.1 set.
- `claude-mythos-5-2` (Mythos 5.2): the same numbers and `tier_8_40_cache_read_0_20`, first party
  only (every other provider id `null`).

`aliases.fable.default` and `latest_per_family.fable` moved to `claude-fable-5-2` (gateway stays
`claude-fable-5`); `best` moved from `fable` to `opus` (not mirrored). The catalog's signed served
snapshot embedded in the same bundle (`provider_alias_targets`) still says `fable` →
`claude-fable-5-1`; alias resolution is served per account (ADR-100), so a session may still report
5.1 until the served catalog moves. Mirror changes: `pricing.ts` gained `fable-5-2` and
`mythos-5-2` entries ahead of the generic ones, `defaultEffort()` returns `medium` for both,
`canonicalizeModelValue('fable' | 'fable[1m]')` now returns `claude-fable-5-2` (it had no `fable`
case; Fable 5.1's `high` default matched the unknown-family fallback, 5.2's `medium` does not).
`IMPLICIT_1M_BASE_MODELS` needs no change (`claude-fable-5` / `claude-mythos-5` prefixes cover both)
and neither do the xhigh/adaptive/max-output heuristics.

**2.1.319 (2026-11-09):** the baked catalog is **byte-identical** to 2.1.317's; no mirror change in `src/shared/`.

**2.1.317:** complete baked catalog compared model by model against 2.1.308: same 22 models,
same ids, aliases (`opus` → `claude-opus-5-5`, `sonnet` → `claude-sonnet-5-5`, `haiku` →
`claude-haiku-5-5`, `fable` → `claude-fable-5-1`) and `latest_per_family`, same `context`
records (`window`, `native_1m`, `maximum_window`, `clamp_long_context_without_beta`,
`supports_1m_suffix`), same `max_output_tokens`, pricing tiers, `default_effort`,
`effort_cost_index` and `image_limits`. Only capability flags moved: `tool_loaded_text` appears
on 18 of the 22 models, and `total_tokens_reminder` is gone from `claude-opus-5-5` and
`claude-sonnet-5-5`. Neither flag is mirrored, so `IMPLICIT_1M_BASE_MODELS`, the alias targets and
`context-window.ts` need no change. Provider-specific runtime resolution was not re-verified.

**2.1.285:** one new model, `claude-sonnet-5-5` (Sonnet 5.5): 1M native
(`context:{window:1e6,native_1m:!0}`), 128K output (`default` and `upper`),
`tier_2_10` pricing, `default_effort:"medium"`, capabilities `effort`,
`max_effort`, `xhigh_effort` and `adaptive_thinking`, plus the new
`org_locked_thinking`. The `sonnet` alias and `latest_per_family.sonnet` moved
from `claude-sonnet-5` to `claude-sonnet-5-5`; the per-provider sonnet targets did
not change. `IMPLICIT_1M_BASE_MODELS` needs no change because the
`claude-sonnet-5` prefix covers it. `canonicalizeModelValue` now maps
`sonnet`/`sonnet[1m]` → `claude-sonnet-5-5`, and `pricing.ts` gained a `sonnet-5`
entry at `tier_2_10` ($2/$10, cache write $2.50 / 1h $4, read $0.20). Sonnet 5
itself had been `tier_2_10` since at least 2.1.280, but ClaudeUI billed it at the
Sonnet 4.x $3/$15 until this entry. `defaultEffort()` now mirrors the catalog's
`default_effort` (`medium` for Opus 5.5 and Sonnet 5.5, which Opus 5.5 already
had at 2.1.280), and aliases are judged by the model they resolve to.

**2.1.308:** complete baked catalog is byte-identical to 2.1.306 (19,901 characters): models, aliases, context limits, pricing tiers, capabilities, default effort and output limits need no mirror change. Native `--help` is unchanged. Provider-specific runtime resolution was not re-verified.

**2.1.306:** no model added or removed and every alias unchanged (`opus` →
`claude-opus-5-5`, `sonnet` → `claude-sonnet-5-5`, `haiku` → `claude-haiku-5-5`,
`fable` → `claude-fable-5-1`). Three per-model facts moved: Sonnet 5.5's pricing
record is now `tier_2_10_cache_read_0_10` (cache read $0.10/MTok, the 2.1.296
change; `pricing.ts` splits `sonnet-5-5` from `sonnet-5`), `maximum_window:1e6`
and `clamp_long_context_without_beta` appeared on the beta-1M models (Sonnet
4/4.5/4.6, Opus 4.6 — `native_1m` and therefore `IMPLICIT_1M_BASE_MODELS` are
unchanged), and every model gained the `total_tokens_reminder` capability plus
image limits of 2576×2576 / 4784 tokens (previously 2000×2000; not mirrored).
`effort_cost_index` is still not mirrored.

**2.1.293:** one new model, `claude-haiku-5-5` (Haiku 5.5): 1M native
(`context:{window:1e6,native_1m:!0}`), 128K output (`default` and `upper`),
`haiku_55` pricing (input $0.10, output $0.50, cache write $0.125 / 1h $0.20, read
$0.01; above 100K prompt tokens $0.50 / $2.50 / $0.625 / $1 / $0.05),
`default_effort:"medium"`, capabilities `effort`, `max_effort`, `xhigh_effort`,
`adaptive_thinking`, `rejects_disabled_thinking` and `org_locked_thinking`. The
first-party `haiku` alias and `latest_per_family.haiku` moved from
`claude-haiku-4-5` to `claude-haiku-5-5`; every third-party per-provider haiku target
stays `claude-haiku-4-5`. `fable`, `opus` and `sonnet` are unchanged.
`mid_conv_system` was dropped from several models (not mirrored). Alias
resolution is served per account, not fixed by the release: on the same 2.1.293
binary `haiku` resolved to `claude-haiku-4-5-20251001` on 2026-10-08 and to
`claude-haiku-5-5` on 2026-10-09, after a served model-catalog refresh (both in
the `initialize` row and in a real turn's `system/init.model`). ClaudeUI therefore
follows cli.js: a session on `default` or any family alias takes its window,
capabilities and price from `system/init.model`, a picker row from its
`resolvedModel` (ADR-100). The fallbacks now mirror the baked catalog:
`canonicalizeModelValue('haiku')` → `claude-haiku-5-5`, `claude-haiku-5` and
`haiku` are implicit-1M, the effort/thinking heuristics and `defaultEffort` treat
Haiku 5.x like the other 5.x models, and `pricing.ts` has a `haiku-5` entry (the
long-prompt tier is not modelled).

Partial 2.1.280 drift check: the baked catalog's native-1M model prefixes
remain covered by `IMPLICIT_1M_BASE_MODELS`; its `opus` default moved to
`claude-opus-5-5` and its `tier_4_20_cache_read_0_20` is now mirrored in
`model-capabilities.ts` and `pricing.ts`. The env/beta/remote gate strings
remain present. This is not a full re-verification of all capabilities or
provider-specific alias resolution; the banner above remains 2.1.268.

---

## 13.1 cli.js resolution chain

Since 2.1.261 (chunked bundle) the per-model facts live in a **baked model
catalog** — a hand-maintained literal object (search
`"Hand-maintained baked-in model catalog"`) with one record per model carrying
`context:{window, native_1m, native_1m_3p, supports_1m_beta, supports_1m_suffix}`,
`max_output_tokens`, `pricing`, `capabilities`, `default_effort` and the alias
tables. The resolver consults it in this order (first match wins; behavior of
the pre-2.1.261 `DR(model, betas)` chain, now catalog-driven):

| #   | Condition                                                                              | Window       |
| --- | -------------------------------------------------------------------------------------- | ------------ |
| 0   | `DISABLE_COMPACT` set **and** `CLAUDE_CODE_MAX_CONTEXT_TOKENS` parses to > 0           | env value    |
| 1   | `/\[1m\]/i.test(modelName)`                                                            | 1,000,000    |
| 2   | request betas include `context-1m-2025-08-07` **and** catalog `supports_1m_beta`       | 1,000,000    |
| 3   | catalog `context.native_1m` (see 13.2)                                                 | 1,000,000    |
| 4   | `claude-sonnet-4-6` + remote config `clientDataCache.kelp_forest_sonnet` parses to > 0 | remote value |
| 5   | a recognised model with no window above (catalog record or legacy id)                  | 200,000      |
| 6   | an unrecognised id: `CLAUDE_CODE_MAX_CONTEXT_TOKENS` when > 0 (2.1.325)                | env value    |
| 7   | an unrecognised id otherwise (2.1.323; 200,000 before)                                 | 1,000,000    |

Recognised means the canonicaliser (`P1` in 2.1.326: exact catalog ids, then substrings, and
`claude-opus-4` / `claude-sonnet-4` not followed by a one-digit minor as the 4.0 records) lands on
a catalog record, a legacy id (`claude-3-opus`, `claude-3-sonnet`, `claude-3-haiku`) or
`claude-mythos-preview` (1M), for the value, its alias resolution or the value with `[1m]`/`[2m]`
stripped. Row 6 applies to any unrecognised id; before 2.1.325 the env value only set non-`claude-`
ids. All 1M paths (1–3, 7) are killed by `CLAUDE_CODE_DISABLE_1M_CONTEXT` (truthy per
boolean-env semantics: `1`/`true`/`yes`/`on`, case-insensitive). All three
gates re-verified present in 2.1.261 (`CLAUDE_CODE_DISABLE_1M_CONTEXT`,
`kelp_forest_sonnet`, `context-1m-2025-08-07`).

## 13.2 Implicit-1M models — catalog `native_1m`

Models whose catalog record says `context:{window:1e6,native_1m:!0}` get 1M
**without** `[1m]` in the name. In 2.1.261:

```
claude-fable-5    claude-fable-5-1    claude-mythos-5    claude-mythos-5-1
claude-opus-4-7   claude-opus-4-8     claude-opus-5      claude-sonnet-5
```

(2.1.321 adds `claude-fable-5-2` and `claude-mythos-5-2`, both covered by the prefixes above.)

Provider gating moved into the catalog: `native_1m_3p:{bedrock,vertex,foundry}`
per model (in 2.1.261 only `claude-sonnet-5` grants all three; the opus/fable
records carry `supports_1m_beta` / `supports_1m_suffix` instead).

Model names are still normalized to base ids by lowercase **substring** match,
so dated ids (`claude-fable-5-20260315`) and provider-prefixed ids (Bedrock
`us.anthropic.claude-opus-4-8-…`) resolve to their base model. Point releases
resolve most-specific-first (`claude-fable-5-1` before `claude-fable-5`).

## 13.3 Alias resolution — catalog `aliases`

Picker aliases resolve to concrete models via the catalog's `aliases` table
(`default` + `per_provider` overrides) before the window resolver ever sees
them. As of 2.1.333 (rows say when a target moved):

| Alias         | Resolves to (first-party default)                                                                                                                                                                                                                               | Window |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| `fable`       | `claude-fable-5-2` since 2.1.321 (`claude-fable-5-1` before; gateway: `claude-fable-5`)                                                                                                                                                                         | 1M     |
| `opus`        | `claude-opus-5-5` (gateway: `claude-opus-4-7`; foundry: `claude-opus-4-6` before 2.1.333; `claude-opus-5` before Opus 5.5)                                                                                                                                      | 1M     |
| `sonnet`      | `claude-sonnet-5-5` since 2.1.285 (vertex/foundry: `claude-sonnet-5-5` since 2.1.333; mantle: `claude-sonnet-5` since 2.1.333; bedrock: `claude-sonnet-4-5`, anthropic_aws/gateway: `claude-sonnet-4-6`; vertex/foundry/mantle were `claude-sonnet-4-5` before) | 1M¹    |
| `haiku`       | `claude-haiku-5-5` since 2.1.293 (every provider and gateway: `claude-haiku-4-5`)                                                                                                                                                                               | 1M¹    |
| `<alias>[1m]` | resolved model + `[1m]` suffix                                                                                                                                                                                                                                  | 1M     |

¹ first-party; the bedrock, anthropic_aws and gateway sonnet targets and every per-provider haiku
target are 200K models (row 4's kelp_forest override may apply to sonnet-4-6). The window of the
2.1.333 vertex/foundry/mantle sonnet targets was not re-derived.

## 13.4 ClaudeUI's mirror

Core resolver: `resolveContextWindow(modelValue)` in
`src/shared/model-capabilities.ts`. It replicates rows 1, 3, 5 and 7 (`isUnrecognisedModel` holds
the recognised set: `IMPLICIT_1M_BASE_MODELS`, `KNOWN_200K_BASE_MODELS` and `KNOWN_200K_PATTERNS`,
the picker aliases) and resolves the `fable`/`opus` aliases itself. `getContextWindowSize()` in
`src/core/services/context-window.ts` wraps it, layering on row 6 and the
`CLAUDE_CODE_DISABLE_1M_CONTEXT` kill switch, both read host-process-side
only (the renderer has no access to that env var, so it calls the shared
resolver directly).

The window is computed **once, in the main process**, and the resulting
`usedPercentage` / `remainingPercentage` ride along in `StatusLineData`:

- **Live** — `claude-session.ts` `buildStatusLineFromAccumulators()` /
  reconciliation via `computeTokenMetrics`. `setModel` re-emits the status line
  on a model switch, so the percentage stays reactive.
- **History** — `session-history.ts` `computeTokenMetrics`.

The renderer's `StatusLine` (`InputBox/View.tsx`) just renders the
main-computed value — it no longer recomputes the window. A prior renderer-side
recompute was the source of two bugs (see history below).

**`default` and other server-resolved aliases.** We store the picker alias, not
the resolved id, so `default` alone can't be sized (it could be Opus → 1M or
Sonnet → 200K depending on account/config). The resolved canonical id is
recovered from the wire instead:

- Live: the `model` field on `system/init` (4.2) → `claude-session.ts`
  `resolvedModelId`, which `effectiveModel` (window, capabilities, price) prefers
  whenever `this.model` is `default` or a family alias (an `<alias>[1m]` keeps
  its `[1m]`).
- History: the `message.model` on the latest main-chain assistant line in the
  transcript → `computeTokenMetrics` `transcriptModel`, which takes precedence
  over the caller-supplied alias (the transcript records the resolved id).

Known divergences (accepted):

- **No provider gate** (13.2): we assume 1M-eligible. A custom-endpoint user
  may see 1M displayed where cli.js compacts at 200K.
- **No beta header path** (13.1 row 2): ClaudeUI never sends custom betas.
- **No remote-config override** (13.1 row 4): sonnet-4-6 stays 200K for us
  even if the server-side experiment raises it.
- **No `DISABLE_COMPACT` + `CLAUDE_CODE_MAX_CONTEXT_TOKENS` override** (13.1 row 0); row 6, the
  same variable for an unrecognised id, is mirrored.
- **A raw `opusplan` / `best`** reads 200K, as cli.js's resolver does for the raw value; the live
  window follows the model `system/init` reports.

History: before 2026-06 the renderer did its own `/1m/i` test against the model
picker _description_, which (a) missed every implicit-1M model (Fable 5 / Opus
4.8 carry no "1m" marker) so they were capped at 200K, and (b) clobbered the
correct main-computed value for loaded historical sessions, sizing them off the
store's `selectedModel` (often `default`) rather than the model that actually
ran. Both fixed by deleting the renderer recompute and resolving `default` from
the init / transcript model id.

## 13.5 Drift check on version bump

When Claude Code's tested version bumps:

1. Locate the baked catalog. Through 2.1.334: search cli.js for
   `"Hand-maintained baked-in model catalog"`; every per-model fact (window,
   native_1m, pricing tier, capabilities, aliases) is in that literal. From
   2.1.339 the binary is compiled ahead of time and has no cli.js: read the
   model list from the `initialize` reply (09 §9.3), and search the
   binary's strings for the model ids, alias targets and gate names the steps
   below compare (string constants survive in the compiled image's pool).
2. Diff the `context:{window:1e6,native_1m:!0}` model set against
   `IMPLICIT_1M_BASE_MODELS` in `src/shared/model-capabilities.ts` (remember
   substring matching — a point release like `claude-fable-5-1` is already
   covered by its `claude-fable-5` prefix; a new family/major like
   `claude-opus-5` is NOT).
3. Re-check the catalog's `aliases` table (`fable`/`opus`/`sonnet`/`haiku`
   defaults) against `IMPLICIT_1M_ALIASES` and `canonicalizeModelValue`.
4. Also diff `pricing_tiers` + per-model `pricing` against
   `src/shared/pricing.ts`, and `capabilities`/`default_effort`/
   `max_output_tokens` against the id-heuristics in `model-capabilities.ts`
   (supportsEffort / supportsXhighEffort / supportsAdaptiveThinking /
   defaultEffort / maxOutputTokens).
5. Verify the env/beta/remote gates still exist (grep
   `CLAUDE_CODE_DISABLE_1M_CONTEXT`, `kelp_forest_sonnet`,
   `context-1m-2025-08-07`) and update the version banner above.

## 13.6 The 2.1.334 auto-compact window

**Read from the bundle (darwin-arm64 concat, offsets @N) and probed live once; not a catalog change.**
From 2.1.334 cli.js can shrink a native-1M model's auto-compact window to 400,000 tokens, so compaction
fires at 367,000 (window minus the 13,000 buffer and 20,000 output reserve; those constants are
unchanged) instead of near 967,000. The model's own window (`maxTokens` before enrolment) stays 1M.

- **Flag.** `tengu_glimmering_blanket` (@9314589; absent in 2.1.333). The gate is
  `CIn(){return!nC(oK)&&(tN()||a())}`, with `tN(){return!Gd()||!Un()}`. `Gd()` is true when the flags
  are in reach: `lV()===null&&(hSe()||hz())`. The window is therefore on without the served flag
  when the flags are **out of reach**:
  - `lV()` is set by `CLAUDE_CODE_DISABLE_FEATURE_FLAGS` or `DISABLE_GROWTHBOOK`;
  - `hSe()` is `!Sh()`, and `Sh()` (`Mb()||nS()||Jr()!==null||oFn()`) is true for telemetry off (`vmt` @462391: `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`,
    `DISABLE_TELEMETRY` or `DO_NOT_TRACK`), a non-first-party provider, gateway auth, or
    `CLAUDE_CODE_CUSTOM_OAUTH_URL`.
- **Window source.** The experiment chain `UEt` (@13774117) is `$Et(...)??pqn(...)??mqn(...)??(n?hqn(e):void 0)`;
  2.1.333's `hCt` (@13640243) lacks the last term. `hqn` reads `sFo` only when
  `longContextWindowWithoutOptIn===1e6&&Pw(e)===1e6`. The value comes from `A9e` (@13772723):
  `Q5r()?{windows:{default:mus(n)}}:<served flag>`, and is accepted only within 300,000 (`kqn`) to 1,000,000.
  `mus` (@13772115) returns 400,000 when the entrypoint is in the set `uus`, the model has a catalog
  entry and `servedDefaultAutoCompactWindow` is undefined.
- **Entrypoints (`uus`).** `cli`, `claude-code-github-action`, `claude-desktop`, `claude-desktop-3p`,
  `claude-vscode`, `sdk-cli`, `sdk-py`, `sdk-ts`. ClaudeUI's `claude-desktop` entrypoint is in the set.
- **Models.** Every native-1M catalog model: `claude-haiku-5-5`, `claude-sonnet-5`, `claude-sonnet-5-5`,
  `claude-opus-4-7`, `claude-opus-4-8`, `claude-opus-5`, `claude-opus-5-5`, `claude-fable-5`,
  `claude-fable-5-1`, `claude-fable-5-2`, `claude-mythos-5`, `claude-mythos-5-1`, `claude-mythos-5-2`.
- **Enrolment.** `Kh` (@23894098) runs on a main-thread request. At the session's first request it
  enrols; after that, a session that has not enrolled can still enrol at a later request while its
  context is below 200,000 tokens (`Ob`). When enrolment is evaluated (the first request, a model
  change, a new first message) with a context of at least 200,000, it is undone (`xu`) if the context
  already reaches the new threshold before any reply, or a recorded message was larger than the new
  window; an enrolled session that reaches 367,000 mid-conversation compacts. Until enrolment the
  session reports the 1M window. (Read from the bundle; only the first-request case was probed.)
- **Opt-outs.** The `autoCompactWindow` setting (top level, or `modelSettings.<model>.autoCompactWindow`;
  new `/config` row, @63640801), `CLAUDE_CODE_AUTO_COMPACT_WINDOW`, and a valid
  `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` on a non-remote session (`!b9e()&&Lye()!==void 0` yields 0).
- **Cap.** The threshold gains a `compactAtMost` limit: `G0` (@13768445) is
  `let r=Math.min(e-_We,n.compactAtMost??1/0)`.
- **SDK surface.** `get_context_usage` gains `autoWindow` and `autoWindowAnnouncement` (@3352015, 07 §7.3);
  the `auto_compact_window` informational tag (04 §4.27).
- **Live probe (2026-12-03, `claude-desktop` entrypoint, `stream-json`, haiku, first-party login,
  `--no-session-persistence`, `--settings {"autoCompactEnabled":true}`).** Before the first turn:
  `maxTokens` 1,000,000, `autoCompactThreshold` 967,000, `autocompactSource` `model-default`. After the first turn:
  `maxTokens` 400,000, `autoWindow` 400,000, `autoCompactThreshold` 367,000, `autocompactSource`
  `experiment`, and the percentage is relative to 400K. The patched and the official 2.1.334 binaries
  gave identical values. No `system/informational` notice appeared on stdio. With the probing account's
  own settings (`autoCompactEnabled: false`) there is no `autoWindow` and the threshold is absent.

**What ClaudeUI does with it (owner ruling 2026-12-03).** ClaudeUI learns the window from cli.js instead of
mirroring the rule. After the first result of a spawn that queried the model (`duration_api_ms` is not 0,
so the session has had its first request), and again at the first such result after a model change (its
own `setModel`, or a new model in `system/init`) or a local command (`/autocompact`, `/config`: the new
window shows after the next model turn, not at the command itself), `claude-session.ts` calls
`get_context_usage` once with `detail: "summary"` (a few ms, no token-count calls, 07 §7.3), and parses it with
`src/core/services/cli-context-window.ts`: `maxTokens` becomes the status line's `contextWindow.size` and
`autoCompactThreshold` its `compactAt` (`null` when `isAutoCompactEnabled` is false). The context meter,
the context-pressure watcher and the Settings ceiling rows (`effectiveCeilingPercent` in
`src/shared/context-pressure.ts`) follow it. Without those fields (an older or system build, a reply that
failed, a cold-loaded session) they keep the model mirror above and the window − 33k rule.
