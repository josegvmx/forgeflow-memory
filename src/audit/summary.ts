import { queryMemory, type QueryStrategy } from '../retrieval/query.js';
import { compareModesForScenario } from './recommend.js';
import type { ReasoningEvent } from '../types.js';

// ============================================================
// Scenario summary — shared by GET /scenarios/:id/summary and the MCP tool scenario_summary.
// Three retrievals (failures, adjustments, recoveries; 3 embeddings + 3 syntheses) and the mode
// comparison (1 more of each): it spends from the LLM budget wherever it is called.
// ============================================================

export interface ScenarioSummary {
  scenarioId: string;
  failures: ReasoningEvent[];
  adjustments: ReasoningEvent[];
  recoveries: ReasoningEvent[];
  modeComparison: string;
  strategy: QueryStrategy | undefined;
}

export async function getScenarioSummary(scenarioId: string, strategy?: QueryStrategy, topK = 50): Promise<ScenarioSummary> {
  const [failures, adjustments, recoveries] = await Promise.all([
    queryMemory({ context: 'machine failures', scenarioId, topK, eventTypeFilter: ['machine_failure'], strategy }),
    queryMemory({ context: 'routing adjustments', scenarioId, topK, eventTypeFilter: ['routing_adjustment'], strategy }),
    queryMemory({ context: 'recovery outcomes', scenarioId, topK, eventTypeFilter: ['recovery'], strategy }),
  ]);
  const modeComparison = await compareModesForScenario(scenarioId, strategy);
  return {
    scenarioId,
    failures: failures.events,
    adjustments: adjustments.events,
    recoveries: recoveries.events,
    modeComparison,
    strategy: failures.strategy,
  };
}
