import { describe, it, expect } from 'vitest';
import { citedEvidenceContext, summarizeRecommendEval, checkRecommendGates, GROUP_CITATION_NOTE, EVENT_CYCLE_NOTE, QUESTION_NOTE, type RecommendCaseResult } from '../src/eval/recommendEval.js';

const EV = '3f1c2b9e-0d7a-4c55-9a1e-6b2f8d4e7a10';
const RUN = '7f51d3c8-fdf3-8a87-ab31-76b1cd86e2cf';
const base: RecommendCaseResult = {
  label: 'x', expectAbstain: false, abstained: false, answer: 'a', citations: [{ kind: 'event', id: EV }], unknownCitations: [],
  faithfulness: 1, violations: [], judgeContext: null, toolCalls: 2, llmCalls: 3, stopReasons: ['tool_use', 'end_turn'], tokens: { input: 100, output: 10 },
};
const gates = { minCases: 2, answerRate: 0.6, citationValidity: 1, meanFaithfulness: 0.8, minFaithfulness: 0.5, unknownMachineAbstains: true };

describe('citedEvidenceContext', () => {
  it('lists only the cited items, each under its citation; a missing one says so', () => {
    const ctx = citedEvidenceContext([{ kind: 'event', id: EV }, { kind: 'run', id: RUN }], { [`event:${EV}`]: 'node=M1: broke down', 'event:other': 'unused' });
    expect(ctx).toBe(`${EVENT_CYCLE_NOTE}\n---\n[event:${EV}]\nnode=M1: broke down\n---\n[run:${RUN}]\n(not returned by any tool)`);
  });

  it('puts the failure asked about first, marked as input, with how to judge a suggested action', () => {
    const ctx = citedEvidenceContext([{ kind: 'event', id: EV }], { [`event:${EV}`]: 'x' }, 'M4_CNC (breakdown) at cycle 1');
    expect(ctx.startsWith(`${QUESTION_NOTE}\nFAILURE: M4_CNC (breakdown) at cycle 1`)).toBe(true);
    expect(QUESTION_NOTE).toMatch(/suggested action/);
  });

  it('explains recorded_at_cycle only when events are cited', () => {
    expect(citedEvidenceContext([{ kind: 'run', id: RUN }], { [`run:${RUN}`]: 'run {}' })).not.toContain(EVENT_CYCLE_NOTE);
    expect(EVENT_CYCLE_NOTE).toMatch(/recorded at cycle 96/);
  });

  it("tells the judge that a run cited from a group stands for the group's statistics", () => {
    const ctx = citedEvidenceContext([{ kind: 'run', id: RUN }], { [`run:${RUN}`]: 'run {"units":7}\ngroup {"n":180,"units_mean":13}' });
    expect(ctx.startsWith(GROUP_CITATION_NOTE)).toBe(true);
    expect(ctx).toContain('group {"n":180');
    expect(citedEvidenceContext([{ kind: 'run', id: RUN }], { [`run:${RUN}`]: 'run {"units":7}' })).not.toContain(GROUP_CITATION_NOTE);
  });
});

describe('summarizeRecommendEval / checkRecommendGates', () => {
  const results: RecommendCaseResult[] = [
    base,
    { ...base, label: 'y', faithfulness: 0.6 },
    { ...base, label: 'z', abstained: true, citations: [], faithfulness: null },
    { ...base, label: 'unknown', expectAbstain: true, abstained: true, citations: [], faithfulness: null },
  ];

  it('scores real cases only; abstentions are not judged', () => {
    const s = summarizeRecommendEval(results);
    expect(s).toMatchObject({ cases: 4, realCases: 3, answered: 2, citationValidity: 1, meanFaithfulness: 0.8, minFaithfulness: 0.6, unknownMachineAbstains: true });
    expect(s.answerRate).toBeCloseTo(2 / 3);
    expect(s.tokens).toEqual({ input: 400, output: 40 });
    expect(checkRecommendGates(s, gates)).toEqual([]);
  });

  it('fails on an unknown citation, low faithfulness, too few answers, or an answered unknown machine', () => {
    const bad = summarizeRecommendEval([
      { ...base, unknownCitations: [{ kind: 'run', id: RUN }], faithfulness: 0.4 },
      { ...base, abstained: true, citations: [], faithfulness: null },
      { ...base, abstained: true, citations: [], faithfulness: null },
      { ...base, expectAbstain: true, abstained: false },
    ]);
    const fails = checkRecommendGates(bad, gates).join('\n');
    expect(fails).toMatch(/answerRate 0.33 < 0.6/);
    expect(fails).toMatch(/citationValidity 0.00 < 1/);
    expect(fails).toMatch(/meanFaithfulness 0.40 < 0.8/);
    expect(fails).toMatch(/minFaithfulness 0.40 < 0.5/);
    expect(fails).toMatch(/unknown machine got an answer/);
  });

  it('reports "n/a" instead of passing when nothing was answered', () => {
    const s = summarizeRecommendEval([{ ...base, abstained: true, citations: [], faithfulness: null }]);
    expect(checkRecommendGates(s, { ...gates, minCases: 1 }).join('\n')).toMatch(/meanFaithfulness n\/a/);
  });
});
