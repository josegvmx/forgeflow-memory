import { z } from 'zod';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { searchEvents, QUERY_STRATEGIES } from '../retrieval/query.js';
import { getFailureRecommendation, compareModesForScenario, recommendationFormat } from '../audit/recommend.js';
import { getScenarioSummary } from '../audit/summary.js';
import { queryRuns } from '../store/runs.js';
import { listScenarioMachines } from '../store/machines.js';
import { hasCachedRecommendation } from '../store/recommendationCache.js';
import { RunsQuerySchema, flagsParam } from '../audit/runsQuery.js';
import { pinsCondition, pairWithHeuristic, PAIRING_HINT } from '../audit/pairedRuns.js';
import { ScenarioIdSchema } from '../audit/scenarioId.js';
import { Token } from '../audit/simEpisode.js';
import { EVENT_TYPES, type ReasoningEvent } from '../types.js';
import { sanitizeUntrusted } from '../prompts/synthesize.js';
import { visibleMetadata } from '../agent/tools.js';
import { ValidationError, UpstreamError } from '../api/errors.js';
import type { MachineFailureEvent } from '../audit/events.js';
import type { Budget } from '../api/rateLimit.js';

// ============================================================
// MCP tools (R14 phase 4, step 4) — read-only views over the memory service for an MCP client
// (Claude Desktop). Every tool needs MCP_TOKEN (server.ts); the ones that call the LLM
// (recommend on a cache miss, compare_modes, scenario_summary) also spend from a daily budget.
//
// Stored event text is untrusted: it is sanitized and capped before it reaches the client, and
// fault.* labels (the eval's ground truth) are never shown. Ids come back so the client can cite
// [event:<id>] and [run:<id>]; recommend returns citations the server already checked.
// ============================================================

export interface McpDeps {
  /** LLM calls made on behalf of MCP clients (one unit per tool call that reaches the LLM). */
  llmBudget: Budget;
}

export const MAX_MCP_EVENTS = 20;
export const MAX_MCP_RUNS = 50;
/** Runs fetched to pair one condition (GET /runs' own cap). */
const PAIRING_RUNS = 200;
const MAX_CONTENT_CHARS = 500;
const SUMMARY_EVENTS_PER_KIND = 20;

const Strategy = z.enum(QUERY_STRATEGIES).optional()
  .describe('Retrieval strategy. Default: structured when a scenario is given (better recall), vector otherwise.');
const Scenario = ScenarioIdSchema.describe('A scenario id: 16 hex characters (query_runs lists scenarios with their names).');

// ── Input shapes (zod raw shapes: the SDK validates and publishes them as JSON Schema) ─────────

export const searchEventsInput = {
  question: z.string().trim().min(1).max(300)
    .describe('What to look for, in words. Machine ids, operations and cycles in the text narrow the search.'),
  scenarioId: Scenario.optional(),
  nodeId: Token.optional().describe('Only events of this node (a machine id such as M2_WELD).'),
  eventTypes: z.array(z.enum(EVENT_TYPES)).min(1).max(EVENT_TYPES.length).optional().describe('Only these kinds of event.'),
  topK: z.number().int().min(1).max(MAX_MCP_EVENTS).default(5).describe(`How many events (default 5, max ${MAX_MCP_EVENTS}).`),
  strategy: Strategy,
};

export const recommendInput = {
  scenarioId: Scenario,
  machineId: Token.describe('The failed machine (e.g. M4_COAT). scenario_summary and search_events show machine ids.'),
  failureType: z.enum(['breakdown', 'maintenance', 'capacity_reduction']).default('breakdown'),
  mode: z.enum(['heuristic', 'ai']).default('ai').describe('The run mode the failure happened in.'),
  affectedCapacity: z.number().min(0).max(100).default(60).describe('Capacity lost, in percent (default 60, as in the demo).'),
  affectedProducts: z.array(Token).max(20).default([]),
  scopeToScenario: z.boolean().default(false).describe('Only use evidence from this scenario.'),
  skipCache: z.boolean().default(false).describe('Ask for a fresh answer instead of a cached one (spends LLM budget).'),
};

