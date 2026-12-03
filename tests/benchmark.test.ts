import { describe, it, expect } from 'vitest';
import {
  pickCondition, pairBySeed, compareGroups, safeReplayUrl, flagsLabel, flagsParam, conditionLabel, conditionKey, mixLabel, fmt, MIN_SEEDS,
  type Condition, type RunLike, type GroupLike,
} from '../public/benchmark.js';

// The benchmark page's logic (public/benchmark.js, step 5): which condition opens, how runs pair
// by seed, when a delta is too thin to read, and which replay links are rendered.

const cond = (over: Partial<Condition>): Condition => ({ breakdown_rate: 0.03, flags: {}, n: 20, seeds: 20, providers: ['heuristic'], ...over });
const run = (provider: string, seed: number | null, units: number, model: string | null = null): RunLike => ({ provider, model, seed, units });
const group = (provider: string, seeds: number, model: string | null = null): GroupLike => ({ provider, model, seeds });

describe('conditions', () => {
  it('labels and keys a condition (rate, flag arm)', () => {
    expect(conditionLabel(cond({}))).toBe('breakdowns 3% · defaults');
    expect(conditionLabel(cond({ breakdown_rate: null, flags: { FORGEFLOW_RESCUE_STALLED: 'false' } })))
      .toBe('breakdown rate not recorded · RESCUE_STALLED=false');
    expect(conditionKey(cond({ flags: { FORGEFLOW_B: '1', FORGEFLOW_A: '2' } }))).toBe('0.03|FORGEFLOW_A=2,FORGEFLOW_B=1');
    expect(flagsLabel({})).toBe('defaults');
    expect(flagsParam({})).toBe('default');
  });

  it('opens on a condition where AI and heuristic both ran', () => {
    const list = [
      cond({ breakdown_rate: 0, n: 40 }),
      cond({ breakdown_rate: 0.1, flags: { FORGEFLOW_X: 'false' }, providers: ['claude', 'heuristic'], n: 25 }),
      cond({ breakdown_rate: 0.03, providers: ['claude', 'gemini', 'heuristic'], n: 30 }),
    ];
    expect(pickCondition(list)?.breakdown_rate).toBe(0.03);
  });

  it('otherwise opens on defaults with the most runs; null for none', () => {
    const list = [cond({ flags: { FORGEFLOW_X: 'false' }, n: 99 }), cond({ breakdown_rate: 0, n: 10 }), cond({ breakdown_rate: 0.1, n: 30 })];
    expect(pickCondition(list)?.breakdown_rate).toBe(0.1);
    expect(pickCondition([])).toBeNull();
  });
});

describe('pairBySeed', () => {
  it('pairs on common seeds only and summarises the deltas', () => {
    const ai = [run('claude', 1, 30), run('claude', 2, 20), run('claude', 3, 25), run('claude', 9, 99), run('claude', null, 50)];
    const h = [run('heuristic', 1, 25), run('heuristic', 2, 22), run('heuristic', 3, 25), run('heuristic', 4, 10)];
    const p = pairBySeed(ai, h)!;
    expect(p.seeds).toBe(3);
    expect(p.meanDelta).toBeCloseTo(1); // (+5 −2 +0) / 3
    expect([p.min, p.max, p.better, p.worse, p.same]).toEqual([-2, 5, 1, 1, 1]);
    expect(p.perSeed.map(d => d.seed)).toEqual([1, 2, 3]);
  });

  it('averages repeated runs on one seed; null when nothing pairs', () => {
    expect(pairBySeed([run('claude', 1, 30), run('claude', 1, 20)], [run('heuristic', 1, 20)])!.meanDelta).toBe(5);
    expect(pairBySeed([run('claude', null, 30)], [run('heuristic', 1, 20)])).toBeNull();
  });
});

