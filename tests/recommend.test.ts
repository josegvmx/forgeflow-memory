import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { MachineFailureEvent } from '../src/audit/events.js';

// ── Mocks ─────────────────────────────────────────────────────────────────────

const mockGetCached     = vi.fn();
const mockSetCached     = vi.fn();
const mockQueryMemory   = vi.fn();

vi.mock('../src/store/recommendationCache.js', () => ({
  getCachedRecommendation: mockGetCached,
  setCachedRecommendation: mockSetCached,
}));

vi.mock('../src/retrieval/query.js', () => ({
  queryMemory: mockQueryMemory,
}));

// The agentic path is tested in recommendAgent.test.ts; these tests cover the synthesis path
// (SYNTHESIS_PROVIDER=ollama), the earlier behaviour, and the dispatch at the end of the file.
const mockRunAgent = vi.fn();
vi.mock('../src/agent/recommendAgent.js', () => ({ runRecommendAgent: mockRunAgent }));
process.env.SYNTHESIS_PROVIDER = 'ollama';

// Import AFTER mocks are registered
const { getFailureRecommendation, compareModesForScenario } = await import('../src/audit/recommend.js');

// ── Fixtures ──────────────────────────────────────────────────────────────────

const failure: MachineFailureEvent = {
  scenarioId: 'scenario_abc',
  nodeId:     'machine-M1',
  cycle:      5,
  mode:       'ai',
  content:    'M1 failed.',
  metadata: {
    machineId:        'M1',
    failureType:      'breakdown',
    affectedCapacity: 60,
    affectedProducts: ['P1', 'P2'],
  },
};

const ragSummary = 'Reroute P1 to M2, P2 to M3. Expected 10-cycle recovery.';

// ── getFailureRecommendation ──────────────────────────────────────────────────

describe('getFailureRecommendation — cache hit', () => {
  beforeEach(() => {
    mockGetCached.mockReset();
    mockSetCached.mockReset();
    mockQueryMemory.mockReset();
  });

  it('returns cached recommendation with fromCache: true', async () => {
    mockGetCached.mockResolvedValue('Cached advice.');
    const result = await getFailureRecommendation(failure);
    expect(result).toEqual({ recommendation: 'Cached advice.', fromCache: true });
  });

  it('does not call queryMemory on cache hit', async () => {
    mockGetCached.mockResolvedValue('Cached advice.');
    await getFailureRecommendation(failure);
    expect(mockQueryMemory).not.toHaveBeenCalled();
  });

  it('does not call setCachedRecommendation on cache hit', async () => {
    mockGetCached.mockResolvedValue('Cached advice.');
    await getFailureRecommendation(failure);
    expect(mockSetCached).not.toHaveBeenCalled();
  });
});

describe('getFailureRecommendation — cache miss', () => {
  beforeEach(() => {
    mockGetCached.mockReset();
    mockSetCached.mockReset();
    mockQueryMemory.mockReset();
    mockGetCached.mockResolvedValue(null);
    mockQueryMemory.mockResolvedValue({ events: [], summary: ragSummary });
    mockSetCached.mockResolvedValue(undefined);
  });

  it('returns RAG summary with fromCache: false', async () => {
    const result = await getFailureRecommendation(failure);
    expect(result).toEqual({ recommendation: ragSummary, fromCache: false });
  });

  it('calls queryMemory once', async () => {
    await getFailureRecommendation(failure);
    expect(mockQueryMemory).toHaveBeenCalledTimes(1);
  });

  it('stores the result in cache after RAG', async () => {
    await getFailureRecommendation(failure);
    expect(mockSetCached).toHaveBeenCalledWith(
      expect.objectContaining({
        scenarioId:  'scenario_abc',
        machineId:   'M1',
        failureType: 'breakdown',
        mode:        'ai',
      }),
      ragSummary
    );
  });

  it('passes correct eventTypeFilter to queryMemory', async () => {
    await getFailureRecommendation(failure);
    const call = mockQueryMemory.mock.calls[0][0];
    expect(call.eventTypeFilter).toContain('machine_failure');
    expect(call.eventTypeFilter).toContain('routing_adjustment');
    expect(call.eventTypeFilter).toContain('recovery');
  });
});

