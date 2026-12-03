import db, { wrapDbError } from './client.js';
import { invalidateScenarioCache } from './recommendationCache.js';

// ============================================================
// Re-importing runs (forgeflow-sim eval:export, rerun)
//
// POST /runs replaces a run row by run_id, but episodes are de-duplicated by content hash (scenario,
// node, cycle, type, mode, content, run id): a rerun whose episodes differ would leave the first
// execution's episodes beside the new ones under the same run id. Deleting a run's episodes before
// re-adding them keeps one execution per run id. Cached recommendations of the affected scenarios
// are cleared too: they may cite the deleted events.
// ============================================================

export interface ReplaceRunsResult {
  /** Episodes deleted, in all. */
  deleted: number;
  /** Scenarios that had episodes of these runs, with how many were deleted. */
  scenarios: Array<{ scenarioId: string; deleted: number }>;
  /** Cached recommendations cleared for those scenarios. */
  recommendationsCleared: number;
}

export async function deleteEpisodesOfRuns(runIds: readonly string[]): Promise<ReplaceRunsResult> {
  if (runIds.length === 0) return { deleted: 0, scenarios: [], recommendationsCleared: 0 };
  let rows: Array<{ scenario_id: string; deleted: number }>;
  try {
    rows = await db<Array<{ scenario_id: string; deleted: number }>>`
      WITH d AS (
        DELETE FROM reasoning_events WHERE run_id = ANY(${runIds as string[]}::uuid[]) RETURNING scenario_id
      )
      SELECT scenario_id, count(*)::int AS deleted FROM d GROUP BY scenario_id ORDER BY scenario_id
    `;
  } catch (err) {
    wrapDbError(err);
  }
  let recommendationsCleared = 0;
  for (const r of rows) recommendationsCleared += await invalidateScenarioCache(r.scenario_id);
  return {
    deleted: rows.reduce((a, r) => a + r.deleted, 0),
    scenarios: rows.map(r => ({ scenarioId: r.scenario_id, deleted: r.deleted })),
    recommendationsCleared,
  };
}
