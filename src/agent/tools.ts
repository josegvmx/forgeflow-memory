import { z } from 'zod';
import type { Tool, ToolResultBlockParam } from '@anthropic-ai/sdk/resources/messages';
import { searchEvents } from '../retrieval/query.js';
import { queryRuns } from '../store/runs.js';
import { RunsQuerySchema, flagsParam } from '../audit/runsQuery.js';
import { pinsCondition, pairWithHeuristic, PAIRING_HINT } from '../audit/pairedRuns.js';
import { ScenarioIdSchema } from '../audit/scenarioId.js';
import { Token } from '../audit/simEpisode.js';
import { EVENT_TYPES } from '../types.js';
import { sanitizeUntrusted } from '../prompts/synthesize.js';
import type { EvidenceSet } from './citations.js';

// ============================================================
// Tools for the agentic /recommend (R14 phase 4, step 3)
//
// The model's tool inputs are untrusted: each is validated (zod, strict) before it reaches the
// store, the scenario is pinned when the request asks for it, and result sizes are capped. Every id
// a tool returns goes into the request's EvidenceSet — the only ids an answer may cite.
// ============================================================

export interface ToolContext {
  /** The failure's scenario: the default for both tools. */
  scenarioId: string;
  /** When true, a tool call naming another scenario is refused. */
  scopeToScenario: boolean;
  evidence: EvidenceSet;
  /** The failed machine's ids (node and machine id). */
  machineIds: ReadonlySet<string>;
  /** Events returned so far that are about the failed machine (isAboutMachine; the server abstains at 0). */
  machineEvents: number;
}

export const MAX_EVENTS = 10;
export const MAX_RUNS = 10;
const MAX_SAMPLE_RUN_IDS = 10;
const MAX_CONTENT_CHARS = 400;

export const TOOLS: Tool[] = [
  {
    name: 'search_events',
    description: 'Search past simulation events (machine failures, routing adjustments, recoveries, disruptions, decisions). ' +
      'Defaults to the failure\'s scenario. Name machine ids, operations and cycles in the question: they narrow the search. ' +
      'Returns events with ids to cite as [event:<id>]. recordedAtCycle is when an event was recorded: a recovery or a reroute ' +
      'is recorded when work moved again, and its content names the breakdown cycle (use the content for cycle numbers). ' +
      'metadata holds fields stored with the event; bottleneckMachineId names the machine that was the bottleneck, so a ' +
      'reroute with bottleneckMachineId M1 moved work away from M1.',
    input_schema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'What to look for, in words (max 300 characters). Example: "past breakdowns of M2_WELD and where its work was rerouted".' },
        nodeId: { type: 'string', description: 'Only events of this node (a machine id such as M2_WELD).' },
        eventTypes: { type: 'array', items: { type: 'string', enum: [...EVENT_TYPES] }, description: 'Only these kinds of event.' },
        scenarioId: { type: 'string', description: 'Another scenario to search (16 hex characters). Omit for the failure\'s scenario.' },
        topK: { type: 'integer', minimum: 1, maximum: MAX_EVENTS, description: `How many events (default 5, max ${MAX_EVENTS}).` },
      },
      required: ['question'],
    },
  },
  {
    name: 'query_runs',
    description: 'Benchmark results per provider and model against the heuristic baseline, for the failure\'s scenario unless another is named. ' +
      'Returns groups (n, seeds, mean units, plan-done cycle and share, cost per unit, LLM decision share, fallback and truncation rates, sample_run_ids), ' +
      'recent runs and the conditions (breakdown rate + flag arm) among them. Groups mix conditions: to compare AI with the heuristic, pass breakdownRate ' +
      'and flags of one condition — the result then has paired (each AI run against the heuristic run of the same seed). ' +
      'Cite runs as [run:<id>]; cite a group by its sample_run_ids, a paired comparison by its pairs\' run ids.',
    input_schema: {
      type: 'object',
      properties: {
        provider: { type: 'string', description: 'Only this provider ("heuristic" for AI-off runs).' },
        model: { type: 'string', description: 'Only this model ("none" for runs without one).' },
        source: { type: 'string', enum: ['eval', 'app'] },
        seedMin: { type: 'integer', minimum: 0 },
        seedMax: { type: 'integer', minimum: 0 },
        breakdownRate: { type: ['number', 'string'], description: 'A rate from 0 to 1, or "none" for runs without one. Part of a condition.' },
        flags: { type: 'string', description: 'Flag arm: "default", or exactly "KEY=value,KEY=value" (a condition\'s flags_param). Part of a condition.' },
        faults: { type: 'string', enum: ['none', 'only', 'any'], description: 'Fault-injected runs: left out by default.' },
        scenario: { type: 'string', description: 'Another scenario (16 hex characters). Omit for the failure\'s scenario.' },
        limit: { type: 'integer', minimum: 0, maximum: MAX_RUNS, description: `Recent runs to list (default ${MAX_RUNS}).` },
      },
    },
  },
];

