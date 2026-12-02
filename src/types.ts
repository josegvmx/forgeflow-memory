// ============================================================
// Shared domain types for forgeflow-memory
// ============================================================

/** Every stored event type. Keep in sync with the CHECK on reasoning_events.event_type (schema.sql). */
export const EVENT_TYPES = ['machine_failure', 'routing_adjustment', 'decision', 'coalition', 'recovery', 'disruption'] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export interface ReasoningEvent {
  /** Stored event id (UUID). Set on events read back from the store; absent on events being ingested. */
  id?: string;
  scenarioId: string;
  nodeId: string;
  cycle: number;
  eventType: EventType;
  /** Run the event came from (R14 §4.1, a UUID from forgeflow-sim). Absent on events stored before R14. */
  runId?: string;
  mode: 'heuristic' | 'ai';
  /** Human-readable description — this is what gets embedded */
  content: string;
  metadata?: Record<string, unknown>;
}

export interface MemoryQuery {
  scenarioId?: string;
  nodeId?: string;
  /** Natural language question / context string */
  context: string;
  topK: number;
  eventTypeFilter?: ReasoningEvent['eventType'][];
  /**
   * When true, the result includes _debugContext — the raw formatted string
   * passed to the LLM. Used by the eval pipeline to run faithfulness checks.
   */
  debug?: boolean;
  /**
   * 'structured' (default when scenarioId is given) or 'vector' (default otherwise).
   * 'structured' without a scenarioId is an error. See retrieval/query.ts resolveStrategy.
   */
  strategy?: 'structured' | 'vector';
  /** Only events about this machine (node, metadata or text names it). See StrategyQuery.aboutMachine. */
  aboutMachine?: string;
}

export interface MemoryResult {
  events: ReasoningEvent[];
  /** Claude-synthesized recommendation based on retrieved events */
  summary: string;
  /**
   * Only populated when query.debug === true.
   * Contains the formatted context string sent to the synthesis LLM.
   */
  _debugContext?: string;
  /** The strategy that retrieved `events`. */
  strategy?: 'structured' | 'vector';
}
