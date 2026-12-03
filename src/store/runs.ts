import db, { wrapDbError } from './client.js';
import type { RunRow } from '../audit/runRow.js';
import type { RunsQuery, RunsResult, RunsGroup, RunsListRow, RunsCondition } from '../audit/runsQuery.js';

/**
 * Insert or replace benchmark rows (one per run_id), in one transaction.
 * Eval run ids are deterministic, so re-exporting a run replaces its row (stored_at moves on).
 * JSONB columns go through db.json(): postgres.js serializes jsonb parameters with JSON.stringify
 * itself, so a pre-stringified value would be stored as a JSON string, not an object.
 */
export async function upsertRuns(rows: RunRow[]): Promise<{ inserted: number; updated: number }> {
  let inserted = 0;
  try {
    await db.begin(async (tx) => {
      for (const r of rows) {
        const [res] = await tx`
          INSERT INTO runs (
            run_id, scenario_id, scenario_name, source, provider, model, flags, seed, cycles,
            breakdown_rate, faults, units, plan_done_cycle, units_by_product, plan_units, plan_delivered,
            plan_beyond, avg_lead_time_s, cycles_to_recover_mean,
            rescues, double_awards, llm_calls, tokens_in, tokens_out, cost_usd, latency_p50_ms,
            latency_p95_ms, llm_decision_share, llm_priced_bid_share, fallbacks, truncated,
            rate_limited, empty_replies, timeouts, replay_url, created_at
          ) VALUES (
            ${r.run_id}, ${r.scenario_id}, ${r.scenario_name}, ${r.source}, ${r.provider}, ${r.model},
            ${db.json(r.flags)}, ${r.seed}, ${r.cycles}, ${r.breakdown_rate},
            ${db.json(r.faults)}, ${r.units}, ${r.plan_done_cycle}, ${db.json(r.units_by_product)},
            ${r.plan_units}, ${r.plan_delivered}, ${r.plan_beyond}, ${r.avg_lead_time_s},
            ${r.cycles_to_recover_mean}, ${r.rescues}, ${r.double_awards}, ${r.llm_calls}, ${r.tokens_in},
            ${r.tokens_out}, ${r.cost_usd}, ${r.latency_p50_ms}, ${r.latency_p95_ms},
            ${r.llm_decision_share}, ${r.llm_priced_bid_share}, ${r.fallbacks}, ${r.truncated},
            ${r.rate_limited}, ${r.empty_replies}, ${r.timeouts}, ${r.replay_url}, ${r.created_at}
          )
          ON CONFLICT (run_id) DO UPDATE SET
            scenario_id = EXCLUDED.scenario_id, scenario_name = EXCLUDED.scenario_name,
            source = EXCLUDED.source, provider = EXCLUDED.provider, model = EXCLUDED.model,
            flags = EXCLUDED.flags, seed = EXCLUDED.seed, cycles = EXCLUDED.cycles,
            breakdown_rate = EXCLUDED.breakdown_rate, faults = EXCLUDED.faults, units = EXCLUDED.units,
            plan_done_cycle = EXCLUDED.plan_done_cycle, units_by_product = EXCLUDED.units_by_product,
            plan_units = EXCLUDED.plan_units, plan_delivered = EXCLUDED.plan_delivered,
            plan_beyond = EXCLUDED.plan_beyond, avg_lead_time_s = EXCLUDED.avg_lead_time_s,
            cycles_to_recover_mean = EXCLUDED.cycles_to_recover_mean, rescues = EXCLUDED.rescues,
            double_awards = EXCLUDED.double_awards, llm_calls = EXCLUDED.llm_calls,
            tokens_in = EXCLUDED.tokens_in, tokens_out = EXCLUDED.tokens_out, cost_usd = EXCLUDED.cost_usd,
            latency_p50_ms = EXCLUDED.latency_p50_ms, latency_p95_ms = EXCLUDED.latency_p95_ms,
            llm_decision_share = EXCLUDED.llm_decision_share,
            llm_priced_bid_share = EXCLUDED.llm_priced_bid_share, fallbacks = EXCLUDED.fallbacks,
            truncated = EXCLUDED.truncated, rate_limited = EXCLUDED.rate_limited,
            empty_replies = EXCLUDED.empty_replies, timeouts = EXCLUDED.timeouts,
            replay_url = EXCLUDED.replay_url, created_at = EXCLUDED.created_at, stored_at = now()
          RETURNING (xmax = 0) AS inserted
        `;
        if (res?.inserted) inserted++;
      }
    });
  } catch (err) {
    wrapDbError(err);
  }
  return { inserted, updated: rows.length - inserted };
}

/** A run's flags with every value as text, so "false" and false are the same arm. */
const flagsText = () => db`(SELECT coalesce(jsonb_object_agg(key, value), '{}'::jsonb) FROM jsonb_each_text(flags))`;

