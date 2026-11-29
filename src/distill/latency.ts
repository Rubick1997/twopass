import type { BatchRequest, BatchResultLine } from '../batch/provider.ts';
import { priceUsage } from '../cost/price.ts';
import { bucketsFromAnthropic } from '../cost/usage.ts';
import { customId, replay } from '../ledger.ts';
import { writerBody } from '../pipeline.ts';
import { anthropicPrices, ANTHROPIC_PRICES_VERIFIED_AT } from '../prices-anthropic.ts';
import { parseWriterOutput, type TaskDefinition } from '../task.ts';
import type { AnswerCache, CachedAnswer } from './cache.ts';
import { LabelBudgetError, teacherTask, worstCaseUsd, type LabelRow } from './label.ts';
import { promptHash } from './prompt-hash.ts';

// Tier A's latency: synchronous calls, one at a time, so each time is what a single request waits. The first call
// is a warm-up (it writes the prompt cache) and is stored with `warmup` in its source, not counted by the bench.

export type SyncCaller = (model: string, req: BatchRequest) => Promise<BatchResultLine>;

export const LATENCY_SOURCE = 'sync latency probe';
export const WARMUP_SOURCE = 'sync latency probe (warm-up)';

export async function probeLatency(o: {
  task: TaskDefinition;
  model: string;
  rows: LabelRow[];
  warmup: LabelRow;
  cache: AnswerCache;
  call: SyncCaller;
  maxUsd: number;
  log?: (l: string) => void;
  clock?: () => number;
}): Promise<{ promptHash: string; latencies: number[]; spentUsd: number }> {
  const task = teacherTask(o.task, o.model);
  const hash = promptHash(task, o.model);
  const clock = o.clock ?? (() => performance.now());
  const price = anthropicPrices([o.model], 'sync')[o.model]!;
  const request = (r: LabelRow): BatchRequest => ({ custom_id: customId(r.id, 1), body: writerBody(task, { id: r.id, text: r.text }, 1, replay([]), r.id, 'normal') });
  const todo = o.rows.filter((r) => !o.cache.find(o.model, hash, r.id)?.latencyMs);
  const all = [o.warmup, ...todo];
  const worst = worstCaseUsd(all.map(request), price, task.writer.maxTokens);
  if (worst > o.maxUsd) throw new LabelBudgetError(worst, o.maxUsd, all.length);
  o.log?.(`${todo.length} synchronous calls to ${o.model} (+1 warm-up), worst case $${worst.toFixed(3)}, cap $${o.maxUsd}`);

  const latencies: number[] = [];
  let spentUsd = 0;
  for (const [i, r] of all.entries()) {
    const t0 = clock();
    const line = await o.call(o.model, request(r));
    const latencyMs = clock() - t0;
    const buckets = line.buckets ?? (line.usage ? bucketsFromAnthropic(line.usage) : undefined);
    const costUsd = buckets ? priceUsage(buckets, price, task.writer.cacheSystem === '1h' ? '1h' : '5m') : 0;
    const parsed = line.ok && line.text !== undefined ? parseWriterOutput(task, line.text) : undefined;
    const answer: CachedAnswer = {
      t: 'answer',
      model: o.model,
      promptHash: hash,
      rowId: r.id,
      ok: line.ok,
      label: parsed?.ok ? parsed.value : null,
      ...(line.text !== undefined ? { text: line.text } : {}),
      ...(line.error !== undefined ? { error: line.error } : {}),
      provider: 'anthropic',
      ...(line.servedModel ? { servedModel: line.servedModel } : {}),
      ...(line.usage !== undefined ? { usage: line.usage } : {}),
      ...(buckets ? { buckets } : {}),
      costUsd,
      priceSource: `Anthropic list prices pinned ${ANTHROPIC_PRICES_VERIFIED_AT} (sync)`,
      source: i === 0 ? WARMUP_SOURCE : LATENCY_SOURCE,
      split: 'test',
      latencyMs,
      at: new Date().toISOString(),
    };
    // The warm-up row is not a test row in the stats; it is kept only as a record of what was paid.
    o.cache.append(answer);
    spentUsd += costUsd;
    if (i > 0) latencies.push(latencyMs);
  }
  return { promptHash: hash, latencies, spentUsd };
}
