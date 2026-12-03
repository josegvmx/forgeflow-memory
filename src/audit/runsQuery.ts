import { z } from 'zod';
import { ScenarioIdSchema } from './scenarioId.js';
import { Token } from './simEpisode.js';

// ============================================================
// Read-only benchmark query (R14 phase 4, step 2)
//
// Fixed filters and fixed aggregates over the `runs` table — no free SQL. Shared by GET /runs, the
// MCP tool query_runs and the benchmark page. Values are coerced, so the same schema reads a query
// string (GET /runs?seedMin=0) and JSON tool arguments ({ "seedMin": 0 }).
// ============================================================

/** Model names: what providers use ("claude-haiku-5-5", "gpt-4o-mini", "org/model:tag"). */
const ModelName = z.string().regex(/^[A-Za-z0-9_.:/@-]{1,100}$/, 'must be 1-100 letters, digits, or _ . : / @ -');
const Seed = z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

const FLAG_PAIR = /^([A-Za-z0-9_.:-]{1,64})=([A-Za-z0-9_.:-]{1,100})$/;

/**
 * A run's flag arm, exactly: "default" (no FORGEFLOW_* flag set) or "K=V,K=V" (exactly these flags,
 * values compared as text). Runs with other flag sets are a different arm, so they don't match.
 */
export const FlagsFilterSchema = z.string().max(1000).transform((s, ctx) => {
  if (s === 'default') return {} as Record<string, string>;
  const out: Record<string, string> = {};
  for (const part of s.split(',')) {
    const m = FLAG_PAIR.exec(part.trim());
    if (!m || m[1]! in out || Object.keys(out).length >= 20) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'flags must be "default" or up to 20 KEY=value pairs joined by commas' });
      return z.NEVER;
    }
    out[m[1]!] = m[2]!;
  }
  return out;
});

/** The inverse of FlagsFilterSchema: what to send to select a condition's flag arm. */
export const flagsParam = (flags: Record<string, string>): string =>
  Object.keys(flags).length === 0 ? 'default' : Object.keys(flags).sort().map(k => `${k}=${flags[k]}`).join(',');

export const RunsQuerySchema = z.object({
  scenario: ScenarioIdSchema.optional(),
  provider: Token.optional(),
  /** A model name, or "none" for rows without one (heuristic runs, app runs that didn't record it). */
  model: ModelName.optional(),
  source: z.enum(['eval', 'app']).optional(),
  seedMin: Seed.optional(),
  seedMax: Seed.optional(),
  /** A rate, or "none" for runs that didn't record one. */
  breakdownRate: z.union([z.literal('none'), z.coerce.number().min(0).max(1)]).optional(),
  /** Only runs of this flag arm: "default" or exact "K=V,K=V" (FlagsFilterSchema). */
  flags: FlagsFilterSchema.optional(),
  /**
   * Fault-injected runs answer a different question than benchmark runs, so they are left out
   * unless asked for: none (default) | only | any.
   */
  faults: z.enum(['none', 'only', 'any']).default('none'),
  /** Individual runs returned alongside the aggregates (newest first). 0 = aggregates only. */
  limit: z.coerce.number().int().min(0).max(200).default(50),
}).strict().refine(q => q.seedMin === undefined || q.seedMax === undefined || q.seedMin <= q.seedMax, {
  message: 'seedMin must not be above seedMax',
  path: ['seedMin'],
});

export type RunsQuery = z.infer<typeof RunsQuerySchema>;

/** One (scenario, provider, model) group. Rates are per LLM call; null where there were no calls. */
export interface RunsGroup {
  scenario_id: string;
  scenario_name: string;
  provider: string;
  model: string | null;
  n: number;
  seeds: number;
  units_mean: number;
  /** Mean cycle the plan finished, over runs that finished it; plan_done_share says how many did. */
  plan_done_cycle_mean: number | null;
  plan_done_share: number;
  /** Mean units delivered toward the plan (each product capped), over runs that recorded it; null when none did. */
  plan_delivered_mean: number | null;
  /** Units the plan asks for (the group's largest; one scenario has one plan). */
  plan_units: number | null;
  /** Runs that recorded plan fulfilment (rows from before it have none). */
  plan_recorded: number;
  /** Mean units delivered per product, over those runs. */
  units_by_product_mean: Record<string, number>;
  cost_usd: number;
  /** Total cost ÷ total units; null when no units. */
  cost_per_unit: number | null;
  llm_calls: number;
  llm_decision_share_mean: number | null;
  llm_priced_bid_share_mean: number | null;
  fallback_rate: number | null;
  /** Over runs that recorded truncation (truncated_recorded of n); null when none did or no calls. */
  truncated_rate: number | null;
  truncated_recorded: number;
  /** Up to 20 of the group's run ids, newest first: what an aggregate is cited by ([run:<id>]). */
  sample_run_ids: string[];
}

/**
 * One comparable condition among the matching runs: a breakdown rate and a flag arm. Groups mix
 * conditions; a fair provider-vs-heuristic comparison stays inside one (the benchmark page).
 */
export interface RunsCondition {
  breakdown_rate: number | null;
  /** Flag values as text; {} = defaults. Send back as flagsParam(flags). */
  flags: Record<string, string>;
  n: number;
  seeds: number;
  providers: string[];
}

export interface RunsListRow {
  run_id: string;
  scenario_id: string;
  scenario_name: string;
  source: 'eval' | 'app';
  provider: string;
  model: string | null;
  seed: number | null;
  breakdown_rate: number | null;
  faults: string[];
  /** FORGEFLOW_* flags set for the run, values as text; {} = defaults. */
  flags: Record<string, string>;
  units: number;
  plan_done_cycle: number | null;
  units_by_product: Record<string, number>;
  plan_units: number | null;
  plan_delivered: number | null;
  plan_beyond: number | null;
  cost_usd: number;
  llm_calls: number;
  llm_decision_share: number | null;
  llm_priced_bid_share: number | null;
  fallbacks: number;
  truncated: number | null;
  replay_url: string | null;
  created_at: string;
}

export interface RunsResult {
  filters: RunsQuery;
  /** Runs matching the filters (all of them, not just `runs`). */
  total: number;
  groups: RunsGroup[];
  /** Distinct (breakdown rate, flag arm) among the matching runs, most runs first (up to 50). */
  conditions: RunsCondition[];
  runs: RunsListRow[];
}