export const compareModesInput = { scenarioId: Scenario, strategy: Strategy };
export const scenarioSummaryInput = { scenarioId: Scenario, strategy: Strategy };

export const queryRunsInput = {
  scenario: Scenario.optional().describe('Only this scenario. Omit to see every scenario with runs.'),
  provider: Token.optional().describe('Only this provider ("heuristic" for AI-off runs).'),
  model: z.string().max(100).optional().describe('Only this model ("none" for runs without one).'),
  source: z.enum(['eval', 'app']).optional(),
  seedMin: z.number().int().min(0).optional(),
  seedMax: z.number().int().min(0).optional(),
  breakdownRate: z.union([z.number().min(0).max(1), z.literal('none')]).optional()
    .describe('Only runs at this breakdown rate ("none": runs that recorded none). Part of a condition.'),
  flags: z.string().max(1000).optional()
    .describe('Only runs of this flag arm: "default" (no FORGEFLOW_* flag set) or exactly "KEY=value,KEY=value" — use a condition\'s flags_param. Part of a condition.'),
  faults: z.enum(['none', 'only', 'any']).default('none').describe('Fault-injected runs: left out by default.'),
  limit: z.number().int().min(0).max(MAX_MCP_RUNS).default(10).describe(`Recent runs to list beside the aggregates (default 10, max ${MAX_MCP_RUNS}).`),
};

type Args<S extends z.ZodRawShape> = z.infer<z.ZodObject<S>>;

// ── Results ────────────────────────────────────────────────────

const ok = (payload: unknown): CallToolResult => ({ content: [{ type: 'text', text: JSON.stringify(payload, null, 1) }] });
export const toolError = (message: string): CallToolResult => ({ content: [{ type: 'text', text: message }], isError: true });

const oneLine = (s: string, max: number) => sanitizeUntrusted(s.replace(/\s+/g, ' '), max);

/** An event as the client sees it: sanitized, capped, fault labels hidden. */
export function eventView(e: ReasoningEvent) {
  const metadata = visibleMetadata(e.metadata);
  return {
    id: e.id,
    scenarioId: e.scenarioId,
    node: e.nodeId,
    recordedAtCycle: e.cycle,
    type: e.eventType,
    mode: e.mode,
    ...(e.runId ? { runId: e.runId } : {}),
    content: oneLine(e.content, MAX_CONTENT_CHARS),
    ...(metadata ? { metadata } : {}),
  };
}

function budgetSpent(deps: McpDeps): CallToolResult | null {
  if (deps.llmBudget.take()) return null;
  return toolError(`The MCP server's daily LLM budget is used up; it resets at ${new Date(deps.llmBudget.resetsAt()).toISOString()}. ` +
    'search_events and query_runs still work.');
}

// ── Handlers ───────────────────────────────────────────────────

export async function searchEventsTool(a: Args<typeof searchEventsInput>): Promise<CallToolResult> {
  const { events, strategy } = await searchEvents({
    context: a.question,
    topK: a.topK,
    ...(a.scenarioId ? { scenarioId: a.scenarioId } : {}),
    ...(a.nodeId ? { nodeId: a.nodeId } : {}),
    ...(a.eventTypes ? { eventTypeFilter: a.eventTypes } : {}),
    ...(a.strategy ? { strategy: a.strategy } : {}),
  });
  const items = events.filter(e => e.id).map(eventView);
  return ok({ strategy, count: items.length, cite: 'Cite events as [event:<id>].', events: items });
}

export async function recommendTool(a: Args<typeof recommendInput>, deps: McpDeps): Promise<CallToolResult> {
  // Same shape as the demo's Recommend tab, so the two share cached answers.
  const failure: MachineFailureEvent = {
    scenarioId: a.scenarioId,
    nodeId: a.machineId,
    cycle: 50,
    mode: a.mode,
    content: `${a.machineId} experienced a ${a.failureType} failure.`,
    metadata: {
      machineId: a.machineId,
      failureType: a.failureType,
      affectedCapacity: a.affectedCapacity,
      affectedProducts: a.affectedProducts,
    },
  };
  const cached = !a.skipCache && await hasCachedRecommendation({
    scenarioId: a.scenarioId, machineId: a.machineId, failureType: a.failureType, mode: a.mode, format: recommendationFormat(),
  }).catch(() => false);
  if (!cached) {
    const spent = budgetSpent(deps);
    if (spent) return spent;
  }
  const r = await getFailureRecommendation(failure, { scopeToScenario: a.scopeToScenario, skipCache: a.skipCache });
  return ok({
    recommendation: r.recommendation,
    fromCache: r.fromCache,
    ...(r.abstained !== undefined ? { abstained: r.abstained } : {}),
    ...(r.citations ? { citations: r.citations.map(c => `[${c.kind}:${c.id}]`) } : {}),
    note: 'Citations were checked by the server against what its tools returned. search_events shows an event; query_runs a run.',
  });
}