describe('getFailureRecommendation — skipCache option', () => {
  beforeEach(() => {
    mockGetCached.mockReset();
    mockSetCached.mockReset();
    mockQueryMemory.mockReset();
    mockQueryMemory.mockResolvedValue({ events: [], summary: ragSummary });
    mockSetCached.mockResolvedValue(undefined);
  });

  it('skips cache lookup when skipCache: true', async () => {
    await getFailureRecommendation(failure, { skipCache: true });
    expect(mockGetCached).not.toHaveBeenCalled();
  });

  it('still runs RAG and stores result when skipCache: true', async () => {
    const result = await getFailureRecommendation(failure, { skipCache: true });
    expect(mockQueryMemory).toHaveBeenCalledTimes(1);
    expect(mockSetCached).toHaveBeenCalledTimes(1);
    expect(result.fromCache).toBe(false);
  });
});

describe('getFailureRecommendation — scopeToScenario option', () => {
  beforeEach(() => {
    mockGetCached.mockReset();
    mockQueryMemory.mockReset();
    mockSetCached.mockReset();
    mockGetCached.mockResolvedValue(null);
    mockQueryMemory.mockResolvedValue({ events: [], summary: ragSummary });
    mockSetCached.mockResolvedValue(undefined);
  });

  it('passes scenarioId to queryMemory when scopeToScenario: true', async () => {
    await getFailureRecommendation(failure, { scopeToScenario: true });
    const call = mockQueryMemory.mock.calls[0][0];
    expect(call.scenarioId).toBe('scenario_abc');
  });

  it('does not pass scenarioId when scopeToScenario is false/undefined', async () => {
    await getFailureRecommendation(failure);
    const call = mockQueryMemory.mock.calls[0][0];
    expect(call.scenarioId).toBeUndefined();
  });
});

// ── compareModesForScenario ───────────────────────────────────────────────────

describe('compareModesForScenario', () => {
  beforeEach(() => {
    mockQueryMemory.mockReset();
  });

  it('returns the summary string from queryMemory', async () => {
    mockQueryMemory.mockResolvedValue({ events: [], summary: 'AI outperformed heuristic.' });
    const result = await compareModesForScenario('scenario_abc');
    expect(result).toBe('AI outperformed heuristic.');
  });

  it('scopes the query to the given scenarioId', async () => {
    mockQueryMemory.mockResolvedValue({ events: [], summary: 'ok' });
    await compareModesForScenario('scenario_xyz');
    const call = mockQueryMemory.mock.calls[0][0];
    expect(call.scenarioId).toBe('scenario_xyz');
  });

  it('filters for recovery and routing_adjustment events', async () => {
    mockQueryMemory.mockResolvedValue({ events: [], summary: 'ok' });
    await compareModesForScenario('scenario_abc');
    const call = mockQueryMemory.mock.calls[0][0];
    expect(call.eventTypeFilter).toContain('recovery');
    expect(call.eventTypeFilter).toContain('routing_adjustment');
  });

  it('requests topK 20', async () => {
    mockQueryMemory.mockResolvedValue({ events: [], summary: 'ok' });
    await compareModesForScenario('scenario_abc');
    const call = mockQueryMemory.mock.calls[0][0];
    expect(call.topK).toBe(20);
  });
});

// ── Agentic dispatch (SYNTHESIS_PROVIDER=anthropic, the default) ──────────────

