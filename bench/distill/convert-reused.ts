// Converts part 1's existing answers into distill cache files, so tiers A and B (and the cascade's calibration) never
// pay again. No network.
//
//   node bench/distill/convert-reused.ts
//
// Tier A (Haiku 5.5 writer, round 1, part 1 prompt, via OpenRouter batch):
//   test split         runs/202611062156-banking77-de4b-luna    (luna accepted nothing early, so all 3,080 rows were written)
//   calibration rows   runs/202611062131-banking77-0a3c-calib   (collect mode)
// Tier B (Clef triage, part 1's controller, via OpenRouter):
//   test split         runs/202611082311-banking77-2676-clef    (the cached re-run behind part 1's published Clef row)
//   calibration rows   runs/202611062131-banking77-0a3c-calib/scores.jsonl
// Each run's task snapshot must give today's promptHash; the script stops if it does not.

import { existsSync, readFileSync, rmSync } from 'node:fs';
import { readIdFile } from '../../src/gate/data.ts';
import banking77 from '../../tasks/banking77.task.ts';
import { AnswerCache, type CachedAnswer } from '../../src/distill/cache.ts';
import { decisionHash, promptHash } from '../../src/distill/prompt-hash.ts';
import { parseWriterOutput } from '../../src/task.ts';

const RUNS = 'runs';
const A_TEST = '202611062156-banking77-de4b-luna';
const CALIB = '202611062131-banking77-0a3c-calib';
const B_TEST = '202611082311-banking77-2676-clef';
const HAIKU = 'claude-haiku-5-5';
const CLEF = 'cloudflare/clef';
const OUT_A = 'bench/distill/cache/tier-a.jsonl';
const OUT_B = 'bench/distill/cache/tier-b.jsonl';

const lines = (path: string) => readFileSync(path, 'utf8').split('\n').filter(Boolean).flatMap((l) => {
  try {
    return [JSON.parse(l)];
  } catch {
    return [];
  }
});
const rowIds = (run: string) => lines(`${RUNS}/${run}/rows.jsonl`).map((r: { id: string }) => r.id);

// The runs' task snapshots must hash like today's task: same prompt, same labels.
const snapshot = readFileSync(`${RUNS}/${A_TEST}/task-snapshot-banking77.task.ts`, 'utf8');
for (const run of [CALIB, B_TEST]) {
  const other = readFileSync(`${RUNS}/${run}/task-snapshot-banking77.task.ts`, 'utf8');
  const strip = (s: string) => s.replace(/\s*inputColumns:.*\n/, '\n').replace(/\s*\/\/.*\n/g, '\n').replace(/\s*cacheSystem:.*\n/, '\n');
  if (strip(other) !== strip(snapshot)) throw new Error(`${run}: task snapshot differs from ${A_TEST} beyond comments, inputColumns and cacheSystem`);
}
const hashA = promptHash(banking77, HAIKU);
if (hashA !== '9dab3e1da608e5f53795d98b70188fda4bbd343eedc584125c4a38961ee1acec') throw new Error(`Haiku promptHash changed: ${hashA}`);
const hashB = decisionHash(banking77, CLEF);

for (const p of [OUT_A, OUT_B]) if (existsSync(p)) rmSync(p);
const a = new AnswerCache(OUT_A);
const b = new AnswerCache(OUT_B);
const at = new Date().toISOString();
const calibIds = new Set(readIdFile('bench/gate/calibration-ids.json'));

// Tier A
for (const [run, split] of [[A_TEST, 'test'], [CALIB, 'calibration']] as const) {
  const want = new Set(rowIds(run));
  let n = 0;
  for (const e of lines(`${RUNS}/${run}/ledger.jsonl`)) {
    if (e.t !== 'batch_result' || e.round !== 1 || !want.has(e.rowId)) continue;
    const parsed = e.ok ? parseWriterOutput(banking77, e.text ?? '') : undefined;
    const answer: CachedAnswer = {
      t: 'answer', model: HAIKU, promptHash: hashA, rowId: e.rowId, ok: e.ok, label: parsed?.ok ? parsed.value : null,
      ...(e.text !== undefined ? { text: e.text } : {}), provider: 'openrouter', servedModel: e.model, batchId: e.batchId,
      buckets: { uncachedInput: e.inputTokens, cacheRead: 0, cacheWrite: 0, output: e.outputTokens, reasoning: 0 },
      costUsd: e.costUsd, priceSource: `as recorded in runs/${run} (OpenRouter batch prices, no prompt caching)`,
      source: `runs/${run}/ledger.jsonl`, split, at,
    };
    a.append(answer);
    n++;
  }
  console.log(`tier A ${split}: ${n} answers from ${run}`);
}

// Tier B
const clefAnswer = (rowId: string, verdict: { choice: string; probabilities: Record<string, number> }, costUsd: number, latencyMs: number, source: string, split: 'test' | 'calibration'): CachedAnswer => ({
  t: 'answer', model: CLEF, promptHash: hashB, rowId, ok: true, label: verdict.choice === 'cannot_tell' ? null : verdict.choice,
  provider: 'openrouter', probabilities: verdict.probabilities, confidence: verdict.probabilities[verdict.choice] ?? 0,
  costUsd, priceSource: 'billed per call by OpenRouter (decision event)', latencyMs, source, split, at,
});
let n = 0;
for (const e of lines(`${RUNS}/${B_TEST}/ledger.jsonl`)) {
  if (e.t !== 'decision' || e.stage !== 'triage') continue;
  b.append(clefAnswer(e.rowId, e.answers.answer, e.costUsd, e.latencyMs, `runs/${B_TEST}/ledger.jsonl`, 'test'));
  n++;
}
console.log(`tier B test: ${n} answers from ${B_TEST}`);
n = 0;
for (const s of lines(`${RUNS}/${CALIB}/scores.jsonl`)) {
  if (s.model !== CLEF || s.stage !== 'triage') continue;
  if (!calibIds.has(s.rowId)) throw new Error(`${s.rowId} is not a calibration row`);
  b.append(clefAnswer(s.rowId, s.verdict, s.costUsd, s.latencyMs, `runs/${CALIB}/scores.jsonl`, 'calibration'));
  n++;
}
console.log(`tier B calibration: ${n} answers from ${CALIB}/scores.jsonl`);
console.log(`wrote ${OUT_A} and ${OUT_B} (promptHash ${hashA.slice(0, 12)}…, decisionHash ${hashB.slice(0, 12)}…)`);
