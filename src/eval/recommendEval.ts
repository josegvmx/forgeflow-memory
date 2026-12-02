import type { Citation } from '../agent/citations.js';

// ============================================================
// Citation eval for the agentic /recommend (R14 phase 4, step 3) — the scoring, kept pure.
// Runner: tests/evals/recommend.eval.ts (needs a store with the sim export, an embedding key and
// an Anthropic key). Gates: tests/evals/fixtures/recommend-gates.json.
//
// Per case the judge sees only what the answer CITES (each item labelled with its citation), so a
// claim backed by an uncited event counts against the answer: citations have to point at the
// evidence, not just exist.
// ============================================================

export interface RecommendCaseResult {
  label: string;
  /** true for a machine absent from the store: the answer should abstain. */
  expectAbstain: boolean;
  abstained: boolean;
  abstainReason?: string;
  answer: string;
  citations: Citation[];
  /** Citations whose id the tools never returned (the server should make this always empty). */
  unknownCitations: Citation[];
  /** Judge score 0–1 over the cited evidence; null when abstained (not judged). */
  faithfulness: number | null;
  violations: string[];
  /** Exactly what the judge saw as sources (null when abstained), so a violation can be checked by hand. */
  judgeContext: string | null;
  toolCalls: number;
  llmCalls: number;
  /** stop_reason of each model call (max_tokens there explains a cut-off answer). */
  stopReasons: string[];
  tokens: { input: number; output: number };
}

export interface RecommendSummary {
  cases: number;
  realCases: number;
  answered: number;
  /** Answered ÷ real cases (cases that expect an answer). */
  answerRate: number;
  /** Share of answered cases whose every citation came from a tool result. */
  citationValidity: number;
  meanCitations: number;
  meanFaithfulness: number | null;
  minFaithfulness: number | null;
  /** Every case that expects an abstention abstained. */
  unknownMachineAbstains: boolean;
  meanToolCalls: number;
  tokens: { input: number; output: number };
}

export interface RecommendGates {
  minCases: number;
  answerRate: number;
  citationValidity: number;
  meanFaithfulness: number;
  minFaithfulness: number;
  unknownMachineAbstains: boolean;
}

/** Told to the judge whenever a cited run came back inside a benchmark group. */
export const GROUP_CITATION_NOTE =
  'How to read run citations: a line starting with "group" is a benchmark group (all runs of one provider and model ' +
  'on this scenario) that listed this run among its sample runs. Citing a sample run is how the answer cites that ' +
  "group, so the group's statistics (n, means, shares, rates) count as supported by the citation.";

/** Told to the judge whenever events are cited: the stored cycle is not always the incident's cycle. */
export const EVENT_CYCLE_NOTE =
  'How to read event cycles: recorded_at_cycle is when the event was recorded. A recovery or routing_adjustment is ' +
  'recorded when work moved again, and its text names the breakdown cycle ("the cycle-93 breakdown ... moving again ' +
  'after 3 cycles" is recorded at cycle 96). A summary that gives the breakdown cycle from the text is correct.';

/** Told to the judge always: what the answer is about, and how to treat a suggested action. */
export const QUESTION_NOTE =
  'The summary answers a question about the FAILURE below, which is input, not a source: details of it (its machine, ' +
  'its cycle) need no citation, and comparing it with the sources is fine. The summary may end with a suggested action: ' +
  'judge whether the cited evidence supports it, not whether a source states it. A suggestion the evidence does not ' +
  'support, or contradicts, is a violation.';

/** The judge's source block: what was asked, then the cited items only, each under its citation. */
export function citedEvidenceContext(citations: Citation[], evidence: Record<string, string>, failure?: string): string {
  const blocks = citations.map(c => `[${c.kind}:${c.id}]\n${evidence[`${c.kind}:${c.id}`] ?? '(not returned by any tool)'}`);
  const hasGroup = citations.some(c => c.kind === 'run' && (evidence[`run:${c.id}`] ?? '').split('\n').some(l => l.startsWith('group ')));
  const hasEvent = citations.some(c => c.kind === 'event');
  const question = failure ? [`${QUESTION_NOTE}\nFAILURE: ${failure}`] : [];
  return [...question, ...(hasEvent ? [EVENT_CYCLE_NOTE] : []), ...(hasGroup ? [GROUP_CITATION_NOTE] : []), ...blocks].join('\n---\n');
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

export function summarizeRecommendEval(results: RecommendCaseResult[]): RecommendSummary {
  const real = results.filter(r => !r.expectAbstain);
  const answered = real.filter(r => !r.abstained);
  const scores = answered.flatMap(r => (r.faithfulness === null ? [] : [r.faithfulness]));
  return {
    cases: results.length,
    realCases: real.length,
    answered: answered.length,
    answerRate: real.length ? answered.length / real.length : 0,
    citationValidity: answered.length ? answered.filter(r => r.citations.length > 0 && r.unknownCitations.length === 0).length / answered.length : 0,
    meanCitations: mean(answered.map(r => r.citations.length)) ?? 0,
    meanFaithfulness: mean(scores),
    minFaithfulness: scores.length ? Math.min(...scores) : null,
    unknownMachineAbstains: results.filter(r => r.expectAbstain).every(r => r.abstained),
    meanToolCalls: mean(results.map(r => r.toolCalls)) ?? 0,
    tokens: results.reduce((t, r) => ({ input: t.input + r.tokens.input, output: t.output + r.tokens.output }), { input: 0, output: 0 }),
  };
}

/** Failed gates, as readable lines (empty = pass). */
export function checkRecommendGates(s: RecommendSummary, g: RecommendGates): string[] {
  const fails: string[] = [];
  const atLeast = (name: string, v: number | null, min: number) => {
    if (v === null || v < min) fails.push(`${name} ${v === null ? 'n/a' : v.toFixed(2)} < ${min}`);
  };
  if (s.realCases < g.minCases) fails.push(`only ${s.realCases} cases < ${g.minCases}`);
  atLeast('answerRate', s.answerRate, g.answerRate);
  atLeast('citationValidity', s.citationValidity, g.citationValidity);
  atLeast('meanFaithfulness', s.meanFaithfulness, g.meanFaithfulness);
  atLeast('minFaithfulness', s.minFaithfulness, g.minFaithfulness);
  if (g.unknownMachineAbstains && !s.unknownMachineAbstains) fails.push('an unknown machine got an answer instead of an abstention');
  return fails;
}