export async function compareModesTool(a: Args<typeof compareModesInput>, deps: McpDeps): Promise<CallToolResult> {
  const spent = budgetSpent(deps);
  if (spent) return spent;
  return ok({ scenarioId: a.scenarioId, comparison: await compareModesForScenario(a.scenarioId, a.strategy) });
}

export async function scenarioSummaryTool(a: Args<typeof scenarioSummaryInput>, deps: McpDeps): Promise<CallToolResult> {
  const spent = budgetSpent(deps);
  if (spent) return spent;
  const [s, machines] = await Promise.all([
    getScenarioSummary(a.scenarioId, a.strategy, SUMMARY_EVENTS_PER_KIND),
    listScenarioMachines(a.scenarioId),
  ]);
  return ok({
    scenarioId: s.scenarioId,
    strategy: s.strategy,
    machines,
    modeComparison: s.modeComparison,
    failures: s.failures.filter(e => e.id).map(eventView),
    adjustments: s.adjustments.filter(e => e.id).map(eventView),
    recoveries: s.recoveries.filter(e => e.id).map(eventView),
    cite: 'Cite events as [event:<id>].',
  });
}

export async function queryRunsTool(a: Args<typeof queryRunsInput>): Promise<CallToolResult> {
  // RunsQuerySchema holds the rules GET /runs applies (model name format, seedMin <= seedMax).
  const parsed = RunsQuerySchema.safeParse(Object.fromEntries(Object.entries(a).filter(([, v]) => v !== undefined)));
  if (!parsed.success) {
    return toolError(`Invalid filters: ${parsed.error.issues.slice(0, 5).map(i => `${i.path.join('.') || '(input)'}: ${i.message}`).join('; ')}`);
  }
  const q = parsed.data;
  const shown = Math.min(q.limit, MAX_MCP_RUNS);
  // One condition named: fetch its runs (up to 200) to pair each AI run with the heuristic run of its seed.
  const pinned = pinsCondition(q);
  const r = await queryRuns({ ...q, limit: pinned ? PAIRING_RUNS : shown });
  const paired = pinned ? pairWithHeuristic(q, r.runs) : null;
  return ok({
    filters: r.filters,
    total: r.total,
    cite: 'Cite runs as [run:<id>]; cite a group by its sample_run_ids, a paired comparison by its pairs\' run_id and heuristic_run_id. replay_url opens the run in ForgeFlow.',
    conditions: (r.conditions ?? []).map(c => ({ ...c, flags_param: flagsParam(c.flags) })),
    ...(paired
      ? { paired: { ...paired, ...(r.total > r.runs.length ? { note: `${r.total} runs match; pairing uses the newest ${r.runs.length}.` } : {}) } }
      : { pairing: PAIRING_HINT }),
    groups: r.groups.map(g => ({ ...g, scenario_name: oneLine(g.scenario_name, 200), sample_run_ids: g.sample_run_ids.slice(0, 10) })),
    runs: r.runs.slice(0, shown).map(run => ({ ...run, scenario_name: oneLine(run.scenario_name, 200) })),
  });
}

/** Turn a thrown error into a tool error: our own messages pass through, anything else is logged. */
export function errorResult(tool: string, err: unknown): CallToolResult {
  if (err instanceof ValidationError || err instanceof UpstreamError) return toolError(err.message);
  console.error(`[mcp] ${tool} failed:`, err);
  return toolError('The tool failed. Try again later or with other input.');
}