describe('compareGroups', () => {
  const heuristicRuns = [1, 2, 3, 4, 5].map(s => run('heuristic', s, 20));

  it('puts the baseline first and pairs each provider/model separately', () => {
    const groups = [group('claude', 3, 'claude-haiku-5-5'), group('claude', 3, 'claude-sonnet-5-5'), group('heuristic', 5)];
    const runs = [
      ...heuristicRuns,
      ...[1, 2, 3].map(s => run('claude', s, 22, 'claude-haiku-5-5')),
      ...[1, 2, 3].map(s => run('claude', s, 17, 'claude-sonnet-5-5')),
    ];
    const { baseline, rows } = compareGroups(groups, runs);
    expect(baseline?.provider).toBe('heuristic');
    expect(rows.map(r => r.key)).toEqual(['heuristic|', 'claude|claude-haiku-5-5', 'claude|claude-sonnet-5-5']);
    expect(rows[1]!.paired!.meanDelta).toBe(2);
    expect(rows[2]!.paired!.meanDelta).toBe(-3);
    expect(rows.every(r => r.note === null)).toBe(true);
  });

  it('orders the baseline, then paired groups by seeds, then unseeded / unpaired ones', () => {
    const groups = [group('claude', 0), group('claude', 2, 'b'), group('claude', 3, 'a'), group('heuristic', 5)];
    const runs = [...heuristicRuns, run('claude', null, 30), run('claude', 1, 20, 'b'), run('claude', 2, 20, 'b'),
      ...[1, 2, 3].map(s => run('claude', s, 20, 'a'))];
    expect(compareGroups(groups, runs).rows.map(r => r.key)).toEqual(['heuristic|', 'claude|a', 'claude|b', 'claude|']);
  });

  it(`flags thin evidence: unseeded, no common seed, fewer than ${MIN_SEEDS} seeds, no baseline`, () => {
    const notes = (groups: GroupLike[], runs: RunLike[]) => compareGroups(groups, runs).rows.map(r => r.note);
    expect(notes([group('heuristic', 5), group('claude', 0)], [...heuristicRuns, run('claude', null, 55)])[1]).toMatch(/Unseeded/);
    expect(notes([group('heuristic', 5), group('claude', 1)], [...heuristicRuns, run('claude', 42, 25)])[1]).toMatch(/No seed in common/);
    expect(notes([group('heuristic', 5), group('claude', 2)], [...heuristicRuns, run('claude', 1, 25), run('claude', 2, 25)])[1]).toMatch(/Only 2 paired seeds/);
    expect(notes([group('claude', 3)], [run('claude', 1, 25)])[0]).toMatch(/No heuristic runs/);
  });
});

describe('safeReplayUrl', () => {
  it('links http(s) only', () => {
    expect(safeReplayUrl('https://forgeflow-sim.vercel.app/?replay=abc')).toBe('https://forgeflow-sim.vercel.app/?replay=abc');
    for (const u of ['javascript:alert(1)', 'data:text/html,x', 'not a url', null, 42]) expect(safeReplayUrl(u)).toBeNull();
  });
});

describe('mixLabel', () => {
  it('names products without the P_ prefix, sorted, means to 1 decimal', () => {
    expect(mixLabel({ P_TREAD: 5, P_BIKE: 6, P_ROWER: 3 })).toBe('BIKE 6 · ROWER 3 · TREAD 5');
    expect(mixLabel({ P_ROWER: 2.7, WIDGET: 1.25 })).toBe('ROWER 2.7 · WIDGET 1.3');
    expect(mixLabel({})).toBe('');
    expect(mixLabel(undefined as any)).toBe('');
  });
});

describe('fmt', () => {
  it('formats the table cells', () => {
    expect([fmt.num(23.2777), fmt.pct(0.311), fmt.usd(0.00243), fmt.usd(0), fmt.signed(1.5), fmt.signed(-2), fmt.num(null)])
      .toEqual(['23.3', '31%', '$0.0024', '$0', '+1.5', '-2.0', '—']);
  });
});
