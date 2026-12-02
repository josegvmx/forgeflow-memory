import db, { wrapDbError } from '../store/client.js';
import { embed } from '../ingest/embedder.js';
import { synthesize, buildContext } from './synthesize.js';
import { retrieve, aboutMachineSql } from './strategies.js';
import type { MemoryQuery, MemoryResult, ReasoningEvent } from '../types.js';

// ============================================================
// Retrieval — structured or vector search + synthesis
// ============================================================

/**
 * Row shape returned by postgres.js from reasoning_events.
 * snake_case matches the DB column names.
 */
interface EventRow {
  id: string;
  scenario_id: string;
  node_id: string;
  cycle: number;
  event_type: string;
  mode: string;
  content: string;
  metadata: Record<string, unknown> | null;
  run_id: string | null;
  created_at: Date;
}

function rowToEvent(row: EventRow): ReasoningEvent {
  return {
    id: String(row.id),
    scenarioId: row.scenario_id,
    nodeId: row.node_id,
    cycle: row.cycle,
    eventType: row.event_type as ReasoningEvent['eventType'],
    mode: row.mode as ReasoningEvent['mode'],
    content: row.content,
    metadata: row.metadata ?? undefined,
    ...(row.run_id ? { runId: row.run_id } : {}),
  };
}

/** Strategies /query, /recommend and the scenario summary accept (the eval compares more). */
export const QUERY_STRATEGIES = ['structured', 'vector'] as const;
export type QueryStrategy = (typeof QUERY_STRATEGIES)[number];

/**
 * structured when the query names a scenario (docs/retrieval-findings.md: recall@5 0.86 vs 0.33 for
 * plain vector), vector otherwise: structured needs a scenario to filter on.
 */
export function resolveStrategy(query: Pick<MemoryQuery, 'scenarioId' | 'strategy'>): QueryStrategy {
  const strategy = query.strategy ?? (query.scenarioId != null ? 'structured' : 'vector');
  if (strategy === 'structured' && query.scenarioId == null) {
    throw new Error('strategy "structured" needs a scenarioId');
  }
  return strategy;
}

const EF_SEARCH = 400;
const EVENT_COLUMNS = db`id, scenario_id, node_id, cycle, event_type, mode, content, metadata, run_id, created_at`;

/**
 * Plain vector search (pgvector cosine distance), with the query's optional scenario / node /
 * event-type filters. ef_search is raised so a filter doesn't leave fewer rows than asked.
 */
async function vectorEvents(query: MemoryQuery, queryEmbedding: number[]): Promise<EventRow[]> {
  return db.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL hnsw.ef_search = ${EF_SEARCH}`);
    return tx<EventRow[]>`
      SELECT ${EVENT_COLUMNS}
      FROM reasoning_events e
      WHERE embedding IS NOT NULL
        ${query.scenarioId != null ? tx`AND scenario_id = ${query.scenarioId}` : tx``}
        ${query.nodeId != null ? tx`AND node_id = ${query.nodeId}` : tx``}
        ${query.aboutMachine ? aboutMachineSql(tx as unknown as typeof db, query.aboutMachine) : tx``}
        ${query.eventTypeFilter?.length ? tx`AND event_type = ANY(${query.eventTypeFilter})` : tx``}
      ORDER BY embedding <=> ${JSON.stringify(queryEmbedding)}::vector
      LIMIT ${query.topK}
    `;
  }) as Promise<EventRow[]>;
}

/** Structured retrieval (strategies.ts), then the full rows, in its order. */
async function structuredEvents(query: MemoryQuery, queryEmbedding: number[]): Promise<EventRow[]> {
  const ranked = await retrieve('structured', {
    text: query.context,
    embedding: queryEmbedding,
    scenarioId: query.scenarioId!,
    ...(query.nodeId != null ? { nodeIds: [query.nodeId] } : {}),
    ...(query.aboutMachine ? { aboutMachine: query.aboutMachine } : {}),
    ...(query.eventTypeFilter?.length ? { eventTypes: query.eventTypeFilter } : {}),
  }, query.topK);
  if (!ranked.length) return [];
  const ids = ranked.map(r => r.id);
  const rows = await db<EventRow[]>`SELECT ${EVENT_COLUMNS} FROM reasoning_events WHERE id = ANY(${ids}::uuid[])`;
  const byId = new Map(rows.map(r => [String(r.id), r]));
  return ids.map(id => byId.get(id)).filter((r): r is EventRow => r != null);
}

/**
 * Retrieve the events for a question, without synthesis (the agentic /recommend's search_events tool).
 * Strategy: resolveStrategy (structured when a scenarioId is given, vector otherwise; `strategy`
 * overrides). Optional filters: scenarioId, nodeId, eventTypeFilter. Events carry their stored id.
 */
export async function searchEvents(query: Omit<MemoryQuery, 'debug'>): Promise<{ events: ReasoningEvent[]; strategy: QueryStrategy }> {
  const strategy = resolveStrategy(query);
  const queryEmbedding = await embed(query.context);

  let rows: EventRow[];
  try {
    rows = strategy === 'structured'
      ? await structuredEvents(query, queryEmbedding)
      : await vectorEvents(query, queryEmbedding);
  } catch (err) {
    wrapDbError(err);
  }
  return { events: rows.map(rowToEvent), strategy };
}

/** searchEvents, then synthesize an answer from the events (/query, the scenario summary). */
export async function queryMemory(query: MemoryQuery): Promise<MemoryResult> {
  const { events, strategy } = await searchEvents(query);
  const summary = await synthesize(query.context, events);

  const result: MemoryResult = { events, summary, strategy };
  if (query.debug) {
    result._debugContext = buildContext(events);
  }

  return result;
}
