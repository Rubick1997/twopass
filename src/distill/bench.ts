import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'csv-parse/sync';
import { stringify } from 'csv-stringify/sync';
import { priceUsage } from '../cost/price.ts';
import { loadRows, readIdFile } from '../gate/data.ts';
import { ANTHROPIC_LIST_PRICES, ANTHROPIC_PRICES_VERIFIED_AT } from '../prices-anthropic.ts';
import type { TaskDefinition } from '../task.ts';
import { AnswerCache } from './cache.ts';
import { fitCascade, route, summarizeCascade, type CascadeFit, type CascadeRow, type StageAnswer } from './cascade.ts';
import type { Classified } from './embed.ts';
import { parseLinearModel, predictLinear, trainLinear, type LinearModel } from './linear.ts';
import { teacherTask } from './label.ts';
import { LATENCY_SOURCE } from './latency.ts';
import { decisionHash, promptHash } from './prompt-hash.ts';

// `distill bench`: every tier on the Banking77 test split. Tiers A and B come only from the answer caches (a miss
// throws CacheMiss; nothing is paid for). C and D run locally. E is fitted on part 1's calibration rows.

export const HAIKU = 'claude-haiku-5-5';
export const CLEF = 'cloudflare/clef';

export interface ScoredRow {
  id: string;
  gold: string;
  label: string | null;
  confidence: number;
  costUsd: number;
  /** Per-row latency where it was measured per row (B: the API call; E: the stages the row went through). */
  latencyMs?: number;
  /** E only: the stage that answered. */
  stage?: 'D' | 'B' | 'A';
}

export interface Latency {
  /** One message per call. */
  singleP50: number;
  singleP95: number;
  /** 32 messages per call, time per call. */
  batch32P50: number;
  batch32P95: number;
}

export interface TierResult {
  key: string;
  name: string;
  teacher?: string;
  rows: ScoredRow[];
  accuracy: number;
  macroF1: number;
  costPer1k: number;
  latency?: Partial<Latency>;
  share?: { D: number; B: number; A: number };
  fit?: CascadeFit;
  notes: string[];
}

export function scoreLabels(rows: Array<{ gold: string; label: string | null }>): { accuracy: number; macroF1: number } {
  const intents = [...new Set(rows.map((r) => r.gold))];
  const tp = new Map<string, number>();
  const pred = new Map<string, number>();
  const gold = new Map<string, number>();
  let right = 0;
  for (const r of rows) {
    gold.set(r.gold, (gold.get(r.gold) ?? 0) + 1);
    if (r.label) pred.set(r.label, (pred.get(r.label) ?? 0) + 1);
    if (r.label === r.gold) {
      right++;
      tp.set(r.gold, (tp.get(r.gold) ?? 0) + 1);
    }
  }
  const f1s = intents.map((i) => {
    const t = tp.get(i) ?? 0;
    const p = pred.get(i) ? t / pred.get(i)! : 0;
    const r = gold.get(i) ? t / gold.get(i)! : 0;
    return p + r ? (2 * p * r) / (p + r) : 0;
  });
  return { accuracy: rows.length ? right / rows.length : 0, macroF1: f1s.length ? f1s.reduce((a, b) => a + b, 0) / f1s.length : 0 };
}

/** Percentile of a list; missing values (NaN) count as slower than everything, so a percentile that lands on them is NaN. */
export function percentile(xs: number[], q: number): number {
  if (!xs.length) return NaN;
  const sorted = [...xs].sort((a, b) => (Number.isNaN(a) ? 1 : Number.isNaN(b) ? -1 : a - b));
  return sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)]!;
}

export function tierResult(key: string, name: string, rows: ScoredRow[], extra: Partial<TierResult> = {}): TierResult {
  const s = scoreLabels(rows);
  return {
    key,
    name,
    rows,
    ...s,
    costPer1k: (1000 * rows.reduce((a, r) => a + r.costUsd, 0)) / rows.length,
    notes: [],
    ...extra,
  };
}

/** Times a classifier on this machine: single messages, then batches of 32. Warm-up calls are not counted. */
export async function measureLatency(classify: (texts: string[]) => Promise<unknown>, texts: string[], o: { singles?: number; batches?: number } = {}): Promise<Latency> {
  for (const t of texts.slice(0, 5)) await classify([t]);
  const singles: number[] = [];
  for (const t of texts.slice(0, o.singles ?? 200)) {
    const t0 = performance.now();
    await classify([t]);
    singles.push(performance.now() - t0);
  }
  const batches: number[] = [];
  for (let i = 0; i < (o.batches ?? 20); i++) {
    const batch = Array.from({ length: 32 }, (_, k) => texts[(i * 32 + k) % texts.length]!);
    const t0 = performance.now();
    await classify(batch);
    batches.push(performance.now() - t0);
  }
  return { singleP50: percentile(singles, 0.5), singleP95: percentile(singles, 0.95), batch32P50: percentile(batches, 0.5), batch32P95: percentile(batches, 0.95) };
}

