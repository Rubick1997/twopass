import type { CachedAnswer } from './cache.ts';

// How good the LLM's labels are against gold. Pure.

export interface IntentScore {
  intent: string;
  n: number;
  /** Share of this intent's rows the LLM labelled correctly (recall). */
  accuracy: number;
  f1: number;
}

export interface LabelReport {
  rows: number;
  answered: number;
  /** Rows with no answer at all (call failed, refused, expired). */
  failed: number;
  /** Answers that did not parse into a valid label. */
  outOfSchema: number;
  accuracy: number;
  macroF1: number;
  worst: IntentScore[];
  outputTokens: { mean: number; p95: number; max: number };
  reasoningTokens: { mean: number; max: number };
  costUsd: number;
  cacheReadShare: number;
}

export function labelReport(rows: Array<{ id: string; label: string }>, answers: Map<string, CachedAnswer>, worstN = 5): LabelReport {
  const intents = [...new Set(rows.map((r) => r.label))].sort();
  const tp = new Map<string, number>();
  const predicted = new Map<string, number>();
  const gold = new Map<string, number>();
  let right = 0;
  let failed = 0;
  let outOfSchema = 0;
  const out: number[] = [];
  const reasoning: number[] = [];
  let cost = 0;
  let cacheRead = 0;
  let prompt = 0;
  for (const r of rows) {
    gold.set(r.label, (gold.get(r.label) ?? 0) + 1);
    const a = answers.get(r.id);
    if (!a || !a.ok) failed++;
    else if (a.label === null) outOfSchema++;
    if (a?.buckets) {
      out.push(a.buckets.output);
      reasoning.push(a.buckets.reasoning);
      cacheRead += a.buckets.cacheRead;
      prompt += a.buckets.uncachedInput + a.buckets.cacheRead + a.buckets.cacheWrite;
    }
    cost += a?.costUsd ?? 0;
    const p = a?.ok ? a.label : null;
    if (p) predicted.set(p, (predicted.get(p) ?? 0) + 1);
    if (p === r.label) {
      right++;
      tp.set(r.label, (tp.get(r.label) ?? 0) + 1);
    }
  }
  const scores: IntentScore[] = intents.map((intent) => {
    const t = tp.get(intent) ?? 0;
    const g = gold.get(intent) ?? 0;
    const pr = predicted.get(intent) ?? 0;
    const precision = pr ? t / pr : 0;
    const recall = g ? t / g : 0;
    return { intent, n: g, accuracy: recall, f1: precision + recall ? (2 * precision * recall) / (precision + recall) : 0 };
  });
  const sorted = [...out].sort((a, b) => a - b);
  const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
  return {
    rows: rows.length,
    answered: rows.length - failed,
    failed,
    outOfSchema,
    accuracy: rows.length ? right / rows.length : 0,
    macroF1: mean(scores.map((s) => s.f1)),
    worst: [...scores].sort((a, b) => a.accuracy - b.accuracy || a.intent.localeCompare(b.intent)).slice(0, worstN),
    outputTokens: { mean: mean(out), p95: sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? 0, max: sorted.at(-1) ?? 0 },
    reasoningTokens: { mean: mean(reasoning), max: Math.max(0, ...reasoning) },
    costUsd: cost,
    cacheReadShare: prompt ? cacheRead / prompt : 0,
  };
}

const pct = (x: number) => `${(100 * x).toFixed(1)}%`;

export function renderLabelReport(model: string, r: LabelReport): string {
  return [
    `${model}: ${r.rows} rows, ${r.answered} answered, ${r.failed} failed, ${r.outOfSchema} out of schema (${pct(r.rows ? (r.failed + r.outOfSchema) / r.rows : 0)} unusable)`,
    `  accuracy vs gold ${pct(r.accuracy)}, macro-F1 ${r.macroF1.toFixed(3)}`,
    `  worst intents: ${r.worst.map((w) => `${w.intent} ${pct(w.accuracy)} (n=${w.n})`).join('; ')}`,
    `  output tokens mean ${r.outputTokens.mean.toFixed(1)}, p95 ${r.outputTokens.p95}, max ${r.outputTokens.max}; reasoning mean ${r.reasoningTokens.mean.toFixed(1)}, max ${r.reasoningTokens.max}`,
    `  computed cost $${r.costUsd.toFixed(4)} (${pct(r.cacheReadShare)} of prompt tokens read from cache)`,
  ].join('\n');
}
