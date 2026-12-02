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

export const RunsQuerySchema = z.object({
  scenario: ScenarioIdSchema.optional(),
  provider: Token.optional(),
  /** A model name, or "none" for rows without one (heuristic runs, app runs that didn't record it). */
  model: ModelName.optional(),
  source: z.enum(['eval', 'app']).optional(),
  seedMin: Seed.optional(),
  seedMax: Seed.optional(),
  breakdownRate: z.coerce.number().min(0).max(1).optional(),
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
  units: number;
  plan_done_cycle: number | null;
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
  runs: RunsListRow[];
}
