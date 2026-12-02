import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import db from '../../src/store/client.js';
import { getFailureRecommendation } from '../../src/audit/recommend.js';
import { checkCitations, EvidenceSet } from '../../src/agent/citations.js';
import {
  citedEvidenceContext,
  summarizeRecommendEval,
  checkRecommendGates,
  type RecommendCaseResult,
  type RecommendGates,
  type RecommendSummary,
} from '../../src/eval/recommendEval.js';
import { judgeRelevance } from './judge.js';
import type { MachineFailureEvent } from '../../src/audit/events.js';

// ============================================================
// Citation eval — agentic /recommend (R14 phase 4, step 3) — npm run eval:recommend
//
// Against the store in DATABASE_URL (it must hold the sim export): for the 2 machines with the most
// breakdowns in each of up to 3 scenarios, ask for a recommendation (cache neither read nor written), then
//   - every citation must be an id a tool returned (the server enforces it; checked end to end),
//   - the judge scores each answer against the items it CITES only,
//   - a machine that isn't in the store must get an abstention.
// Gates: tests/evals/fixtures/recommend-gates.json. Needs an embedding key and ANTHROPIC_API_KEY;
// skips (reported, never passed) without them. RECOMMEND_EVAL_OUT=<file.json> writes the report;
// JUDGE_MODEL=<model> swaps the judge (default claude-sonnet-5-5 for this eval).
// ============================================================

const gatesFile: { gates: RecommendGates } = JSON.parse(readFileSync(new URL('./fixtures/recommend-gates.json', import.meta.url), 'utf8'));
const MAX_SCENARIOS = Number(process.env.RECOMMEND_EVAL_SCENARIOS ?? 3);
const UNKNOWN_MACHINE = 'M99_NOT_IN_STORE';
/** Judge for this eval: claude-sonnet-5-5 agreed with hand checks; claude-haiku-4-5 misread correct answers (docs/recommend-eval.md). */
const JUDGE = process.env.JUDGE_MODEL ?? 'claude-sonnet-5-5';

let results: RecommendCaseResult[] = [];
let summary: RecommendSummary | null = null;
let skip = '';

const failureFor = (scenarioId: string, machineId: string, cycle: number): MachineFailureEvent => ({
  scenarioId, nodeId: machineId, cycle, mode: 'heuristic', content: `${machineId} broke down.`,
  metadata: { machineId, failureType: 'breakdown', affectedCapacity: 100, affectedProducts: [] },
});

async function runCase(label: string, failure: MachineFailureEvent, expectAbstain: boolean): Promise<RecommendCaseResult> {
  const r = await getFailureRecommendation(failure, { scopeToScenario: true, noCache: true, debug: true });
  const evidenceMap = r.debug?.evidence ?? {};
  const evidence = new EvidenceSet();
  for (const k of Object.keys(evidenceMap)) {
    const [kind, id] = [k.slice(0, k.indexOf(':')), k.slice(k.indexOf(':') + 1)];
    evidence.add(kind as 'event' | 'run', id);
  }
  const citations = r.citations ?? [];
  const unknownCitations = r.abstained ? [] : checkCitations(r.recommendation, evidence).unknown;

  let faithfulness: number | null = null;
  let violations: string[] = [];
  let judgeContext: string | null = null;
  if (!r.abstained) {
    const m = failure.metadata;
    const asked = `${m.machineId} (${m.failureType}, ${m.affectedCapacity}% capacity lost) at cycle ${failure.cycle}, scenario ${failure.scenarioId}, mode ${failure.mode}`;
    judgeContext = citedEvidenceContext(citations, evidenceMap, asked);
    const judged = await judgeRelevance(judgeContext, r.recommendation, JUDGE);
    faithfulness = judged.score;
    violations = judged.violations;
  }
  const usage = r.debug?.usage ?? { input_tokens: 0, output_tokens: 0, calls: 0 };
  return {
    label, expectAbstain, abstained: r.abstained ?? false,
    ...(r.debug?.abstainReason ? { abstainReason: r.debug.abstainReason } : {}),
    answer: r.recommendation, citations, unknownCitations, faithfulness, violations, judgeContext,
    toolCalls: r.debug?.toolCalls.length ?? 0, llmCalls: usage.calls, stopReasons: r.debug?.stopReasons ?? [],
    tokens: { input: usage.input_tokens, output: usage.output_tokens },
  };
}

