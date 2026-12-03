// Types for public/benchmark.js (used by tests/benchmark.test.ts).
export interface Condition { breakdown_rate: number | null; flags: Record<string, string>; n: number; seeds: number; providers: string[] }
export interface GroupLike { provider: string; model: string | null; seeds: number; [k: string]: unknown }
export interface RunLike { provider: string; model: string | null; seed: number | null; units: number; [k: string]: unknown }
export interface Paired { seeds: number; meanDelta: number; min: number; max: number; better: number; worse: number; same: number; perSeed: { seed: number; delta: number }[] }
export interface CompareRow { key: string; group: GroupLike; paired: Paired | null; note: string | null }
export declare const MIN_SEEDS: number;
export declare function groupKey(provider: string, model: string | null): string;
export declare function isHeuristic(provider: string): boolean;
export declare function flagsLabel(flags: Record<string, string>): string;
export declare function flagsParam(flags: Record<string, string>): string;
export declare function conditionLabel(c: Condition): string;
export declare function conditionKey(c: Condition): string;
export declare function pickCondition(conditions: Condition[]): Condition | null;
export declare function pairBySeed(groupRuns: RunLike[], heuristicRuns: RunLike[]): Paired | null;
export declare function compareGroups(groups: GroupLike[], runs: RunLike[]): { baseline: GroupLike | null; rows: CompareRow[] };
export declare function safeReplayUrl(u: unknown): string | null;
export declare function mixLabel(byProduct: Record<string, number> | undefined): string;
export declare const fmt: { num(x: number | null, d?: number): string; pct(x: number | null, d?: number): string; usd(x: number | null): string; signed(x: number | null, d?: number): string };
