// ============================================================
// Benchmark page logic (R14 phase 4, step 5) — pure functions, no DOM.
// Loaded by index.html as a module (window.Benchmark) and unit-tested (tests/benchmark.test.ts).
//
// A fair provider-vs-heuristic comparison stays inside one condition (breakdown rate + flag arm,
// from GET /runs `conditions`) and pairs runs by seed: same scenario, same seed, same condition,
// only the decision maker differs. Group means are shown too, but the delta is the paired one.
// ============================================================

/** Seeds needed before a paired delta is shown as a result rather than a hint. */
export const MIN_SEEDS = 3;

export const groupKey = (provider, model) => `${provider}|${model ?? ''}`;

export const isHeuristic = (provider) => provider === 'heuristic';

/** "FORGEFLOW_RESCUE_STALLED=false" → "RESCUE_STALLED=false"; {} → "defaults". */
export function flagsLabel(flags) {
  const keys = Object.keys(flags ?? {}).sort();
  if (!keys.length) return 'defaults';
  return keys.map(k => `${k.replace(/^FORGEFLOW_/, '')}=${flags[k]}`).join(', ');
}

/** What GET /runs takes as `flags` for a condition (the server's flagsParam). */
export function flagsParam(flags) {
  const keys = Object.keys(flags ?? {}).sort();
  return keys.length ? keys.map(k => `${k}=${flags[k]}`).join(',') : 'default';
}

export function conditionLabel(c) {
  const rate = c.breakdown_rate == null ? 'breakdown rate not recorded' : `breakdowns ${+(c.breakdown_rate * 100).toFixed(2)}%`;
  return `${rate} · ${flagsLabel(c.flags)}`;
}

export const conditionKey = (c) => `${c.breakdown_rate ?? 'null'}|${flagsParam(c.flags)}`;

/**
 * The condition to open with: one where AI and heuristic both ran (most AI providers, then most
 * runs), else defaults with the most runs, else the first.
 */
export function pickCondition(conditions) {
  if (!conditions?.length) return null;
  const ai = (c) => c.providers.filter(p => !isHeuristic(p)).length;
  const both = conditions.filter(c => ai(c) > 0 && c.providers.some(isHeuristic));
  if (both.length) return [...both].sort((a, b) => ai(b) - ai(a) || b.n - a.n)[0];
  const defaults = conditions.filter(c => Object.keys(c.flags ?? {}).length === 0);
  if (defaults.length) return [...defaults].sort((a, b) => b.n - a.n)[0];
  return conditions[0];
}

const mean = (xs) => xs.reduce((s, x) => s + x, 0) / xs.length;

/**
 * Pair a group's runs with the heuristic's by seed (unseeded runs can't be paired). Several runs on
 * one seed are averaged. Returns null when nothing pairs.
 */
export function pairBySeed(groupRuns, heuristicRuns) {
  const bySeed = (runs) => {
    const m = new Map();
    for (const r of runs) {
      if (r.seed == null) continue;
      if (!m.has(r.seed)) m.set(r.seed, []);
      m.get(r.seed).push(r.units);
    }
    return m;
  };
  const g = bySeed(groupRuns);
  const h = bySeed(heuristicRuns);
  const deltas = [];
  for (const [seed, units] of g) if (h.has(seed)) deltas.push({ seed, delta: mean(units) - mean(h.get(seed)) });
  if (!deltas.length) return null;
  deltas.sort((a, b) => a.seed - b.seed);
  const ds = deltas.map(d => d.delta);
  return {
    seeds: deltas.length,
    meanDelta: mean(ds),
    min: Math.min(...ds),
    max: Math.max(...ds),
    better: ds.filter(d => d > 0).length,
    worse: ds.filter(d => d < 0).length,
    same: ds.filter(d => d === 0).length,
    perSeed: deltas,
  };
}

/**
 * The comparison table for one condition: the heuristic baseline first, then each provider/model
 * with its paired delta and a note when the evidence is thin.
 */
export function compareGroups(groups, runs) {
  const base = groups.find(g => isHeuristic(g.provider)) ?? null;
  const baseRuns = runs.filter(r => isHeuristic(r.provider));
  const rows = groups.map(g => {
    const own = runs.filter(r => r.provider === g.provider && (r.model ?? null) === (g.model ?? null));
    const paired = !isHeuristic(g.provider) && base ? pairBySeed(own, baseRuns) : null;
    let note = null;
    if (!isHeuristic(g.provider)) {
      if (!base) note = 'No heuristic runs in this condition to compare with.';
      else if (g.seeds === 0) note = 'Unseeded (app) runs: shown, not paired with the baseline.';
      else if (!paired) note = 'No seed in common with the heuristic runs.';
      else if (paired.seeds < MIN_SEEDS) note = `Only ${paired.seeds} paired seed${paired.seeds === 1 ? '' : 's'}: too few to conclude.`;
    }
    return { key: groupKey(g.provider, g.model), group: g, paired, note };
  });
  // Baseline first, then groups with paired seeds (most first), then the rest (unseeded, unpaired).
  const rank = (r) => (isHeuristic(r.group.provider) ? 0 : r.paired ? 1 : 2);
  rows.sort((a, b) => rank(a) - rank(b) || (b.paired?.seeds ?? 0) - (a.paired?.seeds ?? 0) || b.group.seeds - a.group.seeds);
  return { baseline: base, rows };
}

/** A replay link only for http(s) URLs (ingest checks this too; the page doesn't rely on it). */
export function safeReplayUrl(u) {
  if (typeof u !== 'string') return null;
  try {
    const url = new URL(u);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
  } catch {
    return null;
  }
}

/** {P_BIKE: 6, P_ROWER: 3, P_TREAD: 5} → "BIKE 6 · ROWER 3 · TREAD 5" (product ids without the P_ prefix). */
export function mixLabel(byProduct) {
  const keys = Object.keys(byProduct ?? {}).sort();
  return keys.map(k => `${k.replace(/^P_/, '')} ${+Number(byProduct[k]).toFixed(1)}`).join(' · ');
}

export const fmt = {
  num: (x, d = 1) => (x == null || Number.isNaN(x) ? '—' : Number(x).toFixed(d)),
  pct: (x, d = 0) => (x == null ? '—' : `${(x * 100).toFixed(d)}%`),
  usd: (x) => (x == null ? '—' : x === 0 ? '$0' : x < 0.01 ? `$${x.toFixed(4)}` : `$${x.toFixed(2)}`),
  signed: (x, d = 1) => (x == null ? '—' : `${x > 0 ? '+' : ''}${x.toFixed(d)}`),
};

if (typeof window !== 'undefined') {
  window.Benchmark = { MIN_SEEDS, groupKey, isHeuristic, flagsLabel, flagsParam, conditionLabel, conditionKey, pickCondition, pairBySeed, compareGroups, safeReplayUrl, mixLabel, fmt };
}
