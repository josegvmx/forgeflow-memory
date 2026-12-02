// ============================================================
// Citations in agentic answers (R14 phase 4, step 3)
//
// An answer cites evidence as [event:<id>] (a stored reasoning event) or [run:<id>] (a benchmark run).
// The server only accepts an answer whose every citation names an id some tool returned in this
// request: a model can't cite what it never saw, and an invented id is caught, not shown.
// ============================================================

export type CitationKind = 'event' | 'run';
export interface Citation { kind: CitationKind; id: string }

/** Anything shaped like a citation, valid or not: [event:…] / [run:…] (case-insensitive kind). */
const CITATION_LIKE = /\[\s*(event|run)\s*:\s*([^\]\s]{0,100})\s*\]/gi;
/** Every opening of a citation, closed or not: a cut-off "[run:3591…" is caught, not skipped. */
const CITATION_OPENING = /\[\s*(event|run)\s*:\s*([^\]\s]{0,100})(\s*\])?/gi;

const key = (c: Citation) => `${c.kind}:${c.id}`;

/** Ids tools returned in one request, by kind. */
export class EvidenceSet {
  private readonly ids = new Set<string>();
  /** Text of each citable item, for the citation eval (debug only). */
  readonly text = new Map<string, string>();

  /** A run can come back alone and inside a group: each distinct text is kept. */
  add(kind: CitationKind, id: string, text?: string): void {
    const k = key({ kind, id: id.toLowerCase() });
    this.ids.add(k);
    if (text === undefined) return;
    const prev = this.text.get(k);
    if (prev === undefined) this.text.set(k, text);
    else if (!prev.split('\n').includes(text)) this.text.set(k, `${prev}\n${text}`);
  }

  has(c: Citation): boolean {
    return this.ids.has(key(c));
  }

  get size(): number {
    return this.ids.size;
  }
}

/** Every citation-shaped token in `text`, in order, de-duplicated. Ids are lower-cased (UUIDs). */
export function extractCitations(text: string): Citation[] {
  const seen = new Set<string>();
  const out: Citation[] = [];
  for (const m of text.matchAll(CITATION_LIKE)) {
    const c: Citation = { kind: m[1]!.toLowerCase() as CitationKind, id: m[2]!.toLowerCase() };
    if (!seen.has(key(c))) { seen.add(key(c)); out.push(c); }
  }
  return out;
}

/** Citations opened but never closed ("[run:3591…" at the end of a cut-off answer). */
export function danglingCitations(text: string): Citation[] {
  const out: Citation[] = [];
  for (const m of text.matchAll(CITATION_OPENING)) {
    if (!m[3]) out.push({ kind: m[1]!.toLowerCase() as CitationKind, id: m[2]!.toLowerCase() });
  }
  return out;
}

export interface CitationCheck {
  ok: boolean;
  cited: Citation[];
  /** Cited but never returned by a tool, malformed, or never closed. */
  unknown: Citation[];
  /** The unclosed ones among `unknown`. */
  dangling: Citation[];
}

/** An answer passes when it cites at least one item, every citation is in `evidence`, and none is left open. */
export function checkCitations(text: string, evidence: EvidenceSet): CitationCheck {
  const cited = extractCitations(text);
  const dangling = danglingCitations(text);
  const unknown = [...cited.filter(c => !evidence.has(c)), ...dangling];
  return { ok: cited.length > 0 && unknown.length === 0, cited, unknown, dangling };
}

/** "[event:ab12…]" for messages that name citations. */
export const formatCitation = (c: Citation) => `[${c.kind}:${c.id}]`;
