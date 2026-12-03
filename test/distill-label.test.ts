import { appendFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import banking77 from '../tasks/banking77.task.ts';
import type { BatchHandle, BatchProvider, BatchRequest, BatchStatus } from '../src/batch/provider.ts';
import { AnswerCache, CacheMiss } from '../src/distill/cache.ts';
import { LabelBudgetError, labelRows, type LabelRow } from '../src/distill/label.ts';
import { labelReport } from '../src/distill/label-report.ts';
import { promptHash } from '../src/distill/prompt-hash.ts';

const rows: LabelRow[] = [
  { id: 'train-00001', text: 'My card has not arrived', label: 'card_arrival' },
  { id: 'train-00002', text: 'How do I top up?', label: 'top_up_failed' },
  { id: 'train-00003', text: 'I lost my phone', label: 'lost_or_stolen_phone' },
];
const answerFor: Record<string, string> = { 'train-00001': 'card_arrival', 'train-00002': 'automatic_top_up', 'train-00003': 'lost_or_stolen_phone' };

/** A provider that answers every row; `failWait` makes the first wait throw (a crash while waiting). */
function fakeProvider(o: { failWait?: boolean; onWait?: () => void } = {}) {
  const calls = { submit: [] as Array<{ model: string; requests: BatchRequest[] }>, wait: [] as string[] };
  let batches = 0;
  let failWait = o.failWait ?? false;
  const submitted = new Map<string, BatchRequest[]>();
  const provider: BatchProvider = {
    async submit(model, requests, onSubmitted) {
      calls.submit.push({ model, requests });
      const h: BatchHandle = { id: `msgbatch_${++batches}`, customIds: requests.map((r) => r.custom_id) };
      submitted.set(h.id, requests);
      onSubmitted(h);
      return [h];
    },
    async poll() {
      throw new Error('not used');
    },
    async waitForTerminal(id): Promise<BatchStatus> {
      calls.wait.push(id);
      o.onWait?.();
      if (failWait) {
        failWait = false;
        throw new Error('process killed');
      }
      const results = submitted.get(id)!.map((r) => {
        const rowId = r.custom_id.replace(/-r1$/, '');
        return {
          custom_id: r.custom_id,
          ok: true,
          text: JSON.stringify({ label: answerFor[rowId] }),
          inputTokens: 1968,
          outputTokens: 16,
          buckets: { uncachedInput: 27, cacheRead: 1941, cacheWrite: 0, output: 16, reasoning: 0 },
        };
      });
      return { id, status: 'completed', terminal: true, costUsd: null, results, undecodable: 0 };
    },
  };
  // A resumed process gets a new provider object for a batch it never submitted itself; it must still be able to wait on it.
  const forget = () => submitted.clear();
  const remember = (id: string, reqs: BatchRequest[]) => submitted.set(id, reqs);
  return { provider, calls, forget, remember, submitted };
}

const tmpCache = () => join(mkdtempSync(join(tmpdir(), 'distill-')), 'answers.jsonl');

describe('labelRows', () => {
  it('labels every row once, records the batch before waiting, and prices from the buckets', async () => {
    const path = tmpCache();
    let seenBeforeWait = '';
    const f = fakeProvider({ onWait: () => (seenBeforeWait = readFileSync(path, 'utf8')) });
    const cache = new AnswerCache(path);
    const res = await labelRows({ task: banking77, model: 'claude-haiku-5-5', rows, cache, provider: f.provider, maxUsd: 1 });

    expect(seenBeforeWait).toContain('"t":"batch_submitted"');
    expect(res.submitted).toBe(3);
    expect([...res.answers.values()].map((a) => a.label)).toEqual(['card_arrival', 'automatic_top_up', 'lost_or_stolen_phone']);
    expect(res.answers.get('train-00001')!.provider).toBe('anthropic');
    // Batch prices: 27 × 5e-8 + 1941 × 5e-9 + 16 × 2.5e-7
    expect(res.answers.get('train-00001')!.costUsd).toBeCloseTo(27 * 5e-8 + 1941 * 5e-9 + 16 * 2.5e-7, 12);
    expect(res.spentUsd).toBeCloseTo(3 * (27 * 5e-8 + 1941 * 5e-9 + 16 * 2.5e-7), 12);

    // The request is the part 1 writer request.
    const body = f.calls.submit[0]!.requests[0]!.body as { messages: Array<{ role: string; content: unknown }>; max_tokens: number; reasoning: unknown };
    expect(body.messages.at(-1)).toEqual({ role: 'user', content: 'Message: My card has not arrived' });
    expect(body.max_tokens).toBe(60);
    expect(body.reasoning).toEqual({ enabled: false });
  });

  it('never sends a cached row again, even from a fresh process', async () => {
    const path = tmpCache();
    await labelRows({ task: banking77, model: 'claude-haiku-5-5', rows, cache: new AnswerCache(path), provider: fakeProvider().provider, maxUsd: 1 });
    const again = fakeProvider();
    const res = await labelRows({ task: banking77, model: 'claude-haiku-5-5', rows, cache: new AnswerCache(path), provider: again.provider, maxUsd: 1 });
    expect(again.calls.submit).toEqual([]);
    expect(res.submitted).toBe(0);
    expect(res.answers.size).toBe(3);
  });

  it('after a crash while waiting, waits for the recorded batch instead of submitting again', async () => {
    const path = tmpCache();
    const first = fakeProvider({ failWait: true });
    await expect(labelRows({ task: banking77, model: 'claude-haiku-5-5', rows, cache: new AnswerCache(path), provider: first.provider, maxUsd: 1 })).rejects.toThrow(
      /process killed/,
    );
    const second = fakeProvider();
    second.remember('msgbatch_1', first.submitted.get('msgbatch_1')!);
    const res = await labelRows({ task: banking77, model: 'claude-haiku-5-5', rows, cache: new AnswerCache(path), provider: second.provider, maxUsd: 1 });
    expect(second.calls.submit).toEqual([]);
    expect(second.calls.wait).toEqual(['msgbatch_1']);
    expect(res.answers.size).toBe(3);
  });

  it('refuses to submit when the worst case is above the cap', async () => {
    const f = fakeProvider();
    await expect(labelRows({ task: banking77, model: 'claude-haiku-5-5', rows, cache: new AnswerCache(tmpCache()), provider: f.provider, maxUsd: 0.0001 })).rejects.toBeInstanceOf(
      LabelBudgetError,
    );
    expect(f.calls.submit).toEqual([]);
  });

  it('gives Sonnet the escalation settings, a different promptHash and its own cache entries', async () => {
    const path = tmpCache();
    const f = fakeProvider();
    const res = await labelRows({ task: banking77, model: 'claude-sonnet-5-5', rows, cache: new AnswerCache(path), provider: f.provider, maxUsd: 1 });
    const body = f.calls.submit[0]!.requests[0]!.body as { max_tokens: number; reasoning: unknown; messages: Array<{ content: unknown }> };
    expect(body.max_tokens).toBe(1024);
    expect(body.reasoning).toEqual({ effort: 'minimal' });
    expect(body.messages.at(-1)!.content).toBe('Message: My card has not arrived');
    expect(res.promptHash).not.toBe(promptHash(banking77, 'claude-haiku-5-5'));
    expect(() => new AnswerCache(path).getAnswer('claude-haiku-5-5', promptHash(banking77, 'claude-haiku-5-5'), 'train-00001')).toThrow(CacheMiss);
  });

  it('refuses an OpenRouter model ID', async () => {
    await expect(
      labelRows({ task: banking77, model: 'anthropic/claude-haiku-5.5:batch', rows, cache: new AnswerCache(tmpCache()), provider: fakeProvider().provider, maxUsd: 1 }),
    ).rejects.toThrow(/Anthropic ID \(claude-haiku-5-5\)/);
  });
});

describe('AnswerCache', () => {
  it('throws CacheMiss on a miss and never touches the network', () => {
    const cache = new AnswerCache(tmpCache());
    expect(() => cache.getAnswer('claude-haiku-5-5', 'abc', 'train-1')).toThrow(CacheMiss);
  });

  it('skips a torn last line and repairs it before the next append', async () => {
    const path = tmpCache();
    await labelRows({ task: banking77, model: 'claude-haiku-5-5', rows, cache: new AnswerCache(path), provider: fakeProvider().provider, maxUsd: 1 });
    appendFileSync(path, '{"t":"answer","mod');
    const cache = new AnswerCache(path);
    expect(cache.getAnswer('claude-haiku-5-5', promptHash(banking77, 'claude-haiku-5-5'), 'train-00002').label).toBe('automatic_top_up');
    cache.append({ t: 'batch_finished', batchId: 'x', status: 'completed', answers: 0, costUsd: 0, at: 'now' });
    expect(() => new AnswerCache(path)).not.toThrow();
  });

  it('keeps a good answer when a later failure for the same row arrives', () => {
    const cache = new AnswerCache(tmpCache());
    const base = { t: 'answer' as const, model: 'm', promptHash: 'h', rowId: 'r', provider: 'anthropic' as const, batchId: 'b', costUsd: 0, priceSource: 's', at: 'now' };
    cache.append({ ...base, ok: true, label: 'card_arrival' });
    cache.append({ ...base, ok: false, label: null, error: 'expired' });
    expect(cache.getAnswer('m', 'h', 'r').label).toBe('card_arrival');
  });
});

describe('labelReport', () => {
  it('scores accuracy, macro-F1, the worst intents and unusable answers', async () => {
    const res = await labelRows({ task: banking77, model: 'claude-haiku-5-5', rows, cache: new AnswerCache(tmpCache()), provider: fakeProvider().provider, maxUsd: 1 });
    const r = labelReport(rows, res.answers, 2);
    expect(r.accuracy).toBeCloseTo(2 / 3);
    // card_arrival 1, lost_or_stolen_phone 1, top_up_failed 0 (never predicted, recall 0).
    expect(r.macroF1).toBeCloseTo(2 / 3);
    expect(r.worst[0]).toMatchObject({ intent: 'top_up_failed', accuracy: 0, n: 1 });
    expect(r.failed).toBe(0);
    expect(r.outOfSchema).toBe(0);
    expect(r.outputTokens).toEqual({ mean: 16, p95: 16, max: 16 });
    expect(r.cacheReadShare).toBeCloseTo(1941 / 1968);
  });
});
