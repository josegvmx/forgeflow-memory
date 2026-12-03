import { describe, it, expect } from 'vitest';
import { pinsCondition, pairWithHeuristic, MIN_PAIRED_SEEDS } from '../src/audit/pairedRuns.js';
import { RunsQuerySchema, type RunsListRow } from '../src/audit/runsQuery.js';

// Seed-paired comparison with the heuristic (MCP query_runs and the /recommend agent): the Benchmark tab's rule.

const S = '6514fc6232151a5c';
const q = (o: Record<string, unknown> = {}) => RunsQuerySchema.parse({ scenario: S, breakdownRate: 0.03, flags: 'default', ...o });
let n = 0;
const run = (provider: string, model: string | null, seed: number | null, units: number, plan?: { delivered: number; byProduct: Record<string, number> }): RunsListRow => ({
  run_id: `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`, scenario_id: S, scenario_name: 'Apex', source: 'eval', provider, model, seed,
  breakdown_rate: 0.03, faults: [], flags: {}, units, plan_done_cycle: null,
  units_by_product: plan?.byProduct ?? {}, plan_units: plan ? 15 : null, plan_delivered: plan?.delivered ?? null,
  plan_beyond: plan ? units - plan.delivered : null, cost_usd: 0, llm_calls: 0, llm_decision_share: null,
  llm_priced_bid_share: null, fallbacks: 0, truncated: null, replay_url: null, created_at: '2026-12-03T00:00:00.000Z',
});
// The Dec 2 rerun on Apex, 3%, defaults: heuristic 14,12,11,14,10; Claude 16,13,13,15,11; Groq 15,13,13,15,11.
const heuristic = [14, 12, 11, 14, 10].map((u, i) => run('heuristic', null, i + 1, u));
const claude = [16, 13, 13, 15, 11].map((u, i) => run('claude', 'claude-haiku-5-5@effort-low', i + 1, u));
const groq = [15, 13, 13, 15, 11].map((u, i) => run('groq', 'openai/gpt-oss-120b', i + 1, u));

describe('pinsCondition', () => {
  it('needs scenario, breakdown rate and flag arm', () => {
    expect(pinsCondition(q())).toBe(true);
    expect(pinsCondition(q({ breakdownRate: 'none' }))).toBe(true);
    expect(pinsCondition(RunsQuerySchema.parse({ scenario: S, breakdownRate: 0.03 }))).toBe(false);
    expect(pinsCondition(RunsQuerySchema.parse({ scenario: S, flags: 'default' }))).toBe(false);
    expect(pinsCondition(RunsQuerySchema.parse({ breakdownRate: 0.03, flags: 'default' }))).toBe(false);
  });
});

describe('pairWithHeuristic', () => {
  it('reproduces the Benchmark tab on the Dec 2 rerun: Claude +1.4 and gpt-oss +1.2, better on all 5 seeds', () => {
    const r = pairWithHeuristic(q(), [...groq, ...heuristic, ...claude]);
    expect(r.condition).toEqual({ scenario: S, breakdownRate: 0.03, flags: 'default' });
    expect(r.heuristic_runs).toBe(5);
    const by = Object.fromEntries(r.comparisons.map(c => [c.provider, c]));
    expect(by.claude).toMatchObject({ model: 'claude-haiku-5-5@effort-low', seeds: 5, mean_delta_units: 1.4, min_delta: 1, max_delta: 2, better: 5, same: 0, worse: 0 });
    expect(by.groq).toMatchObject({ seeds: 5, mean_delta_units: 1.2, better: 5 });
    expect(by.claude!.pairs[0]).toEqual({ seed: 1, delta: 2, run_id: claude[0]!.run_id, heuristic_run_id: heuristic[0]!.run_id });
    expect(by.claude!.note).toBeUndefined();
    expect(r.unpaired).toEqual([]);
  });

  it(`notes fewer than ${MIN_PAIRED_SEEDS} seeds, averages repeated seeds, ignores seeds without a baseline`, () => {
    const r = pairWithHeuristic(q(), [...heuristic.slice(0, 2), run('claude', 'm', 1, 16), run('claude', 'm', 1, 14), run('claude', 'm', 9, 99)]);
    expect(r.comparisons[0]).toMatchObject({ seeds: 1, mean_delta_units: 1, note: 'only 1 paired seed: too few to conclude' });
  });

  it('pairs plan fulfilment too, when both runs recorded it: more units that miss the plan show as a gap', () => {
    // Seed 10 (Dec 2): heuristic 17 units with the plan met (15/15); an AI run with 19 units but rowers short.
    const h10 = run('heuristic', null, 10, 17, { delivered: 15, byProduct: { P_BIKE: 7, P_TREAD: 5, P_ROWER: 5 } });
    const a10 = run('groq', 'm', 10, 19, { delivered: 13, byProduct: { P_BIKE: 9, P_TREAD: 7, P_ROWER: 3 } });
    const c = pairWithHeuristic(q(), [h10, a10]).comparisons[0]!;
    expect(c).toMatchObject({ mean_delta_units: 2, mean_delta_plan_delivered: -2, plan_pairs: 1 });
    expect(c.pairs[0]).toMatchObject({ delta: 2, delta_plan_delivered: -2 });
  });

  it('rows from before plan fulfilment pair on units only (no plan difference)', () => {
    const c = pairWithHeuristic(q(), [...heuristic, ...claude]).comparisons[0]!;
    expect(c).toMatchObject({ mean_delta_plan_delivered: null, plan_pairs: 0 });
    expect(c.pairs[0]!.delta_plan_delivered).toBeUndefined();
  });

  it('lists what it could not pair: unseeded app runs, no common seed, no heuristic runs', () => {
    expect(pairWithHeuristic(q(), [...heuristic, run('claude', null, null, 55)]).unpaired)
      .toEqual([{ provider: 'claude', model: null, runs: 1, reason: 'unseeded (app) runs' }]);
    expect(pairWithHeuristic(q(), [...heuristic, run('groq', 'm', 42, 20)]).unpaired[0]!.reason).toBe('no seed in common with the heuristic runs');
    expect(pairWithHeuristic(q(), claude).unpaired[0]!.reason).toBe('no heuristic runs in this condition');
  });
});
