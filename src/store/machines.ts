import db, { wrapDbError } from './client.js';

// ============================================================
// Machines of a scenario (GET /scenarios/:scenarioId/machines), for the demo page's Recommend tab:
// the machines with recorded breakdowns, most breakdowns first. Ids are what the store holds
// (sim: "M6_SURF" = machine M6, the SURF station); the page derives its labels from them.
// ============================================================

export interface ScenarioMachine { machineId: string; breakdowns: number }

export async function listScenarioMachines(scenarioId: string): Promise<ScenarioMachine[]> {
  try {
    return [...await db<ScenarioMachine[]>`
      SELECT node_id AS "machineId", count(*)::int AS breakdowns
      FROM reasoning_events
      WHERE scenario_id = ${scenarioId} AND event_type = 'machine_failure'
      GROUP BY node_id
      ORDER BY count(*) DESC, node_id
      LIMIT 50
    `];
  } catch (err) {
    wrapDbError(err);
  }
}