describe('getFailureRecommendation — agentic (default provider)', () => {
  const EV = '3f1c2b9e-0d7a-4c55-9a1e-6b2f8d4e7a10';
  const agentAnswer = (over: Record<string, unknown> = {}) => ({
    answer: `Reroute to M3 [event:${EV}].`, abstained: false, citations: [{ kind: 'event', id: EV }],
    evidence: { text: new Map([[`event:${EV}`, 'node=M1 cycle=5: M1 broke down.']]) },
    toolCalls: [{ name: 'search_events', input: { question: 'q' }, isError: false }],
    usage: { input_tokens: 10, output_tokens: 5, calls: 2 }, stopReasons: ['tool_use', 'end_turn'], ...over,
  });

  beforeEach(() => {
    process.env.SYNTHESIS_PROVIDER = 'anthropic';
    mockGetCached.mockReset().mockResolvedValue(null);
    mockSetCached.mockReset().mockResolvedValue(undefined);
    mockQueryMemory.mockReset();
    mockRunAgent.mockReset().mockResolvedValue(agentAnswer());
  });
  afterEach(() => { process.env.SYNTHESIS_PROVIDER = 'ollama'; });

  it('reads and writes the cache in the agentic format', async () => {
    const { recommendationFormat } = await import('../src/audit/recommend.js');
    expect(recommendationFormat()).toBe('agentic-v1');
    await getFailureRecommendation(failure);
    expect(mockGetCached).toHaveBeenCalledWith(expect.objectContaining({ machineId: 'M1', format: 'agentic-v1' }));
    expect(mockSetCached).toHaveBeenCalledWith(expect.objectContaining({ format: 'agentic-v1' }), `Reroute to M3 [event:${EV}].`);
  });

  it('returns the checked answer with its citations, never the retrieval+synthesis path', async () => {
    const r = await getFailureRecommendation(failure, { scopeToScenario: true });
    expect(r).toEqual({ recommendation: `Reroute to M3 [event:${EV}].`, fromCache: false, abstained: false, citations: [{ kind: 'event', id: EV }] });
    expect(mockRunAgent).toHaveBeenCalledWith(failure, expect.objectContaining({ scopeToScenario: true }));
    expect(mockQueryMemory).not.toHaveBeenCalled();
  });

  it('does not cache an abstention', async () => {
    mockRunAgent.mockResolvedValue(agentAnswer({ answer: 'Not enough evidence…', abstained: true, citations: [], abstainReason: 'no_evidence' }));
    const r = await getFailureRecommendation(failure);
    expect(r.abstained).toBe(true);
    expect(mockSetCached).not.toHaveBeenCalled();
  });

  it('serves a cached answer with its citations re-read from the text', async () => {
    mockGetCached.mockResolvedValue(`Cached [event:${EV}] and [run:7f51d3c8-fdf3-8a87-ab31-76b1cd86e2cf].`);
    const r = await getFailureRecommendation(failure);
    expect(r.fromCache).toBe(true);
    expect(r.citations).toEqual([{ kind: 'event', id: EV }, { kind: 'run', id: '7f51d3c8-fdf3-8a87-ab31-76b1cd86e2cf' }]);
    expect(mockRunAgent).not.toHaveBeenCalled();
  });

  it('neither reads nor writes the cache with noCache (the eval)', async () => {
    mockGetCached.mockResolvedValue(`Cached [event:${EV}].`);
    const r = await getFailureRecommendation(failure, { noCache: true });
    expect(r.fromCache).toBe(false);
    expect(mockGetCached).not.toHaveBeenCalled();
    expect(mockSetCached).not.toHaveBeenCalled();
  });

  it('adds the evidence and tool calls only with debug', async () => {
    expect((await getFailureRecommendation(failure)).debug).toBeUndefined();
    const r = await getFailureRecommendation(failure, { skipCache: true, debug: true });
    expect(r.debug?.evidence).toEqual({ [`event:${EV}`]: 'node=M1 cycle=5: M1 broke down.' });
    expect(r.debug?.toolCalls).toHaveLength(1);
    expect(r.debug?.stopReasons).toEqual(['tool_use', 'end_turn']);
  });
});
