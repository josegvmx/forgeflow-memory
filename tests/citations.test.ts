import { describe, it, expect } from 'vitest';
import { EvidenceSet, extractCitations, checkCitations, danglingCitations } from '../src/agent/citations.js';

const EV = '3f1c2b9e-0d7a-4c55-9a1e-6b2f8d4e7a10';
const RUN = '7f51d3c8-fdf3-8a87-ab31-76b1cd86e2cf';

describe('extractCitations', () => {
  it('finds event and run citations in order, once each, ids lower-cased', () => {
    expect(extractCitations(`a [event:${EV}] b [run:${RUN.toUpperCase()}] c [event:${EV}]`))
      .toEqual([{ kind: 'event', id: EV }, { kind: 'run', id: RUN }]);
  });

  it('picks up malformed citations too, so they can be refused', () => {
    expect(extractCitations('[event:abc] [ run : 12 ] [event:]')).toEqual([
      { kind: 'event', id: 'abc' }, { kind: 'run', id: '12' }, { kind: 'event', id: '' },
    ]);
  });

  it('ignores other brackets and markdown links', () => {
    expect(extractCitations('[1] [note] [M2_WELD](http://x) [eventual:1]')).toEqual([]);
  });
});

describe('checkCitations', () => {
  const evidence = new EvidenceSet();
  evidence.add('event', EV, 'node=M1: broke down');
  evidence.add('run', RUN.toUpperCase());

  it('passes when every citation was returned by a tool', () => {
    expect(checkCitations(`x [event:${EV}] [run:${RUN}]`, evidence)).toMatchObject({ ok: true, unknown: [] });
  });

  it('fails on an unknown id and names it', () => {
    const c = checkCitations(`x [event:${EV}] [event:${RUN}]`, evidence);
    expect(c.ok).toBe(false);
    expect(c.unknown).toEqual([{ kind: 'event', id: RUN }]);
  });

  it('fails on a citation left unclosed, even when every closed one is valid', () => {
    const c = checkCitations(`x [event:${EV}]. Benchmark [run:${RUN.slice(0, 30)}`, evidence);
    expect(c.ok).toBe(false);
    expect(c.dangling).toEqual([{ kind: 'run', id: RUN.slice(0, 30) }]);
    expect(c.unknown).toEqual(c.dangling);
  });

  it('fails without any citation', () => {
    expect(checkCitations('Reroute to M3.', evidence)).toMatchObject({ ok: false, cited: [] });
  });
});

describe('danglingCitations', () => {
  it('finds openings without a closing bracket, wherever they are', () => {
    expect(danglingCitations(`a [event:${EV} b [run:12] c [run:`)).toEqual([{ kind: 'event', id: EV }, { kind: 'run', id: '' }]);
    expect(danglingCitations(`a [event:${EV}] [ run : 12 ]`)).toEqual([]);
  });
});

describe('EvidenceSet', () => {
  it('keeps each distinct text once', () => {
    const e = new EvidenceSet();
    e.add('run', RUN, 'run {a}');
    e.add('run', RUN, 'group {b}');
    e.add('run', RUN, 'run {a}');
    expect(e.text.get(`run:${RUN}`)).toBe('run {a}\ngroup {b}');
    expect(e.size).toBe(1);
  });
});