// ---------- rendering ----------

const pct = (x: number) => (Number.isNaN(x) ? '–' : `${(100 * x).toFixed(1)}%`);
const ms = (x: number | undefined) => (x === undefined || Number.isNaN(x) ? '–' : x < 10 ? `${x.toFixed(1)} ms` : `${Math.round(x)} ms`);
const usd = (x: number) => (x === 0 ? '$0' : x < 0.01 ? `$${x.toFixed(4)}` : `$${x.toFixed(3)}`);

export interface BenchMeta {
  createdAt: string;
  machine: string;
  testRows: number;
  calibrationRows: number;
  target: number;
  oneTime: string[];
  notes: string[];
}

export function renderSummary(results: TierResult[], meta: BenchMeta): string {
  const lines = [
    '# Distilled tier: results on the Banking77 test split',
    '',
    `${meta.testRows} test rows. Generated ${meta.createdAt} by \`twopass distill bench\`. Latency measured on ${meta.machine}.`,
    '',
    '| Tier | What | Accuracy | Macro-F1 | Cost / 1k rows | Latency p50 / p95 (1 message) | Batch of 32 p50 / p95 | Answered by D / B / A |',
    '|---|---|---|---|---|---|---|---|',
  ];
  for (const r of results) {
    const l = r.latency ?? {};
    lines.push(
      `| ${r.key} | ${r.name} | ${pct(r.accuracy)} | ${r.macroF1.toFixed(3)} | ${usd(r.costPer1k)} | ${ms(l.singleP50)} / ${ms(l.singleP95)} | ${ms(l.batch32P50)} / ${ms(l.batch32P95)} | ${
        r.share ? `${pct(r.share.D)} / ${pct(r.share.B)} / ${pct(r.share.A)}` : '–'
      } |`,
    );
  }
  const fits = results.filter((r) => r.fit);
  if (fits.length) {
    lines.push('', `## Cascade thresholds (fitted on ${meta.calibrationRows} calibration rows for ${pct(meta.target)} precision)`, '');
    for (const r of fits) {
      const f = r.fit!;
      lines.push(
        `- **${r.key}**: t_D = ${f.tD.toFixed(4)} (accepts ${pct(f.d.coverage)} of calibration rows at ${pct(f.d.precision)}); ` +
          `t_B = ${f.tB.toFixed(4)}, fitted on the ${f.rowsReachingB} rows D passes on (accepts ${f.b.accepted} at ${pct(f.b.precision)}). ` +
          `Test: D answers ${pct(r.share!.D)} at ${pct(stageAcc(r, 'D'))}, B ${pct(r.share!.B)} at ${pct(stageAcc(r, 'B'))}, A ${pct(r.share!.A)} at ${pct(stageAcc(r, 'A'))}.`,
      );
    }
  }
  const notes = [...meta.notes, ...results.flatMap((r) => r.notes.map((n) => `${r.key}: ${n}`))];
  if (meta.oneTime.length) lines.push('', '## One-time costs', '', ...meta.oneTime.map((n) => `- ${n}`));
  if (notes.length) lines.push('', '## Notes', '', ...notes.map((n) => `- ${n}`));
  return lines.join('\n') + '\n';
}

function stageAcc(r: TierResult, s: 'D' | 'B' | 'A'): number {
  const rows = r.rows.filter((x) => x.stage === s);
  return rows.length ? rows.filter((x) => x.label === x.gold).length / rows.length : NaN;
}

export function resultsCsv(results: TierResult[]): string {
  return stringify(
    results.flatMap((r) =>
      r.rows.map((x) => ({
        tier: r.key,
        id: x.id,
        gold: x.gold,
        label: x.label ?? '',
        correct: x.label === x.gold ? 1 : 0,
        confidence: x.confidence.toFixed(4),
        cost_usd: x.costUsd.toExponential(4),
        stage: x.stage ?? '',
      })),
    ),
    { header: true, columns: ['tier', 'id', 'gold', 'label', 'correct', 'confidence', 'cost_usd', 'stage'] },
  );
}

// ---------- orchestration ----------

