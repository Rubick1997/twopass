import { describe, expect, it } from 'vitest';
import banking77 from '../tasks/banking77.task.ts';
import { promptHash, stableJson, withWriterSettings, writerRequest } from '../src/distill/prompt-hash.ts';
import type { TaskDefinition } from '../src/task.ts';

const HAIKU = 'claude-haiku-5-5';
const base = promptHash(banking77, HAIKU);
const withWriter = (w: Partial<TaskDefinition['writer']>): TaskDefinition => ({ ...banking77, writer: { ...banking77.writer, ...w } });

describe('promptHash', () => {
  it('is stable for identical inputs and pinned for the part 1 writer', () => {
    expect(promptHash(banking77, HAIKU)).toBe(base);
    // Part 1's Haiku answers (OpenRouter, 2026-11-06) were made with this prompt. If this changes, the reused
    // tier A answers no longer match the writer: re-check before trusting the cache.
    expect(base).toBe('9dab3e1da608e5f53795d98b70188fda4bbd343eedc584125c4a38961ee1acec');
  });

  it('is the same for the OpenRouter and the Anthropic name of a model', () => {
    expect(promptHash(banking77, 'anthropic/claude-haiku-5.5:batch')).toBe(base);
    expect(promptHash(banking77, 'anthropic/claude-haiku-5.5')).toBe(base);
  });

  it('ignores prompt caching', () => {
    expect(promptHash(withWriter({ cacheSystem: undefined }), HAIKU)).toBe(base);
    expect(promptHash(withWriter({ cacheSystem: '5m' }), HAIKU)).toBe(base);
  });

  it('changes with the system prompt, the template, the labels, the model and the settings', () => {
    const changed = [
      promptHash(withWriter({ system: banking77.writer.system + ' ' }), HAIKU),
      promptHash(withWriter({ promptTemplate: 'Customer message: {{text}}' }), HAIKU),
      promptHash(
        withWriter({
          responseFormat: {
            type: 'json_schema',
            json_schema: { name: 'intent', strict: true, schema: { type: 'object', properties: { label: { type: 'string', enum: ['a', 'b'] } } } },
          },
        }),
        HAIKU,
      ),
      promptHash(banking77, 'claude-sonnet-5-5'),
      promptHash(withWriterSettings(banking77, { maxTokens: 61 }), HAIKU),
      promptHash(withWriterSettings(banking77, { reasoning: { effort: 'low' } }), HAIKU),
    ];
    expect(new Set([base, ...changed]).size).toBe(changed.length + 1);
  });

  it('does not depend on the row', () => {
    const a = writerRequest(banking77, HAIKU, { id: 'x', text: 'one' });
    const b = writerRequest(banking77, HAIKU, { id: 'y', text: 'two' });
    expect(a.messages).not.toEqual(b.messages);
    expect(promptHash(banking77, HAIKU)).toBe(base);
  });
});

describe('stableJson', () => {
  it('sorts keys at every level', () => {
    expect(stableJson({ b: 1, a: { d: [{ z: 1, y: 2 }], c: 2 } })).toBe(stableJson({ a: { c: 2, d: [{ y: 2, z: 1 }] }, b: 1 }));
  });
});
