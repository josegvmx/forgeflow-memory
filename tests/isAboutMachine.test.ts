import { describe, it, expect, vi } from 'vitest';

vi.mock('../src/retrieval/query.js', () => ({ searchEvents: vi.fn() }));
vi.mock('../src/store/runs.js', () => ({ queryRuns: vi.fn() }));
const { isAboutMachine } = await import('../src/agent/tools.js');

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
