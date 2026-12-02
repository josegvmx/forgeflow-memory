import { describe, it, expect } from 'vitest';
import { messageText, jsonFromText } from '../src/lib/messageText.js';

describe('messageText', () => {
  it('reads text blocks wherever they are, skipping reasoning and other blocks', () => {
    expect(messageText({ content: [{ type: 'thinking' }, { type: 'text', text: 'a' }, { type: 'text', text: 'b' }] })).toBe('a\nb');
  });

  it('throws naming the block types and stop reason when there is no text', () => {
    expect(() => messageText({ content: [{ type: 'thinking' }], stop_reason: 'max_tokens' }, 'judge'))
      .toThrow('No text in the judge reply (blocks: thinking; stop_reason: max_tokens)');
  });
});

describe('jsonFromText', () => {
  it('strips code fences', () => {
    expect(JSON.parse(jsonFromText('```json\n{"a":1}\n```'))).toEqual({ a: 1 });
  });

  it('keeps the outermost object when prose surrounds it', () => {
    expect(JSON.parse(jsonFromText('Verdict:\n{"faithful": true, "v": {"x": 1}}\nDone.'))).toEqual({ faithful: true, v: { x: 1 } });
  });

  it('leaves text without an object alone (the caller reports invalid JSON)', () => {
    expect(jsonFromText('no json here')).toBe('no json here');
  });
});
