import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';

// POST /ingest/replace-runs: before a rerun is re-imported, the episodes stored under its run ids are
// deleted, so a run id holds one execution's episodes (rows are replaced by POST /runs either way).

const mockDelete = vi.fn();
vi.mock('../src/store/replaceRuns.js', () => ({ deleteEpisodesOfRuns: mockDelete }));
vi.mock('../src/ingest/pipeline.js', () => ({ ingestArchive: vi.fn() }));
vi.mock('../src/store/recommendationCache.js', () => ({ clearRecommendationCache: vi.fn() }));

const { default: ingestRoute } = await import('../src/api/routes/ingest.js');
const app = new Hono();
app.route('/ingest', ingestRoute);
const post = (body: unknown) => app.request('/ingest/replace-runs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

const A = 'e42a9abc-3cf4-8f54-bbd1-e30dc750c106';
const B = 'e66eeee2-6fcd-8c5e-a642-b7a0b8934761';

describe('POST /ingest/replace-runs', () => {
  beforeEach(() => { mockDelete.mockReset(); vi.spyOn(process.stderr, 'write').mockImplementation(() => true); });

  it('deletes the episodes of the given runs (each id once) and returns what was removed', async () => {
    mockDelete.mockResolvedValue({ deleted: 158, scenarios: [{ scenarioId: '6514fc6232151a5c', deleted: 158 }], recommendationsCleared: 2 });
    const res = await post({ runIds: [A, B, A] });
    expect(res.status).toBe(200);
    expect(mockDelete).toHaveBeenCalledWith([A, B]);
    expect(await res.json()).toEqual({ deleted: 158, scenarios: [{ scenarioId: '6514fc6232151a5c', deleted: 158 }], recommendationsCleared: 2 });
  });

  it.each([
    ['no runIds', {}],
    ['an empty list', { runIds: [] }],
    ['a run id that is not a lowercase UUID', { runIds: ['E42A9ABC-3CF4-8F54-BBD1-E30DC750C106'] }],
    ['SQL in a run id', { runIds: ["x' OR '1'='1"] }],
    ['an unknown key (scenario-wide deletes are not offered)', { runIds: [A], scenarioId: '6514fc6232151a5c' }],
    ['more than 1000 ids', { runIds: Array.from({ length: 1001 }, () => A) }],
  ])('400 for %s, nothing deleted', async (_label, body) => {
    expect((await post(body)).status).toBe(400);
    expect(mockDelete).not.toHaveBeenCalled();
  });
});
