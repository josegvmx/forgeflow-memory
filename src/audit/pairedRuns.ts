import { flagsParam, type RunsQuery, type RunsListRow } from './runsQuery.js';

// ============================================================
// Seed-paired comparison with the heuristic — the same rule as the Benchmark tab (public/benchmark.js),
// for the MCP tool query_runs and the /recommend agent's query_runs.
//
// Run groups mix conditions (breakdown rates, flag arms), so a group mean against the heuristic's isn't
// like for like. Inside ONE condition (scenario + breakdown rate + flag arm), each AI run is paired with
// the heuristic run of the same seed — same breakdown schedule, only the decision maker differs.
// ============================================================

/** Seeds needed before a paired difference reads as a result rather than a hint. */
export const MIN_PAIRED_SEEDS = 3;

export interface SeedPair {
  seed: number;
  /** units − heuristic units */
  delta: number;
  /** plan_delivered − heuristic plan_delivered, when both runs recorded it. */
  delta_plan_delivered?: number;
  run_id: string;
  heuristic_run_id: string;
}

export interface PairedComparison {
  provider: string;
  model: string | null;
  /** Seeds where both this group and the heuristic have a run. */
  seeds: number;
  /** Mean of (units − heuristic units on the same seed). */
  mean_delta_units: number;
  min_delta: number;
  max_delta: number;
  better: number;
  same: number;
  worse: number;
  /**
   * Mean difference in units delivered toward the plan (each product capped at its quantity), over the
   * pairs where both runs recorded it; null when none did. Next to mean_delta_units it says whether the
   * extra output counts toward the plan or goes beyond it (another product mix).
   */
  mean_delta_plan_delivered: number | null;
  plan_pairs: number;
  /** Per seed, with the two runs to cite ([run:<id>]). */
  pairs: SeedPair[];
  /** Set when the evidence is thin (fewer than MIN_PAIRED_SEEDS seeds). */
  note?: string;
}

export interface PairedResult {
  /** The condition the pairs come from. */
  condition: { scenario: string; breakdownRate: number | 'none'; flags: string };
  heuristic_runs: number;
  comparisons: PairedComparison[];
  /** Groups that couldn't be paired (no seed, no seed in common, no heuristic runs). */
  unpaired: Array<{ provider: string; model: string | null; runs: number; reason: string }>;
}

/** The query names one condition (scenario, breakdown rate and flag arm), so pairing is like for like. */
export const pinsCondition = (q: RunsQuery): boolean =>
  q.scenario !== undefined && q.breakdownRate !== undefined && q.flags !== undefined;

export const PAIRING_HINT =
  'Groups mix breakdown rates and flag settings (see conditions). To compare a provider with the heuristic like for like, ' +
  'call again with scenario, breakdownRate and flags of one condition (flags as in its flags_param): the answer then ' +
  'includes paired — each AI run matched with the heuristic run of the same seed.';

const isHeuristic = (p: string) => p === 'heuristic';
const key = (r: { provider: string; model: string | null }) => `${r.provider}|${r.model ?? ''}`;

/**
 * Pair every non-heuristic group's runs with the heuristic runs of the same seed. `runs` must all come
 * from one condition (pinsCondition). Several runs on one seed are averaged; unseeded runs can't pair.
 */
export function pairWithHeuristic(q: RunsQuery, runs: readonly RunsListRow[]): PairedResult {
  const condition = { scenario: q.scenario!, breakdownRate: q.breakdownRate!, flags: flagsParam(q.flags!) };
  const bySeed = (rs: readonly RunsListRow[]) => {
    const m = new Map<number, RunsListRow[]>();
    for (const r of rs) if (r.seed != null) (m.get(r.seed) ?? m.set(r.seed, []).get(r.seed)!).push(r);
    return m;
  };
  const mean = (xs: number[]) => xs.reduce((a, x) => a + x, 0) / xs.length;
  const heuristic = runs.filter(r => isHeuristic(r.provider));
  const base = bySeed(heuristic);
  const groups = new Map<string, RunsListRow[]>();
  for (const r of runs) if (!isHeuristic(r.provider)) (groups.get(key(r)) ?? groups.set(key(r), []).get(key(r))!).push(r);

  const comparisons: PairedComparison[] = [];
  const unpaired: PairedResult['unpaired'] = [];
  for (const rs of groups.values()) {
    const { provider, model } = rs[0]!;
    if (!heuristic.length) { unpaired.push({ provider, model, runs: rs.length, reason: 'no heuristic runs in this condition' }); continue; }
    const pairs: SeedPair[] = [];
    for (const [seed, own] of bySeed(rs)) {
      const h = base.get(seed);
      if (!h) continue;
      const planOwn = own.filter(r => r.plan_delivered != null), planH = h.filter(r => r.plan_delivered != null);
      pairs.push({
        seed, delta: mean(own.map(r => r.units)) - mean(h.map(r => r.units)),
        ...(planOwn.length && planH.length ? { delta_plan_delivered: mean(planOwn.map(r => r.plan_delivered!)) - mean(planH.map(r => r.plan_delivered!)) } : {}),
        run_id: own[0]!.run_id, heuristic_run_id: h[0]!.run_id,
      });
    }
    if (!pairs.length) {
      unpaired.push({ provider, model, runs: rs.length, reason: rs.every(r => r.seed == null) ? 'unseeded (app) runs' : 'no seed in common with the heuristic runs' });
      continue;
    }
    pairs.sort((a, b) => a.seed - b.seed);
    const ds = pairs.map(p => p.delta);
    const dp = pairs.filter(p => p.delta_plan_delivered !== undefined).map(p => p.delta_plan_delivered!);
    comparisons.push({
      provider, model, seeds: pairs.length,
      mean_delta_units: Math.round(mean(ds) * 100) / 100,
      min_delta: Math.min(...ds), max_delta: Math.max(...ds),
      better: ds.filter(d => d > 0).length, same: ds.filter(d => d === 0).length, worse: ds.filter(d => d < 0).length,
      mean_delta_plan_delivered: dp.length ? Math.round(mean(dp) * 100) / 100 : null,
      plan_pairs: dp.length,
      pairs,
      ...(pairs.length < MIN_PAIRED_SEEDS ? { note: `only ${pairs.length} paired seed${pairs.length === 1 ? '' : 's'}: too few to conclude` } : {}),
    });
  }
  comparisons.sort((a, b) => b.seeds - a.seeds || a.provider.localeCompare(b.provider));
  return { condition, heuristic_runs: heuristic.length, comparisons, unpaired };
}