export interface Student {
  /** `haiku`, `gold` or `sonnet`. */
  teacher: string;
  classify(texts: string[]): Promise<Classified[]>;
  dtype: string;
}

export interface BenchOptions {
  task: TaskDefinition;
  tiers: Set<string>;
  testCsv: string;
  trainCsv: string;
  calibrationIds: string;
  distillDir: string;
  /** Tier D students, by teacher. Missing: D and E-with-D are skipped with a note. */
  students: Student[];
  embed: (texts: string[]) => Promise<Float32Array[]>;
  /** Precision target for the cascade, as in part 1. */
  target: number;
  latencyRows: number;
  machine: string;
  log?: (l: string) => void;
}

interface Split {
  ids: string[];
  texts: string[];
  gold: string[];
}

export async function runDistillBench(o: BenchOptions): Promise<{ results: TierResult[]; meta: BenchMeta }> {
  const log = o.log ?? (() => {});
  const cols = { id: 'id', text: 'text', label: 'label' };
  const testRows = loadRows(o.testCsv, cols, 'id');
  const train = new Map(loadRows(o.trainCsv, cols, 'id').map((r) => [r.id, r]));
  const calibRows = readIdFile(o.calibrationIds).map((id) => {
    const r = train.get(id);
    if (!r) throw new Error(`Calibration row ${id} is not in ${o.trainCsv}`);
    return r;
  });
  const test: Split = { ids: testRows.map((r) => r.id), texts: testRows.map((r) => r.text), gold: testRows.map((r) => r.label) };
  const calib: Split = { ids: calibRows.map((r) => r.id), texts: calibRows.map((r) => r.text), gold: calibRows.map((r) => r.label) };

  const hashA = promptHash(o.task, HAIKU);
  const hashB = decisionHash(o.task, CLEF);
  const tierA = new AnswerCache(join(o.distillDir, 'cache', 'tier-a.jsonl'));
  const tierB = new AnswerCache(join(o.distillDir, 'cache', 'tier-b.jsonl'));
  const paid = new AnswerCache(join(o.distillDir, 'cache', 'answers.jsonl'));

  // A at list price with the label list read from cache: the cached prefix is what Haiku read from cache on the
  // distill rows (Anthropic direct); the rest of each row's prompt is uncached input.
  const direct = paid.answersFor(HAIKU, hashA).filter((a) => a.buckets && a.buckets.cacheRead > 0);
  const prefix = direct.length ? Math.round(percentile(direct.map((a) => a.buckets!.cacheRead), 0.5)) : 0;
  const listHaiku = ANTHROPIC_LIST_PRICES[HAIKU]!;
  // A's latency: the synchronous probe (`distill latency-a`), warm-up call excluded.
  const probe = new AnswerCache(join(o.distillDir, 'cache', 'latency-a.jsonl')).answersFor(HAIKU, hashA).filter((a) => a.source === LATENCY_SOURCE && a.latencyMs !== undefined);
  const aLatencies = probe.map((a) => a.latencyMs!);
  const aMedian = percentile(aLatencies, 0.5);
  const aStage = (s: Split): StageAnswer[] =>
    s.ids.map((id) => {
      const a = tierA.getAnswer(HAIKU, hashA, id);
      const prompt = (a.buckets?.uncachedInput ?? 0) + (a.buckets?.cacheRead ?? 0) + (a.buckets?.cacheWrite ?? 0);
      const cached = Math.min(prefix, prompt);
      const costUsd = priceUsage({ uncachedInput: prompt - cached, cacheRead: cached, cacheWrite: 0, output: a.buckets?.output ?? 0, reasoning: 0 }, listHaiku);
      return { label: a.label, confidence: 1, costUsd, latencyMs: aMedian };
    });
  const bStage = (s: Split): StageAnswer[] =>
    s.ids.map((id) => {
      const b = tierB.getAnswer(CLEF, hashB, id);
      return { label: b.label, confidence: b.label === null ? 0 : (b.confidence ?? 0), costUsd: b.costUsd, latencyMs: b.latencyMs ?? NaN };
    });
  const asRows = (s: Split, st: StageAnswer[]): ScoredRow[] =>
    st.map((x, i) => ({ id: s.ids[i]!, gold: s.gold[i]!, label: x.label, confidence: x.confidence, costUsd: x.costUsd, ...(Number.isNaN(x.latencyMs) ? {} : { latencyMs: x.latencyMs }) }));

  const results: TierResult[] = [];
  const A = { test: aStage(test), calib: aStage(calib) };
  const B = { test: bStage(test), calib: bStage(calib) };
  if (o.tiers.has('A')) {
    results.push(
      tierResult('A', 'LLM on every row (Haiku 5.5, part 1 writer, no checker)', asRows(test, A.test), {
        ...(aLatencies.length ? { latency: { singleP50: aMedian, singleP95: percentile(aLatencies, 0.95) } } : {}),
        notes: [
          `answers from part 1's OpenRouter batch run (cache tier-a.jsonl); cost at Anthropic list price ${ANTHROPIC_PRICES_VERIFIED_AT} with the ${prefix}-token label list read from cache.`,
          aLatencies.length
            ? `latency: ${aLatencies.length} synchronous calls to Anthropic directly, one at a time, from this machine (\`distill latency-a\`). ` +
              `Route agreement on those rows (Anthropic direct vs part 1's OpenRouter batch answer): ${probe.filter((p) => p.label === tierA.find(HAIKU, hashA, p.rowId)?.label).length} of ${probe.length}.`
            : 'latency not measured (batch answers; run `distill latency-a`).',
        ],
      }),
    );
  }
  if (o.tiers.has('B')) {
    const lat = B.test.map((x) => x.latencyMs);
    results.push(
      tierResult('B', 'Decision model on every row (Clef triage, part 1 controller)', asRows(test, B.test), {
        latency: { singleP50: percentile(lat, 0.5), singleP95: percentile(lat, 0.95) },
        notes: ['answers, billed cost and latency from part 1\'s 2026-11-08 Clef run (cache tier-b.jsonl); latency is the API round trip from the run, not this machine.'],
      }),
    );
  }

  // Teachers' labels for the distill rows.
  const labelFiles: Record<string, string> = { haiku: 'llm-labels.csv', sonnet: 'llm-labels.sonnet.csv' };
  const distill = parse(readFileSync(join(o.distillDir, 'llm-labels.csv')), { columns: true }) as Array<{ id: string; text: string; llm_label: string; gold_label: string }>;
  const teacherLabels: Record<string, Map<string, string>> = { gold: new Map(distill.map((r) => [r.id, r.gold_label])) };
  for (const [teacher, file] of Object.entries(labelFiles)) {
    const path = join(o.distillDir, file);
    if (existsSync(path)) {
      const rows = parse(readFileSync(path), { columns: true }) as Array<{ id: string; llm_label: string }>;
      teacherLabels[teacher] = new Map(rows.filter((r) => r.llm_label).map((r) => [r.id, r.llm_label]));
    }
  }
  const labels = [...new Set(distill.map((r) => r.gold_label))].sort();
  const cascadeRow = (s: Split, i: number, d: StageAnswer): CascadeRow => ({ id: s.ids[i]!, gold: s.gold[i]!, d, b: B[s === test ? 'test' : 'calib'][i]!, a: A[s === test ? 'test' : 'calib'][i]! });

  const cascade = (key: string, name: string, dTest: StageAnswer[], dCalib: StageAnswer[]): TierResult => {
    const fit = fitCascade(dCalib.map((d, i) => cascadeRow(calib, i, d)), o.target);
    const routed = dTest.map((d, i) => route(cascadeRow(test, i, d), fit));
    const s = summarizeCascade(routed);
    const lat = routed.map((r) => r.latencyMs);
    return tierResult(
      key,
      name,
      routed.map((r) => ({ id: r.id, gold: r.gold, label: r.label, confidence: 0, costUsd: r.costUsd, latencyMs: r.latencyMs, stage: r.stage })),
      { fit, share: s.share, latency: { singleP50: percentile(lat, 0.5), singleP95: percentile(lat, 0.95) }, notes: [
          'per-row latency: the student\'s median single-message time on this machine + Clef\'s recorded API time' +
            (aLatencies.length ? ` + Haiku's median probe time (${Math.round(aMedian)} ms) for rows that reach A.` : '; rows that reach A have no latency (run `distill latency-a`) and count as the slowest.'),
        ] },
    );
  };

  // Tier C: logistic regression on MiniLM embeddings, one per teacher.
  if (o.tiers.has('C') || o.tiers.has('E')) {
    log('embedding distill, calibration and test rows (MiniLM)…');
    const byId = new Map(distill.map((r) => [r.id, r.text]));
    const trainIds = distill.map((r) => r.id);
    const [xTrain, xTest, xCalib] = [await o.embed(trainIds.map((id) => byId.get(id)!)), await o.embed(test.texts), await o.embed(calib.texts)];
    mkdirSync(join(o.distillDir, 'models'), { recursive: true });
    for (const teacher of ['haiku', 'gold', 'sonnet']) {
      const map = teacherLabels[teacher];
      if (!map) continue;
      const idx = trainIds.map((id, i) => [id, i] as const).filter(([id]) => map.has(id));
      const model: LinearModel = trainLinear(idx.map(([, i]) => xTrain[i]!), idx.map(([id]) => map.get(id)!), labels, { seed: 42 });
      model.meta.teacher = teacher;
      writeFileSync(join(o.distillDir, 'models', `linear-${teacher}.json`), JSON.stringify(model));
      const m = parseLinearModel(JSON.stringify(model));
      const predict = (xs: Float32Array[]): StageAnswer[] => xs.map((x) => {
        const p = predictLinear(m, x);
        return { label: p.label, confidence: p.confidence, costUsd: 0, latencyMs: NaN };
      });
      const cTest = predict(xTest);
      const cCalib = predict(xCalib);
      if (o.tiers.has('C')) {
        const classify = async (texts: string[]) => (await o.embed(texts)).map((x) => predictLinear(m, x));
        const latency = teacher === 'haiku' ? await measureLatency(classify, test.texts, { singles: o.latencyRows }) : undefined;
        results.push(
          tierResult(teacher === 'haiku' ? 'C' : `C-${teacher}`, `CPU classifier: MiniLM embeddings + logistic regression, ${teacher} labels`, asRows(test, cTest), {
            teacher,
            ...(latency ? { latency } : {}),
          }),
        );
      }
      if (o.tiers.has('E') && teacher === 'haiku') {
        const lat = latencyFor(results, 'C');
        results.push(cascade('E-C', 'Cascade C → B → A (Haiku-label linear model first)', cTest.map((x) => ({ ...x, latencyMs: lat })), cCalib));
      }
    }
  }

  // Tier D: the fine-tuned students.
  if (o.tiers.has('D') || o.tiers.has('E')) {
    if (!o.students.length) log('no tier D students found: D and E (with D) skipped');
    for (const s of o.students) {
      log(`classifying with the ${s.teacher} student (${s.dtype})…`);
      const run = async (texts: string[]): Promise<StageAnswer[]> => {
        const out: StageAnswer[] = [];
        for (let i = 0; i < texts.length; i += 64) for (const c of await s.classify(texts.slice(i, i + 64))) out.push({ label: c.label, confidence: c.confidence, costUsd: 0, latencyMs: NaN });
        return out;
      };
      const dTest = await run(test.texts);
      const latency = s.teacher === 'haiku' ? await measureLatency((t) => s.classify(t), test.texts, { singles: o.latencyRows }) : undefined;
      if (o.tiers.has('D')) {
        results.push(
          tierResult(s.teacher === 'haiku' ? 'D' : `D-${s.teacher}`, `Fine-tuned ModernBERT-base (ONNX ${s.dtype}), ${s.teacher} labels`, asRows(test, dTest), {
            teacher: s.teacher,
            ...(latency ? { latency } : {}),
          }),
        );
      }
      if (o.tiers.has('E') && s.teacher === 'haiku') {
        const dCalib = await run(calib.texts);
        results.push(cascade('E', 'Cascade D → B → A', dTest.map((x) => ({ ...x, latencyMs: latency!.singleP50 })), dCalib));
      }
    }
  }

  const order = ['A', 'B', 'C', 'D', 'E', 'E-C'];
  results.sort((a, b) => (order.indexOf(a.key) + 1 || 99) - (order.indexOf(b.key) + 1 || 99) || a.key.localeCompare(b.key));
  const oneTime: string[] = [];
  for (const [model, what] of [[HAIKU, 'Haiku 5.5'], ['claude-sonnet-5-5', 'Sonnet 5.5']] as const) {
    const answers = paid.answersFor(model, promptHash(teacherTask(o.task, model), model));
    if (answers.length) oneTime.push(`${what} labels for ${answers.length} distill rows: $${answers.reduce((s, a) => s + a.costUsd, 0).toFixed(3)} of Anthropic credits (batch price; list price is twice that)`);
  }
  return {
    results,
    meta: {
      createdAt: new Date().toISOString(),
      machine: o.machine,
      testRows: test.ids.length,
      calibrationRows: calib.ids.length,
      target: o.target,
      oneTime,
      notes: ['Students never saw gold labels; C-gold and D-gold are controls trained on gold labels for the same 3,000 rows.'],
    },
  };
}

function latencyFor(results: TierResult[], key: string): number {
  return results.find((r) => r.key === key)?.latency?.singleP50 ?? NaN;
}
