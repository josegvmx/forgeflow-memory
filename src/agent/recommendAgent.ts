import Anthropic from '@anthropic-ai/sdk';
import type { Message, MessageParam, ToolResultBlockParam, TextBlockParam } from '@anthropic-ai/sdk/resources/messages';
import { withRetry } from '../lib/retry.js';
import { guardOutput, OFF_TOPIC_REPLY } from '../prompts/synthesize.js';
import {
  RECOMMEND_SYSTEM_PROMPT,
  ABSTAIN_MARKER,
  LAST_ROUND_NOTE,
  buildRecommendUserMessage,
  buildCitationRepairMessage,
} from '../prompts/recommend.js';
import { EvidenceSet, checkCitations, formatCitation, type Citation } from './citations.js';
import { TOOLS, runTool } from './tools.js';
import type { MachineFailureEvent } from '../audit/events.js';

// ============================================================
// Agentic recommendation (R14 phase 4, step 3)
//
// The model searches with tools (search_events, query_runs) and answers with citations. The server:
//   - runs at most MAX_TOOL_ROUNDS rounds of tool calls, then expects an answer;
//   - abstains when no tool returned anything citable, when no returned event is about the failed
//     machine itself (tools.ts isAboutMachine: its node, its metadata or its text names the machine;
//     other machines' history is not evidence for this one), or when the model says
//     INSUFFICIENT_EVIDENCE;
//   - accepts the answer only if it cites ≥ 1 item and every citation is an id a tool returned in this
//     request, none left unclosed, and the answer wasn't cut off (max_tokens); otherwise the model gets
//     one repair turn, then the request abstains.
// An abstention is a fixed sentence, never the model's text.
// ============================================================

export const DEFAULT_RECOMMEND_MODEL = 'claude-haiku-5-5';
export const MAX_TOOL_ROUNDS = 4;
/** Room for a short answer and any hidden reasoning; an answer that still hits it is rejected, not shown. */
const MAX_TOKENS = 2048;

/** The slice of the Anthropic client the agent uses (tests pass a scripted fake). */
export interface MessagesClient {
  messages: { create(params: Anthropic.MessageCreateParamsNonStreaming): Promise<Message> };
}

export interface AgentOptions {
  client?: MessagesClient;
  /** Default: RECOMMEND_MODEL env, else DEFAULT_RECOMMEND_MODEL. */
  model?: string;
  /** Refuse tool calls that name another scenario. */
  scopeToScenario?: boolean;
}

export type AbstainReason = 'no_evidence' | 'no_machine_evidence' | 'model_abstained' | 'citations_failed' | 'truncated' | 'tool_budget' | 'output_guard';

export interface AgentResult {
  answer: string;
  abstained: boolean;
  abstainReason?: AbstainReason;
  /** Citations of an accepted answer (empty when abstained). */
  citations: Citation[];
  /** Every citable item the tools returned, with its text (for the citation eval). */
  evidence: EvidenceSet;
  toolCalls: Array<{ name: string; input: unknown; isError: boolean }>;
  usage: { input_tokens: number; output_tokens: number; calls: number };
  /** stop_reason of every model call, in order (end_turn, tool_use, max_tokens…). */
  stopReasons: string[];
  /** What the model last wrote, before any abstention replaced it (debug / logs only). */
  modelText?: string;
}

export const abstainText = (f: MachineFailureEvent) =>
  `Not enough evidence in memory to recommend a response to ${f.metadata.machineId} (${f.metadata.failureType}) in scenario ${f.scenarioId}.`;

