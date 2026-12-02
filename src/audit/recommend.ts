import { queryMemory, type QueryStrategy } from '../retrieval/query.js';
import {
  getCachedRecommendation,
  setCachedRecommendation,
  type CacheKey,
} from '../store/recommendationCache.js';
import type { MachineFailureEvent } from './events.js';
import { runRecommendAgent, type AgentResult, type MessagesClient } from '../agent/recommendAgent.js';
import { extractCitations, type Citation } from '../agent/citations.js';

// ============================================================
// Recommendation System
// Given a current machine failure, looks at past similar failures and recommends a response.
//
//   anthropic (default)  agentic (R14 phase 4, step 3): the model searches with tools and cites
//                        [event:<id>] / [run:<id>]; the server checks every citation and abstains
//                        when the evidence is missing (src/agent/recommendAgent.ts).
//   ollama               one retrieval + one synthesis, no citations (the earlier behaviour).
//
// Cache layer: same (scenarioId, machineId, failureType, mode) in the same format returns
// immediately without re-embedding or calling the LLM. Abstentions are not cached.
// ============================================================

/** How answers are made now: the cache only serves answers in this format (schema.sql). */
export function recommendationFormat(): 'synthesis' | 'agentic-v1' {
  return (process.env.SYNTHESIS_PROVIDER ?? 'anthropic') === 'ollama' ? 'synthesis' : 'agentic-v1';
}

export interface RecommendationResult {
  recommendation: string;
  fromCache: boolean;
  /** Agentic only: true when the server declined for lack of (checkable) evidence. */
  abstained?: boolean;
  /** Agentic only: the evidence the answer cites, each checked against what the tools returned. */
  citations?: Citation[];
  /** Agentic, with options.debug only (the citation eval): never sent by the route. */
  debug?: Pick<AgentResult, 'abstainReason' | 'toolCalls' | 'usage' | 'modelText' | 'stopReasons'> & { evidence: Record<string, string> };
}

/**
 * Look up past failures similar to the current one and return
 * a recommendation string based on what worked before.
 *
 * Cache hit  → returns immediately, increments hit_count
 * Cache miss → runs RAG + synthesis, stores result in cache
 */
export async function getFailureRecommendation(
  failure: MachineFailureEvent,
  options?: {
    scopeToScenario?: boolean;
    /** Don't read the cache (the fresh answer is still stored). */
    skipCache?: boolean;
    /** Neither read nor write the cache (the citation eval: its answers never reach visitors). */
    noCache?: boolean;
    debug?: boolean;
    client?: MessagesClient;
  }
): Promise<RecommendationResult> {
  const format = recommendationFormat();
  const cacheKey: CacheKey = {
    scenarioId:  failure.scenarioId,
    machineId:   failure.metadata.machineId,
    failureType: failure.metadata.failureType,
    mode:        failure.mode,
    format,
  };

  // Cache lookup (skip if caller explicitly bypasses)
  if (!options?.skipCache && !options?.noCache) {
    const cached = await getCachedRecommendation(cacheKey);
    if (cached) {
      return format === 'agentic-v1'
        ? { recommendation: cached, fromCache: true, abstained: false, citations: extractCitations(cached) }
        : { recommendation: cached, fromCache: true };
    }
  }

  if (format === 'agentic-v1') {
    const r = await runRecommendAgent(failure, {
      scopeToScenario: options?.scopeToScenario ?? false,
      ...(options?.client ? { client: options.client } : {}),
    });
    // The model's own reason when it abstains: one line, capped, so the logs say why.
    const why = r.abstainReason === 'model_abstained' && r.modelText ? ` "${r.modelText.replace(/\s+/g, ' ').slice(0, 200)}"` : '';
    console.log(`[recommend] ${r.abstained ? `abstained (${r.abstainReason})${why}` : `answered, ${r.citations.length} citations`}; ` +
      `${r.toolCalls.length} tool calls, ${r.usage.calls} LLM calls (${r.stopReasons.join(' → ')}), ${r.usage.input_tokens}+${r.usage.output_tokens} tokens`);
    if (!r.abstained && !options?.noCache) await setCachedRecommendation(cacheKey, r.answer);
    return {
      recommendation: r.answer,
      fromCache: false,
      abstained: r.abstained,
      citations: r.citations,
      ...(options?.debug ? {
        debug: {
          ...(r.abstainReason ? { abstainReason: r.abstainReason } : {}),
          toolCalls: r.toolCalls,
          usage: r.usage,
          stopReasons: r.stopReasons,
          ...(r.modelText !== undefined ? { modelText: r.modelText } : {}),
          evidence: Object.fromEntries(r.evidence.text),
        },
      } : {}),
    };
  }

  // Cache miss — run full RAG pipeline
  const context = `
    Machine ${failure.metadata.machineId} failed.
    Failure type: ${failure.metadata.failureType}
    Capacity lost: ${failure.metadata.affectedCapacity}%
    Affected products: ${failure.metadata.affectedProducts.join(', ')}
    Mode: ${failure.mode}
    What routing adjustments worked best for similar failures in the past?
    Were there recovery strategies that minimised downtime cycles?
  `.trim();

  const result = await queryMemory({
    context,
    topK: 5,
    scenarioId: options?.scopeToScenario ? failure.scenarioId : undefined,
    eventTypeFilter: ['machine_failure', 'routing_adjustment', 'recovery'],
  });

  // Store in cache for next time
  await setCachedRecommendation(cacheKey, result.summary);

  return { recommendation: result.summary, fromCache: false };
}

/**
 * Compare heuristic vs AI mode recovery performance for a given scenario.
 * Useful for post-run analysis: "did AI outperform heuristic on this config?"
 */
export async function compareModesForScenario(scenarioId: string, strategy?: QueryStrategy): Promise<string> {
  const result = await queryMemory({
    context: `Compare heuristic vs AI mode routing and recovery performance for scenario ${scenarioId}. Which mode had lower downtime, better throughput, and faster decision latency?`,
    topK: 20,
    scenarioId,
    eventTypeFilter: ['recovery', 'routing_adjustment'],
    ...(strategy ? { strategy } : {}),
  });

  return result.summary;
}