const SearchInput = z.object({
  question: z.string().trim().min(1).max(300),
  nodeId: Token.optional(),
  eventTypes: z.array(z.enum(EVENT_TYPES)).min(1).max(EVENT_TYPES.length).optional(),
  scenarioId: ScenarioIdSchema.optional(),
  topK: z.number().int().min(1).max(MAX_EVENTS).default(5),
}).strict();

const oneLine = (s: string, max: number) => sanitizeUntrusted(s.replace(/\s+/g, ' '), max);

/** Metadata keys never shown to the model: fault.* are the eval's ground-truth labels; the rest is noise. */
const HIDDEN_METADATA = (k: string) => k.startsWith('fault.') || k === 'taskIds' || k === 'source';

/**
 * An event's stored metadata as the model sees it: flat scalars and short scalar lists, strings
 * sanitized and capped, hidden keys dropped. Demo events say which machine was the bottleneck only
 * here (bottleneckMachineId), so without it a reroute away from M1 reads as an event about M2.
 */
export function visibleMetadata(meta: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!meta) return undefined;
  const out: Record<string, unknown> = {};
  const clean = (v: unknown): unknown =>
    typeof v === 'string' ? oneLine(v, 100)
      : typeof v === 'number' || typeof v === 'boolean' ? v
        : undefined;
  for (const [k, v] of Object.entries(meta)) {
    if (HIDDEN_METADATA(k) || !/^[A-Za-z0-9_.:-]{1,64}$/.test(k)) continue;
    if (Array.isArray(v)) {
      const items = v.slice(0, 10).map(clean).filter(x => x !== undefined);
      if (items.length) out[k] = items;
    } else {
      const c = clean(v);
      if (c !== undefined) out[k] = c;
    }
    if (Object.keys(out).length >= 15) break;
  }
  return Object.keys(out).length ? out : undefined;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Whether an event is about one of the failed machine's ids. Sim events (R14) are stored under the
 * machine (node id); the older demo archives store agent roles as nodes ("transportation") and name
 * machines in metadata (machineId, bottleneckMachineId) or in the text ("Routed P_ALPHA to M6").
 * Text matches whole tokens only: "M6" is not "M6_SURF".
 */
export function isAboutMachine(
  e: { nodeId: string; content: string; metadata?: Record<string, unknown> },
  machineIds: ReadonlySet<string>,
): boolean {
  if (machineIds.has(e.nodeId)) return true;
  const m = e.metadata ?? {};
  for (const k of ['machineId', 'bottleneckMachineId']) {
    if (typeof m[k] === 'string' && machineIds.has(m[k] as string)) return true;
  }
  return [...machineIds].some(id => new RegExp(`(?<![A-Za-z0-9_])${escapeRe(id)}(?![A-Za-z0-9_])`).test(e.content));
}

/** A tool's answer to the model. Errors are short and carry no internals. */
const result = (toolUseId: string, payload: unknown, isError = false): ToolResultBlockParam => ({
  type: 'tool_result',
  tool_use_id: toolUseId,
  content: typeof payload === 'string' ? payload : JSON.stringify(payload),
  ...(isError ? { is_error: true } : {}),
});

const issuesText = (e: z.ZodError) =>
  `Invalid input: ${e.issues.slice(0, 5).map(i => `${i.path.join('.') || '(input)'}: ${i.message}`).join('; ')}`;

function pinScenario(asked: string | undefined, ctx: ToolContext): string | { error: string } {
  if (asked === undefined || asked === ctx.scenarioId) return ctx.scenarioId;
  if (ctx.scopeToScenario) return { error: `This request is limited to scenario ${ctx.scenarioId}.` };
  return asked;
}

