// ============================================================
// Text of a Messages API reply.
//
// A reply's first block isn't always text: models that reason before answering (and tool-using
// turns) put other blocks first. Reading content[0] then fails or returns nothing; read every text
// block instead, in order.
// ============================================================

interface ReplyLike {
  content: Array<{ type: string; text?: string }>;
  stop_reason?: string | null;
}

/** All text blocks of a reply, joined by newlines. Throws, naming the block types, when there are none. */
export function messageText(message: ReplyLike, what = 'model'): string {
  const texts = message.content.flatMap(b => (b.type === 'text' && typeof b.text === 'string' ? [b.text] : []));
  if (texts.length === 0) {
    const types = message.content.map(b => b.type).join(', ') || 'none';
    throw new Error(`No text in the ${what} reply (blocks: ${types}; stop_reason: ${message.stop_reason ?? 'unknown'})`);
  }
  return texts.join('\n').trim();
}

/** The JSON object in a reply: code fences stripped, then the outermost { … } if there is prose around it. */
export function jsonFromText(text: string): string {
  const unfenced = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  const start = unfenced.indexOf('{');
  const end = unfenced.lastIndexOf('}');
  return start >= 0 && end > start ? unfenced.slice(start, end + 1) : unfenced;
}