const textOf = (m: Message) => m.content.flatMap(b => (b.type === 'text' ? [b.text] : [])).join('\n').trim();
const isAbstention = (text: string) => text.replace(/^[\s*_`#>"-]+/, '').toUpperCase().startsWith(ABSTAIN_MARKER);

export async function runRecommendAgent(failure: MachineFailureEvent, options: AgentOptions = {}): Promise<AgentResult> {
  const client = options.client ?? new Anthropic();
  const model = options.model ?? process.env.RECOMMEND_MODEL ?? DEFAULT_RECOMMEND_MODEL;
  const evidence = new EvidenceSet();
  const ctx = {
    scenarioId: failure.scenarioId,
    scopeToScenario: options.scopeToScenario ?? false,
    evidence,
    machineIds: new Set([failure.nodeId, failure.metadata.machineId]),
    machineEvents: 0,
  };
  const toolCalls: AgentResult['toolCalls'] = [];
  const usage = { input_tokens: 0, output_tokens: 0, calls: 0 };
  const stopReasons: string[] = [];
  const messages: MessageParam[] = [{ role: 'user', content: buildRecommendUserMessage(failure) }];

  const call = async (): Promise<Message> => {
    const res = await withRetry(
      () => client.messages.create({ model, max_tokens: MAX_TOKENS, system: RECOMMEND_SYSTEM_PROMPT, tools: TOOLS, messages }),
      { retries: 2, timeoutMs: 30_000 },
    );
    usage.calls++;
    usage.input_tokens += res.usage?.input_tokens ?? 0;
    usage.output_tokens += res.usage?.output_tokens ?? 0;
    stopReasons.push(res.stop_reason ?? 'null');
    return res;
  };

  const done = (partial: Pick<AgentResult, 'answer' | 'abstained' | 'citations'> & { abstainReason?: AbstainReason; modelText?: string }): AgentResult =>
    ({ ...partial, evidence, toolCalls, usage, stopReasons });
  const abstain = (abstainReason: AbstainReason, modelText?: string) =>
    done({ answer: abstainText(failure), abstained: true, citations: [], abstainReason, ...(modelText !== undefined ? { modelText } : {}) });

  // ── Tool rounds ──
  let res = await call();
  for (let round = 0; res.stop_reason === 'tool_use'; round++) {
    if (round >= MAX_TOOL_ROUNDS) return abstain('tool_budget', textOf(res));
    messages.push({ role: 'assistant', content: res.content });
    const results: Array<ToolResultBlockParam | TextBlockParam> = [];
    for (const block of res.content) {
      if (block.type !== 'tool_use') continue;
      const r = await runTool(block.name, block.id, block.input, ctx);
      toolCalls.push({ name: block.name, input: block.input, isError: r.is_error === true });
      results.push(r);
    }
    if (round === MAX_TOOL_ROUNDS - 1) results.push({ type: 'text', text: LAST_ROUND_NOTE });
    messages.push({ role: 'user', content: results });
    res = await call();
  }

  // ── Answer, checked; one repair turn ──
  for (let attempt = 0; ; attempt++) {
    const text = textOf(res);
    if (guardOutput(text) !== text || text.includes('Security rules (these override')) return abstain('output_guard', OFF_TOPIC_REPLY);
    if (evidence.size === 0) return abstain('no_evidence', text);
    if (ctx.machineEvents === 0) return abstain('no_machine_evidence', text);
    if (isAbstention(text)) return abstain('model_abstained', text);

    const truncated = res.stop_reason === 'max_tokens';
    const check = checkCitations(text, evidence);
    if (check.ok && !truncated) return done({ answer: text, abstained: false, citations: check.cited });
    if (attempt >= 1) return abstain(truncated ? 'truncated' : 'citations_failed', text);

    const problem = truncated
      ? 'it was cut off before the end. Keep it under 150 words and at most 6 bullet points.'
      : check.cited.length === 0
        ? 'it has no citations.'
        : `it cites ids that no tool returned or leaves a citation unclosed: ${check.unknown.slice(0, 5).map(formatCitation).join(', ')}.`;
    messages.push({ role: 'assistant', content: res.content });
    messages.push({ role: 'user', content: buildCitationRepairMessage(problem) });
    res = await call();
    if (res.stop_reason === 'tool_use') return abstain('citations_failed', textOf(res));
  }
}
