import { describe, it, expect, vi, beforeEach } from 'vitest';

// queryMemory's dispatch (R14 phase 4, step 1): structured by default with a scenarioId, vector
// without one, `strategy` overrides; the caller's filters reach structured retrieval; rows keep its
// order. The SQL itself is measured by the retrieval eval gate (tests/evals/retrieval.eval.ts).

const { mockRetrieve, mockEmbed, mockSynthesize, sqlCalls, state } = vi.hoisted(() => ({
  mockRetrieve: vi.fn(),
  mockEmbed: vi.fn(async () => [0.1, 0.2]),
  mockSynthesize: vi.fn(async () => 'summary'),
  sqlCalls: [] as string[],
  state: { rowsById: [] as Record<string, unknown>[], vectorRows: [] as Record<string, unknown>[] },
}));

vi.mock('../src/store/client.js', () => {
  // Tagged-template stand-in: fragments come back as plain objects; the two final SELECTs resolve rows.
  const tag = (strings: TemplateStringsArray) => {
    const sql = strings.join('?');
    if (/WHERE id = ANY/.test(sql)) { sqlCalls.push('by-id'); return Promise.resolve(state.rowsById); }
    if (/ORDER BY embedding <=>/.test(sql)) { sqlCalls.push('vector'); return Promise.resolve(state.vectorRows); }
    return { fragment: sql };
  };
  const db = Object.assign(tag, {
    begin: async (fn: (tx: unknown) => unknown) => fn(Object.assign(tag, { unsafe: async () => undefined })),
  });
  return { default: db, wrapDbError: (e: unknown) => { throw e; } };
});
vi.mock('../src/ingest/embedder.js', () => ({ embed: mockEmbed }));
vi.mock('../src/retrieval/synthesize.js', () => ({ synthesize: mockSynthesize, buildContext: () => 'ctx' }));
vi.mock('../src/retrieval/strategies.js', () => ({ retrieve: mockRetrieve }));

const { queryMemory, resolveStrategy } = await import('../src/retrieval/query.js');

const row = (id: string, cycle: number) => ({
  id, scenario_id: 'abc', node_id: 'M1_X', cycle, event_type: 'machine_failure', mode: 'heuristic',
  content: `M1_X broke down at cycle ${cycle}.`, metadata: null, run_id: null, created_at: new Date(0),
});

beforeEach(() => {
  mockRetrieve.mockReset();
  sqlCalls.length = 0;
  state.rowsById = [];
  state.vectorRows = [];
});

describe('resolveStrategy', () => {
  it('is structured with a scenarioId, vector without one', () => {
    expect(resolveStrategy({ scenarioId: 'abc' })).toBe('structured');
    expect(resolveStrategy({})).toBe('vector');
  });

  it('lets the caller choose vector even with a scenarioId', () => {
    expect(resolveStrategy({ scenarioId: 'abc', strategy: 'vector' })).toBe('vector');
  });

  it('refuses structured without a scenarioId', () => {
    expect(() => resolveStrategy({ strategy: 'structured' })).toThrow(/needs a scenarioId/);
  });
});

describe('queryMemory', () => {
  it('uses structured retrieval with a scenarioId and keeps its order', async () => {
    mockRetrieve.mockResolvedValue([{ id: 'b' }, { id: 'a' }]);
    state.rowsById = [row('a', 1), row('b', 2)]; // the DB returns them in another order
    const r = await queryMemory({ context: 'when did M1_X break down at cycle 2?', topK: 2, scenarioId: 'abc' });
    expect(r.strategy).toBe('structured');
    expect(r.events.map(e => e.cycle)).toEqual([2, 1]);
    expect(sqlCalls).toEqual(['by-id']);
    expect(mockRetrieve).toHaveBeenCalledWith('structured', expect.objectContaining({
      text: 'when did M1_X break down at cycle 2?', scenarioId: 'abc', embedding: [0.1, 0.2],
    }), 2);
  });

  it("passes the caller's nodeId and eventTypeFilter as structured retrieval's filters", async () => {
    mockRetrieve.mockResolvedValue([]);
    await queryMemory({ context: 'q', topK: 5, scenarioId: 'abc', nodeId: 'M2_Y', eventTypeFilter: ['recovery', 'routing_adjustment'] });
    const q = mockRetrieve.mock.calls[0]![1];
    expect(q.nodeIds).toEqual(['M2_Y']);
    expect(q.eventTypes).toEqual(['recovery', 'routing_adjustment']);
  });

  it('sets no caller filters when none are given (the hints decide)', async () => {
    mockRetrieve.mockResolvedValue([]);
    await queryMemory({ context: 'q', topK: 5, scenarioId: 'abc' });
    const q = mockRetrieve.mock.calls[0]![1];
    expect(q).not.toHaveProperty('nodeIds');
    expect(q).not.toHaveProperty('eventTypes');
    expect(sqlCalls).toEqual([]); // nothing ranked → no row fetch
  });

  it('uses vector search without a scenarioId', async () => {
    state.vectorRows = [row('a', 7)];
    const r = await queryMemory({ context: 'q', topK: 5 });
    expect(r.strategy).toBe('vector');
    expect(r.events[0]!.cycle).toBe(7);
    expect(mockRetrieve).not.toHaveBeenCalled();
    expect(sqlCalls).toEqual(['vector']);
  });

  it('uses vector search with a scenarioId when asked', async () => {
    state.vectorRows = [row('a', 3)];
    const r = await queryMemory({ context: 'q', topK: 5, scenarioId: 'abc', strategy: 'vector' });
    expect(r.strategy).toBe('vector');
    expect(mockRetrieve).not.toHaveBeenCalled();
  });

  it('refuses structured without a scenarioId before embedding anything', async () => {
    mockEmbed.mockClear();
    await expect(queryMemory({ context: 'q', topK: 5, strategy: 'structured' })).rejects.toThrow(/needs a scenarioId/);
    expect(mockEmbed).not.toHaveBeenCalled();
  });
});
