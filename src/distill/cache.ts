import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { UsageBuckets } from '../cost/usage.ts';
import { repairTornTail } from '../ledger.ts';

// The answer cache: every paid LLM answer the distill work uses, one JSON line each, append-only.
// Key: (model, promptHash, rowId). The model is the Anthropic ID; the provider that served it is a field.
// Batches are recorded when submitted, before anyone waits on them, so a crash never pays for the same rows twice.
// No network code here.

export interface CachedAnswer {
  t: 'answer';
  model: string;
  promptHash: string;
  rowId: string;
  /** The call returned an answer (it may still fail to parse: then `label` is null). */
  ok: boolean;
  /** The parsed label, or null when the answer was missing or out of schema. */
  label: string | null;
  text?: string;
  error?: string;
  provider: 'anthropic' | 'openrouter';
  servedModel?: string;
  /** The batch that produced it (paid writer answers). */
  batchId?: string;
  /** Where a converted answer came from (e.g. `runs/<runId>/ledger.jsonl`). */
  source?: string;
  /** `test` or `calibration` for converted answers; distill rows have none. */
  split?: 'test' | 'calibration';
  /** Decision models: the probability of every option. */
  probabilities?: Record<string, number>;
  /** The probability of the chosen label (decision models), when known. */
  confidence?: number;
  /** Wall-clock time of a synchronous call. */
  latencyMs?: number;
  /** Raw usage exactly as the provider returned it. */
  usage?: unknown;
  buckets?: UsageBuckets;
  /** Computed from the buckets at the prices in `priceSource`. */
  costUsd: number;
  priceSource: string;
  at: string;
}

export interface BatchSubmitted {
  t: 'batch_submitted';
  batchId: string;
  model: string;
  promptHash: string;
  provider: 'anthropic' | 'openrouter';
  /** In the same order as the batch's custom IDs. */
  rowIds: string[];
  at: string;
}

export interface BatchFinished {
  t: 'batch_finished';
  batchId: string;
  status: string;
  answers: number;
  /** Sum of the per-row computed costs (Anthropic batches report no batch-level cost). */
  costUsd: number;
  at: string;
}

export type CacheEvent = CachedAnswer | BatchSubmitted | BatchFinished;

export class CacheMiss extends Error {
  constructor(model: string, promptHash: string, rowId: string, path: string) {
    super(`No cached answer for ${rowId} (${model}, promptHash ${promptHash.slice(0, 12)}…) in ${path}. Benchmarks never pay for a missing answer: build the cache first.`);
    this.name = 'CacheMiss';
  }
}

const key = (model: string, promptHash: string, rowId: string) => `${model}\u0000${promptHash}\u0000${rowId}`;

export class AnswerCache {
  readonly path: string;
  private readonly answers = new Map<string, CachedAnswer>();
  private readonly submitted = new Map<string, BatchSubmitted>();
  private readonly finished = new Set<string>();

  constructor(path: string) {
    this.path = path;
    if (!existsSync(path)) return;
    const lines = readFileSync(path, 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (!line.trim()) return;
      let e: CacheEvent;
      try {
        e = JSON.parse(line) as CacheEvent;
      } catch (err) {
        // A torn last line (a crash mid-append) is skipped and repaired before the next append; anywhere else it is corruption.
        if (i === lines.length - 1 || lines.slice(i + 1).every((l) => !l.trim())) return;
        throw new Error(`${path}: line ${i + 1} is not JSON (${String(err)})`);
      }
      this.apply(e);
    });
  }

  private apply(e: CacheEvent): void {
    if (e.t === 'answer') {
      const k = key(e.model, e.promptHash, e.rowId);
      // A good answer is never replaced by a later failure.
      if (e.ok || !this.answers.get(k)?.ok) this.answers.set(k, e);
    } else if (e.t === 'batch_submitted') this.submitted.set(e.batchId, e);
    else if (e.t === 'batch_finished') this.finished.add(e.batchId);
  }

  append(e: CacheEvent): void {
    mkdirSync(dirname(this.path), { recursive: true });
    if (existsSync(this.path)) repairTornTail(this.path);
    appendFileSync(this.path, JSON.stringify(e) + '\n');
    this.apply(e);
  }

  /** The cached answer, or undefined. Use `getAnswer` where a miss is an error. */
  find(model: string, promptHash: string, rowId: string): CachedAnswer | undefined {
    return this.answers.get(key(model, promptHash, rowId));
  }

  getAnswer(model: string, promptHash: string, rowId: string): CachedAnswer {
    const a = this.find(model, promptHash, rowId);
    if (!a) throw new CacheMiss(model, promptHash, rowId, this.path);
    return a;
  }

  /** Batches submitted for this model and prompt that have no `batch_finished` yet. */
  openBatches(model: string, promptHash: string): BatchSubmitted[] {
    return [...this.submitted.values()].filter((b) => b.model === model && b.promptHash === promptHash && !this.finished.has(b.batchId));
  }

  /** Every answer for this model and prompt. */
  answersFor(model: string, promptHash: string): CachedAnswer[] {
    return [...this.answers.values()].filter((a) => a.model === model && a.promptHash === promptHash);
  }
}