async function runSearchEvents(id: string, raw: unknown, ctx: ToolContext): Promise<ToolResultBlockParam> {
  const parsed = SearchInput.safeParse(raw);
  if (!parsed.success) return result(id, issuesText(parsed.error), true);
  const q = parsed.data;
  const scenarioId = pinScenario(q.scenarioId, ctx);
  if (typeof scenarioId !== 'string') return result(id, scenarioId.error, true);

  const search = (filter: { nodeId: string } | { aboutMachine: string } | {}) => searchEvents({
    context: q.question,
    topK: q.topK,
    scenarioId,
    ...filter,
    ...(q.eventTypes ? { eventTypeFilter: q.eventTypes } : {}),
  });
  let { events, strategy } = await search(q.nodeId ? { nodeId: q.nodeId } : {});
  // Older archives (the demo) store agent roles as nodes and name machines in metadata or text: a node
  // filter finds nothing there, so search again for events that name the machine.
  let note: string | undefined;
  if (q.nodeId && events.length === 0) {
    ({ events, strategy } = await search({ aboutMachine: q.nodeId }));
    note = `No events are stored under node ${q.nodeId}; these are events that name ${q.nodeId} in their metadata or text.`;
  }
  const items = events.filter(e => e.id).map(e => {
    if (isAboutMachine(e, ctx.machineIds)) ctx.machineEvents++;
    const content = oneLine(e.content, MAX_CONTENT_CHARS);
    const metadata = visibleMetadata(e.metadata);
    ctx.evidence.add('event', e.id!, `node=${e.nodeId} recorded_at_cycle=${e.cycle} type=${e.eventType} mode=${e.mode}: ${content}` +
      (metadata ? ' | metadata ' + JSON.stringify(metadata) : ''));
    return { id: e.id, node: e.nodeId, recordedAtCycle: e.cycle, type: e.eventType, mode: e.mode, ...(e.runId ? { runId: e.runId } : {}), content, ...(metadata ? { metadata } : {}) };
  });
  return result(id, { scenarioId, strategy, count: items.length, ...(note ? { note } : {}), events: items });
}

async function runQueryRuns(id: string, raw: unknown, ctx: ToolContext): Promise<ToolResultBlockParam> {
  const input = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const scenario = pinScenario(typeof input.scenario === 'string' ? input.scenario : undefined, ctx);
  if (typeof scenario !== 'string') return result(id, scenario.error, true);
  const parsed = RunsQuerySchema.safeParse({ limit: MAX_RUNS, ...input, scenario });
  if (!parsed.success) return result(id, issuesText(parsed.error), true);
  const q = { ...parsed.data, limit: Math.min(parsed.data.limit, MAX_RUNS) };

  // One condition named: its runs (up to 200) are paired by seed; only the newest q.limit are listed.
  const pinned = pinsCondition(q);
  const r = await queryRuns(pinned ? { ...q, limit: 200 } : q);
  const paired = pinned ? pairWithHeuristic(q, r.runs) : null;
  if (paired) {
    // Every run a pair names is evidence the answer may cite.
    for (const c of paired.comparisons) {
      for (const p of c.pairs) {
        ctx.evidence.add('run', p.run_id, `paired run ${c.provider}/${c.model ?? 'none'} seed ${p.seed}: ${p.delta >= 0 ? '+' : ''}${p.delta} units vs heuristic [run:${p.heuristic_run_id}]`);
        ctx.evidence.add('run', p.heuristic_run_id, `heuristic run seed ${p.seed} (paired with ${c.provider}/${c.model ?? 'none'} [run:${p.run_id}])`);
      }
    }
  }
  const runs = r.runs.slice(0, q.limit).map(run => {
    const row = {
      id: run.run_id, provider: run.provider, model: run.model, source: run.source, seed: run.seed,
      breakdown_rate: run.breakdown_rate, units: run.units, plan_done_cycle: run.plan_done_cycle,
      cost_usd: run.cost_usd, llm_calls: run.llm_calls, llm_decision_share: run.llm_decision_share,
      fallbacks: run.fallbacks, truncated: run.truncated,
    };
    ctx.evidence.add('run', run.run_id, 'run ' + JSON.stringify(row));
    return row;
  });
  const groups = r.groups.map(g => {
    const { sample_run_ids, scenario_name, ...stats } = g;
    const sample = sample_run_ids.slice(0, MAX_SAMPLE_RUN_IDS);
    const summary = 'group ' + JSON.stringify({ ...stats, scenario_name: oneLine(scenario_name, 200) });
    for (const runId of sample) ctx.evidence.add('run', runId, summary);
    return { ...stats, scenario_name: oneLine(scenario_name, 200), sample_run_ids: sample };
  });
  return result(id, {
    filters: q, total: r.total,
    conditions: (r.conditions ?? []).map(c => ({ ...c, flags_param: flagsParam(c.flags) })),
    ...(paired ? { paired } : { pairing: PAIRING_HINT }),
    groups, runs,
  });
}

/** Run one tool call. Store failures become a short tool error (logged here, not shown). */
export async function runTool(name: string, toolUseId: string, input: unknown, ctx: ToolContext): Promise<ToolResultBlockParam> {
  try {
    switch (name) {
      case 'search_events': return await runSearchEvents(toolUseId, input, ctx);
      case 'query_runs': return await runQueryRuns(toolUseId, input, ctx);
      default: return result(toolUseId, `Unknown tool: ${oneLine(name, 40)}`, true);
    }
  } catch (err) {
    console.error(`[recommend] tool ${name} failed:`, err);
    return result(toolUseId, 'The tool failed. Try again with other input, or answer from what you have.', true);
  }
}
