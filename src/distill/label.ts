import type { BatchProvider, BatchRequest, BatchStatus, WaitOptions } from '../batch/provider.ts';
import { toAnthropicId } from '../batch/route.ts';
import { priceUsage } from '../cost/price.ts';
import { bucketsFromAnthropic } from '../cost/usage.ts';
import { customId, replay } from '../ledger.ts';
import { writerBody } from '../pipeline.ts';
import { anthropicPrices, ANTHROPIC_PRICES_VERIFIED_AT } from '../prices-anthropic.ts';
import { parseWriterOutput, type TaskDefinition } from '../task.ts';
import type { AnswerCache, CachedAnswer } from './cache.ts';
import { promptHash, withWriterSettings } from './prompt-hash.ts';

// `distill label`: the task's round-1 writer prompt on every row, through Anthropic's Message Batches API, writer
// only (no checker). Answers go to the answer cache; rows already there are never sent again.

export interface LabelRow {
  id: string;
  text: string;
  label: string;
}

/**
 * The writer settings a teacher gets. The task's own writer keeps the task's settings; the task's escalation model
 * (Sonnet 5.5, which cannot turn reasoning off) gets the escalation settings, prompt unchanged.
 */
export function teacherTask(task: TaskDefinition, model: string): TaskDefinition {
  const esc = task.writer.escalation;
  if (esc && toAnthropicId(model) === toAnthropicId(task.models.escalation)) {
    return withWriterSettings(task, {
      ...(esc.maxTokens !== undefined ? { maxTokens: esc.maxTokens } : {}),
      ...(esc.reasoning !== undefined ? { reasoning: esc.reasoning } : {}),
    });
  }
  return task;
}

/**
 * Worst case for the budget check: every row uncached and using all of max_tokens. Prompt tokens are taken as
 * characters / 2, which overestimates (part 1's Haiku request: ~4,000 characters, 1,968 tokens).
 */
export function worstCaseUsd(requests: BatchRequest[], price: { inputPerToken: number; outputPerToken: number }, maxTokens: number): number {
  return requests.reduce((s, r) => s + (JSON.stringify(r.body).length / 2) * price.inputPerToken + maxTokens * price.outputPerToken, 0);
}

export class LabelBudgetError extends Error {
  constructor(worst: number, maxUsd: number, rows: number) {
    super(`Worst case for ${rows} rows is $${worst.toFixed(2)} (every row uncached, all of max_tokens), above --max-usd ${maxUsd}. Nothing was submitted.`);
    this.name = 'LabelBudgetError';
  }
}

export interface LabelOptions {
  task: TaskDefinition;
  /** Anthropic model ID (Anthropic direct). */
  model: string;
  rows: LabelRow[];
  cache: AnswerCache;
  provider: BatchProvider;
  maxUsd: number;
  wait?: WaitOptions;
  log?: (line: string) => void;
  now?: () => Date;
}

export interface LabelResult {
  promptHash: string;
  /** One answer per requested row that has one. */
  answers: Map<string, CachedAnswer>;
  /** Rows sent in this call (0 when everything was cached). */
  submitted: number;
  /** Computed cost of the answers collected in this call. */
  spentUsd: number;
}