/** The query's filters as one WHERE clause; every value is a bound parameter. */
function runsWhere(q: RunsQuery) {
  return db`
    WHERE true
      ${q.scenario !== undefined ? db`AND scenario_id = ${q.scenario}` : db``}
      ${q.provider !== undefined ? db`AND provider = ${q.provider}` : db``}
      ${q.model === 'none' ? db`AND model IS NULL` : q.model !== undefined ? db`AND model = ${q.model}` : db``}
      ${q.source !== undefined ? db`AND source = ${q.source}` : db``}
      ${q.seedMin !== undefined ? db`AND seed >= ${q.seedMin}` : db``}
      ${q.seedMax !== undefined ? db`AND seed <= ${q.seedMax}` : db``}
      ${q.breakdownRate === 'none' ? db`AND breakdown_rate IS NULL` : q.breakdownRate !== undefined ? db`AND breakdown_rate = ${q.breakdownRate}` : db``}
      ${q.flags !== undefined ? db`AND ${flagsText()} = ${db.json(q.flags)}` : db``}
      ${q.faults === 'none' ? db`AND faults = '[]'::jsonb` : q.faults === 'only' ? db`AND faults <> '[]'::jsonb` : db``}
  `;
}

/**
 * Read-only benchmark query (GET /runs, MCP query_runs): fixed aggregates per (scenario, provider,
 * model) plus the newest `limit` runs. Numbers are cast to float8 / int so postgres.js returns JS
 * numbers, not numeric / bigint strings.
 */
export async function queryRuns(q: RunsQuery): Promise<RunsResult> {
  try {
    const where = runsWhere(q);
    const [groups, conditions, runs, [count], productSums] = await Promise.all([
      db<RunsGroup[]>`
        SELECT
          scenario_id, max(scenario_name) AS scenario_name, provider, model,
          count(*)::int AS n,
          count(DISTINCT seed)::int AS seeds,
          avg(units)::float8 AS units_mean,
          avg(plan_done_cycle)::float8 AS plan_done_cycle_mean,
          (count(plan_done_cycle)::float8 / count(*)) AS plan_done_share,
          avg(plan_delivered)::float8 AS plan_delivered_mean,
          max(plan_units)::int AS plan_units,
          count(plan_delivered)::int AS plan_recorded,
          sum(cost_usd)::float8 AS cost_usd,
          (sum(cost_usd) / nullif(sum(units), 0))::float8 AS cost_per_unit,
          sum(llm_calls)::float8 AS llm_calls,
          avg(llm_decision_share)::float8 AS llm_decision_share_mean,
          avg(llm_priced_bid_share)::float8 AS llm_priced_bid_share_mean,
          (sum(fallbacks)::float8 / nullif(sum(llm_calls), 0)) AS fallback_rate,
          (sum(truncated)::float8 / nullif(sum(llm_calls) FILTER (WHERE truncated IS NOT NULL), 0)) AS truncated_rate,
          count(truncated)::int AS truncated_recorded,
          (array_agg(run_id::text ORDER BY created_at DESC, run_id))[1:20] AS sample_run_ids
        FROM runs ${where}
        GROUP BY scenario_id, provider, model
        ORDER BY scenario_id, (provider = 'heuristic') DESC, provider, model NULLS FIRST
      `,
      db<RunsCondition[]>`
        SELECT breakdown_rate, flags_text AS flags, count(*)::int AS n, count(DISTINCT seed)::int AS seeds,
               array_agg(DISTINCT provider ORDER BY provider) AS providers
        FROM (SELECT breakdown_rate, seed, provider, ${flagsText()} AS flags_text FROM runs ${where}) r
        GROUP BY breakdown_rate, flags_text
        ORDER BY count(*) DESC, breakdown_rate NULLS LAST, flags_text::text
        LIMIT 50
      `,
      q.limit > 0
        ? db<RunsListRow[]>`
            SELECT
              run_id::text AS run_id, scenario_id, scenario_name, source, provider, model,
              seed::float8 AS seed, breakdown_rate, faults, ${flagsText()} AS flags, units,
              units_by_product, plan_units, plan_delivered, plan_beyond, plan_done_cycle, cost_usd, llm_calls,
              llm_decision_share, llm_priced_bid_share, fallbacks, truncated, replay_url,
              to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at
            FROM runs ${where}
            ORDER BY created_at DESC, run_id
            LIMIT ${q.limit}
          `
        : Promise.resolve([] as RunsListRow[]),
      db<{ total: number }[]>`SELECT count(*)::int AS total FROM runs ${where}`,
      // Units by product, summed per group over the runs that recorded plan fulfilment.
      db<{ scenario_id: string; provider: string; model: string | null; product: string; units: number }[]>`
        SELECT scenario_id, provider, model, p.key AS product, sum(p.value::numeric)::float8 AS units
        FROM runs, jsonb_each_text(units_by_product) p
        ${where} AND plan_delivered IS NOT NULL
        GROUP BY scenario_id, provider, model, p.key
      `,
    ]);
    // Mean per run (a product a run didn't deliver counts as 0 for it), over the group's recorded runs.
    const gk = (r: { scenario_id: string; provider: string; model: string | null }) => `${r.scenario_id}|${r.provider}|${r.model ?? ''}`;
    const sums = new Map<string, Record<string, number>>();
    for (const p of productSums) (sums.get(gk(p)) ?? sums.set(gk(p), {}).get(gk(p))!)[p.product] = p.units;
    for (const g of groups as RunsGroup[]) {
      const s = sums.get(gk(g)) ?? {};
      g.units_by_product_mean = g.plan_recorded > 0
        ? Object.fromEntries(Object.keys(s).sort().map(k => [k, Math.round((s[k]! / g.plan_recorded) * 100) / 100]))
        : {};
    }
    return { filters: q, total: count?.total ?? 0, groups: [...groups], conditions: [...conditions], runs: [...runs] };
  } catch (err) {
    wrapDbError(err);
  }
}