beforeAll(async () => {
  try { await db`SELECT 1`; } catch { skip = 'DATABASE_URL not reachable'; return; }
  if (!process.env.VOYAGE_API_KEY && !process.env.OPENAI_API_KEY) { skip = 'no embedding key'; return; }
  if (!process.env.ANTHROPIC_API_KEY) { skip = 'no ANTHROPIC_API_KEY'; return; }
  if ((process.env.SYNTHESIS_PROVIDER ?? 'anthropic') !== 'anthropic') { skip = 'SYNTHESIS_PROVIDER is not anthropic'; return; }

  const machines = await db<{ scenario_id: string; node_id: string; cycle: number; n: number }[]>`
    WITH f AS (
      SELECT scenario_id, node_id, count(*)::int AS n, min(cycle)::int AS cycle
      FROM reasoning_events
      WHERE event_type = 'machine_failure' AND run_id IS NOT NULL
      GROUP BY scenario_id, node_id
    ), ranked AS (
      SELECT *, row_number() OVER (PARTITION BY scenario_id ORDER BY n DESC, node_id) AS rk,
             dense_rank() OVER (ORDER BY scenario_id) AS sk
      FROM f
    )
    SELECT scenario_id, node_id, cycle, n FROM ranked
    WHERE rk <= 2 AND sk <= ${MAX_SCENARIOS}
    ORDER BY scenario_id, rk
  `;
  if (machines.length === 0) { skip = 'store has no sim machine failures (import the sim export first)'; return; }

  for (const m of machines) {
    const label = `${m.scenario_id} ${m.node_id} (${m.n} breakdowns)`;
    results.push(await runCase(label, failureFor(m.scenario_id, m.node_id, m.cycle), false));
    console.log(`[recommend] ${label}: ${results.at(-1)!.abstained ? `abstained (${results.at(-1)!.abstainReason})` : `faithfulness ${results.at(-1)!.faithfulness?.toFixed(2)}, ${results.at(-1)!.citations.length} citations`}`);
  }
  const unknown = `${machines[0]!.scenario_id} ${UNKNOWN_MACHINE}`;
  results.push(await runCase(unknown, failureFor(machines[0]!.scenario_id, UNKNOWN_MACHINE, 10), true));
  console.log(`[recommend] ${unknown}: ${results.at(-1)!.abstained ? 'abstained' : 'ANSWERED'}`);

  summary = summarizeRecommendEval(results);
  console.log('[recommend] summary', JSON.stringify(summary, null, 2));
  for (const r of results.filter(x => x.violations.length)) console.log(`[recommend] ${r.label} violations:\n  - ${r.violations.join('\n  - ')}`);
  if (process.env.RECOMMEND_EVAL_OUT) {
    writeFileSync(process.env.RECOMMEND_EVAL_OUT, JSON.stringify({ ranAt: new Date().toISOString(), model: process.env.RECOMMEND_MODEL ?? 'claude-haiku-5-5', judgeModel: JUDGE, summary, results }, null, 2));
  }
}, 900_000);

afterAll(async () => { await db.end(); });

describe('agentic /recommend citation eval', () => {
  it('every answer cites only ids its tools returned', (ctx) => {
    if (!summary) { console.warn(`[recommend] skipped: ${skip}`); ctx.skip(); return; }
    expect(results.filter(r => !r.abstained && (r.citations.length === 0 || r.unknownCitations.length > 0)).map(r => r.label)).toEqual([]);
  });

  it('meets the gates in recommend-gates.json', (ctx) => {
    if (!summary) { ctx.skip(); return; }
    expect(checkRecommendGates(summary, gatesFile.gates)).toEqual([]);
  });
});