export async function labelRows(o: LabelOptions): Promise<LabelResult> {
  const log = o.log ?? (() => {});
  const now = () => (o.now ? o.now() : new Date()).toISOString();
  const model = toAnthropicId(o.model);
  if (model !== o.model) throw new Error(`distill label calls Anthropic directly: name the model by its Anthropic ID (${model}), not ${o.model}`);
  const task = teacherTask(o.task, model);
  const hash = promptHash(task, model);
  const price = anthropicPrices([model], 'batch')[model]!;
  const ttl = task.writer.cacheSystem === '1h' ? '1h' : '5m';
  const priceSource = `Anthropic batch prices pinned ${ANTHROPIC_PRICES_VERIFIED_AT} (src/prices-anthropic.ts)`;
  const wanted = new Set(o.rows.map((r) => r.id));
  let spentUsd = 0;

  const collect = (status: BatchStatus, rowIds: string[]) => {
    const byCustomId = new Map(rowIds.map((id) => [customId(id, 1), id]));
    let cost = 0;
    let n = 0;
    for (const line of status.results) {
      const rowId = byCustomId.get(line.custom_id);
      if (!rowId) continue;
      const buckets = line.buckets ?? (line.usage ? bucketsFromAnthropic(line.usage) : undefined);
      const costUsd = buckets ? priceUsage(buckets, price, ttl) : 0;
      const parsed = line.ok && line.text !== undefined ? parseWriterOutput(task, line.text) : undefined;
      const answer: CachedAnswer = {
        t: 'answer',
        model,
        promptHash: hash,
        rowId,
        ok: line.ok,
        label: parsed?.ok ? parsed.value : null,
        ...(line.text !== undefined ? { text: line.text } : {}),
        ...(line.error !== undefined ? { error: line.error } : parsed && !parsed.ok ? { error: `out of schema: ${parsed.error}` } : {}),
        provider: 'anthropic',
        ...(line.servedModel ? { servedModel: line.servedModel } : {}),
        batchId: status.id,
        ...(line.usage !== undefined ? { usage: line.usage } : {}),
        ...(buckets ? { buckets } : {}),
        costUsd,
        priceSource,
        at: now(),
      };
      o.cache.append(answer);
      cost += costUsd;
      n++;
    }
    o.cache.append({ t: 'batch_finished', batchId: status.id, status: status.status, answers: n, costUsd: cost, at: now() });
    spentUsd += cost;
    log(`batch ${status.id} ${status.status}: ${n} answers, $${cost.toFixed(4)} computed`);
  };

  // 1. Batches already submitted for these rows (an earlier run that stopped while waiting): wait for them, don't resubmit.
  const open = o.cache.openBatches(model, hash).filter((b) => b.rowIds.some((id) => wanted.has(id)));
  for (const b of open) {
    log(`waiting for batch ${b.batchId} submitted earlier (${b.rowIds.length} rows)`);
    collect(await o.provider.waitForTerminal(b.batchId, o.wait), b.rowIds);
  }

  // 2. Rows with no good answer yet (a row whose earlier call failed is tried again).
  const todo = o.rows.filter((r) => !o.cache.find(model, hash, r.id)?.ok);
  let submitted = 0;
  if (todo.length) {
    const requests: BatchRequest[] = todo.map((r) => ({
      custom_id: customId(r.id, 1),
      body: writerBody(task, { [task.idColumn ?? 'id']: r.id, text: r.text }, 1, replay([]), r.id, 'normal'),
    }));
    const worst = worstCaseUsd(requests, price, task.writer.maxTokens);
    if (worst > o.maxUsd) throw new LabelBudgetError(worst, o.maxUsd, todo.length);
    log(`submitting ${todo.length} rows to ${model} (promptHash ${hash.slice(0, 12)}…, worst case $${worst.toFixed(2)}, cap $${o.maxUsd})`);
    const rowIdOf = new Map(todo.map((r) => [customId(r.id, 1), r.id]));
    const idsByBatch = new Map<string, string[]>();
    const handles = await o.provider.submit(model, requests, (h) => {
      const rowIds = h.customIds.map((c) => rowIdOf.get(c)!);
      idsByBatch.set(h.id, rowIds);
      o.cache.append({ t: 'batch_submitted', batchId: h.id, model, promptHash: hash, provider: 'anthropic', rowIds, at: now() });
      log(`submitted batch ${h.id} (${rowIds.length} rows)`);
    });
    submitted = todo.length;
    for (const h of handles) collect(await o.provider.waitForTerminal(h.id, o.wait), idsByBatch.get(h.id)!);
  }

  const answers = new Map<string, CachedAnswer>();
  for (const r of o.rows) {
    const a = o.cache.find(model, hash, r.id);
    if (a) answers.set(r.id, a);
  }
  return { promptHash: hash, answers, submitted, spentUsd };
}
