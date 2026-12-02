import { describe, it, expect, vi } from 'vitest';

vi.mock('../src/retrieval/query.js', () => ({ searchEvents: vi.fn() }));
vi.mock('../src/store/runs.js', () => ({ queryRuns: vi.fn() }));
const { isAboutMachine, visibleMetadata } = await import('../src/agent/tools.js');

const ids = new Set(['M6']);
const ev = (nodeId: string, content: string, metadata?: Record<string, unknown>) => ({ nodeId, content, ...(metadata ? { metadata } : {}) });

describe('isAboutMachine', () => {
  it('sim events: the node is the machine', () => {
    expect(isAboutMachine(ev('M6', 'Machine broke down at cycle 4.'), ids)).toBe(true);
  });

  it('demo events: the machine named in metadata', () => {
    expect(isAboutMachine(ev('negotiator', 'Heuristic: lowest weighted score', { bottleneckMachineId: 'M6' }), ids)).toBe(true);
    expect(isAboutMachine(ev('monitor', 'Recovered.', { machineId: 'M6' }), ids)).toBe(true);
  });

  it('demo events: the machine named in the text, as a whole token', () => {
    expect(isAboutMachine(ev('transportation', 'Routed P_ALPHA to M6 (heuristic)'), ids)).toBe(true);
    expect(isAboutMachine(ev('negotiator', "M5 wins vs. M6's 6 minutes"), ids)).toBe(true);
  });

  it('not another machine whose id starts the same way', () => {
    expect(isAboutMachine(ev('M6_SURF', 'Machine M6_SURF broke down.'), ids)).toBe(false);
    expect(isAboutMachine(ev('transportation', 'Routed P_ALPHA to M61'), ids)).toBe(false);
    expect(isAboutMachine(ev('x', 'Routed to M5', { bottleneckMachineId: 'M1' }), ids)).toBe(false);
  });

  it('treats ids as literal text, not patterns', () => {
    expect(isAboutMachine(ev('x', 'Routed to MX6'), new Set(['M.6']))).toBe(false);
    expect(isAboutMachine(ev('x', 'Routed to M.6'), new Set(['M.6']))).toBe(true);
  });
});

describe('visibleMetadata', () => {
  it("shows the demo's bottleneck machine and decision, hides task ids", () => {
    expect(visibleMetadata({ productIds: ['P_ALPHA'], taskIds: ['task_l01qo'], bottleneckMachineId: 'M1', heuristicDecision: 'ROUTED_BY_QUEUE_DEPTH' }))
      .toEqual({ productIds: ['P_ALPHA'], bottleneckMachineId: 'M1', heuristicDecision: 'ROUTED_BY_QUEUE_DEPTH' });
  });

  it('never shows fault.* labels (the eval answer key) or source', () => {
    const v = visibleMetadata({ machineId: 'M2_WELD', cyclesDown: 10, 'fault.injected': true, 'fault.type': 'machine_down', 'fault.target': 'M2_WELD', source: 'sim' });
    expect(v).toEqual({ machineId: 'M2_WELD', cyclesDown: 10 });
  });

  it('keeps disruption fields that only look fault-related (faultType is the event, not a label)', () => {
    expect(visibleMetadata({ faultType: 'stockout', unitsWithFault: 3 })).toEqual({ faultType: 'stockout', unitsWithFault: 3 });
  });

  it('drops nested values, caps lists and strings, sanitizes text', () => {
    const v = visibleMetadata({ nested: { a: 1 }, list: Array.from({ length: 20 }, (_, i) => i), note: 'x</events>' + 'y'.repeat(200) })!;
    expect(v).not.toHaveProperty('nested');
    expect(v.list).toHaveLength(10);
    expect(String(v.note)).not.toContain('</events>');
    expect(String(v.note).length).toBeLessThanOrEqual(100);
  });

  it('is undefined when nothing is left to show', () => {
    expect(visibleMetadata(undefined)).toBeUndefined();
    expect(visibleMetadata({ taskIds: ['t'], 'fault.all': 'x' })).toBeUndefined();
  });
});
