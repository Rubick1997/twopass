import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import banking77 from '../tasks/banking77.task.ts';
import { AnswerCache } from '../src/distill/cache.ts';
import { LabelBudgetError } from '../src/distill/label.ts';
import { LATENCY_SOURCE, probeLatency, WARMUP_SOURCE, type SyncCaller } from '../src/distill/latency.ts';

const rows = [
  { id: 'test-00001', text: 'Where is my card?', label: 'card_arrival' },
  { id: 'test-00002', text: 'Top up failed', label: 'top_up_failed' },
];
const warmup = { id: 'test-00000', text: 'Hello', label: 'card_arrival' };

function fake() {
  const calls: string[] = [];
  let t = 0;
  const call: SyncCaller = async (_model, req) => {
    calls.push(req.custom_id);
    t += req.custom_id.startsWith('test-00000') ? 900 : 300 + 100 * calls.length;
    return { custom_id: req.custom_id, ok: true, text: '{"label":"card_arrival"}', inputTokens: 1968, outputTokens: 12, buckets: { uncachedInput: 27, cacheRead: 1941, cacheWrite: 0, output: 12, reasoning: 0 } };
  };
  let now = 0;
  // The clock jumps by what the call "took": read before and after each call.
  const clock = () => (now = t);
  return { call, calls, clock };
}

describe('probeLatency', () => {
  it('times each call, keeps the warm-up out of the stats, and caches every answer with its latency', async () => {
    const cache = new AnswerCache(join(mkdtempSync(join(tmpdir(), 'lat-')), 'latency-a.jsonl'));
    const f = fake();
    const res = await probeLatency({ task: banking77, model: 'claude-haiku-5-5', rows, warmup, cache, call: f.call, maxUsd: 0.05, clock: f.clock });
    expect(f.calls).toEqual(['test-00000-r1', 'test-00001-r1', 'test-00002-r1']);
    expect(res.latencies).toEqual([500, 600]);
    const a = cache.getAnswer('claude-haiku-5-5', res.promptHash, 'test-00001');
    expect(a).toMatchObject({ latencyMs: 500, source: LATENCY_SOURCE, provider: 'anthropic', label: 'card_arrival', split: 'test' });
    expect(cache.getAnswer('claude-haiku-5-5', res.promptHash, 'test-00000').source).toBe(WARMUP_SOURCE);
    // List price: 27 × 1e-7 + 1941 × 1e-8 + 12 × 5e-7
    expect(a.costUsd).toBeCloseTo(27e-7 + 1941e-8 + 12 * 5e-7, 12);
  });

  it('does not call again for rows already timed', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'lat-')), 'latency-a.jsonl');
    await probeLatency({ task: banking77, model: 'claude-haiku-5-5', rows, warmup, cache: new AnswerCache(path), call: fake().call, maxUsd: 0.05 });
    const again = fake();
    await probeLatency({ task: banking77, model: 'claude-haiku-5-5', rows, warmup, cache: new AnswerCache(path), call: again.call, maxUsd: 0.05 });
    expect(again.calls).toEqual(['test-00000-r1']);
  });

  it('refuses to start above the cap', async () => {
    const f = fake();
    const cache = new AnswerCache(join(mkdtempSync(join(tmpdir(), 'lat-')), 'latency-a.jsonl'));
    await expect(probeLatency({ task: banking77, model: 'claude-haiku-5-5', rows, warmup, cache, call: f.call, maxUsd: 0.00001 })).rejects.toBeInstanceOf(LabelBudgetError);
    expect(f.calls).toEqual([]);
  });
});
