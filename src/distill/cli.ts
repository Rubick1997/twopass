import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { stringify } from 'csv-stringify/sync';
import { AnthropicBatchProvider } from '../batch/anthropic.ts';
import { loadRows, readIdFile } from '../gate/data.ts';
import { seededOrder } from '../gate/stats.ts';
import type { TaskDefinition } from '../task.ts';
import { AnswerCache } from './cache.ts';
import { labelRows } from './label.ts';
import { labelReport, renderLabelReport } from './label-report.ts';

const USAGE = `twopass distill label --rows <ids.json> --model <anthropic-id> --out <labels.csv> --max-usd <n>
    [--sample N] [--cache bench/distill/cache/answers.jsonl] [--task tasks/banking77.task.ts] [--data data/banking77/train.csv]

  The task's round-1 writer prompt on every row, through Anthropic's Message Batches API (writer only, no checker).
  Cached answers are never paid for again; a stopped run picks up its submitted batch. --sample N labels a seeded
  sample of N rows (a probe). Writes <out> (id, text, llm_label, gold_label, model, provider) and <out>.summary.json.`;

const BENCH_USAGE = `twopass distill bench [--tiers A,B,C,D,E] [--models bench/distill/models/kaggle] [--latency-rows 200]

  Every tier on the Banking77 test split, no paid calls: A and B from the answer caches (a missing answer is an
  error), C trained locally, D from the notebook's ONNX students, E fitted on part 1's calibration rows.
  Writes bench/distill/results.csv and bench/distill/summary.md.`;

async function benchMain(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      tiers: { type: 'string', default: 'A,B,C,D,E' },
      models: { type: 'string', default: 'bench/distill/models/kaggle' },
      'latency-rows': { type: 'string', default: '200' },
      task: { type: 'string', default: 'tasks/banking77.task.ts' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) {
    console.log(BENCH_USAGE);
    return 0;
  }
  const { runDistillBench, renderSummary, resultsCsv } = await import('./bench.ts');
  const { loadEmbedder, loadClassifier } = await import('./embed.ts');
  const { existsSync, readFileSync } = await import('node:fs');
  const { cpus } = await import('node:os');
  const task = (await import(pathToFileURL(resolve(values.task)).href)).default as TaskDefinition;

  // Students from the notebook's output: <models>/model-<teacher>/ and <models>/results.json (serve dtype per run).
  const students = [];
  const resultsPath = resolve(values.models, 'results.json');
  const served = existsSync(resultsPath)
    ? new Map((JSON.parse(readFileSync(resultsPath, 'utf8')) as { runs: Array<{ run: string; serve_dtype: string }> }).runs.map((r) => [r.run, r.serve_dtype]))
    : new Map<string, string>();
  for (const teacher of ['haiku', 'gold', 'sonnet']) {
    if (!existsSync(resolve(values.models, `model-${teacher}`, 'onnx'))) continue;
    const dtype = ({ int8: 'q8', fp16: 'fp16', fp32: 'fp32' } as const)[(served.get(teacher) ?? 'fp32') as 'int8' | 'fp16' | 'fp32'];
    const c = await loadClassifier(`model-${teacher}`, dtype, { localPath: resolve(values.models) + '/', offline: true });
    students.push({ teacher, dtype, classify: c.classify });
  }

  const embedder = await loadEmbedder();
  const { results, meta } = await runDistillBench({
    task,
    tiers: new Set(values.tiers.split(',').map((t) => t.trim().toUpperCase())),
    testCsv: 'data/banking77/test.csv',
    trainCsv: 'data/banking77/train.csv',
    calibrationIds: 'bench/gate/calibration-ids.json',
    distillDir: 'bench/distill',
    students,
    embed: (t) => embedder.embed(t),
    target: 0.95,
    latencyRows: Number(values['latency-rows']),
    machine: `${cpus()[0]?.model ?? 'unknown CPU'}, ${cpus().length} cores, Node ${process.version}`,
    log: (l) => console.log(l),
  });
  writeFileSync('bench/distill/results.csv', resultsCsv(results));
  const summary = renderSummary(results, meta);
  writeFileSync('bench/distill/summary.md', summary);
  console.log(summary);
  console.log('wrote bench/distill/results.csv and bench/distill/summary.md');
  return 0;
}

async function latencyMain(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      rows: { type: 'string', default: '100' },
      'max-usd': { type: 'string' },
      cache: { type: 'string', default: 'bench/distill/cache/latency-a.jsonl' },
      task: { type: 'string', default: 'tasks/banking77.task.ts' },
    },
  });
  if (!values['max-usd']) {
    console.error('twopass distill latency-a [--rows 100] --max-usd <n>\n  Synchronous Haiku calls on seeded test rows, one at a time, to measure tier A latency.');
    return 1;
  }
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY is not set (environment or .env)');
  const { anthropicSyncCaller } = await import('../batch/anthropic.ts');
  const { probeLatency } = await import('./latency.ts');
  const { percentile } = await import('./bench.ts');
  const task = (await import(pathToFileURL(resolve(values.task)).href)).default as TaskDefinition;
  const test = seededOrder(loadRows('data/banking77/test.csv', { id: 'id', text: 'text', label: 'label' }, 'id'), 'distill-latency-a', (r) => r.id);
  const n = Number(values.rows);
  const pick = (r: (typeof test)[number]) => ({ id: r.id, text: r.text, label: r.label });
  const res = await probeLatency({
    task,
    model: 'claude-haiku-5-5',
    rows: test.slice(1, n + 1).map(pick),
    warmup: pick(test[0]!),
    cache: new AnswerCache(values.cache),
    call: anthropicSyncCaller({ apiKey, maxRetries: 0 }),
    maxUsd: Number(values['max-usd']),
    log: (l) => console.log(l),
  });
  console.log(
    `latency over ${res.latencies.length} calls: p50 ${percentile(res.latencies, 0.5).toFixed(0)} ms, p95 ${percentile(res.latencies, 0.95).toFixed(0)} ms, ` +
      `max ${Math.max(...res.latencies).toFixed(0)} ms; spent $${res.spentUsd.toFixed(4)} (list price)`,
  );
  return 0;
}

export async function distillMain(argv: string[]): Promise<number> {
  if (argv[0] === 'bench') return benchMain(argv.slice(1));
  if (argv[0] === 'latency-a') return latencyMain(argv.slice(1));
  if (argv[0] !== 'label') {
    console.error(USAGE);
    return 1;
  }
  const { values } = parseArgs({
    args: argv.slice(1),
    options: {
      rows: { type: 'string' },
      model: { type: 'string' },
      out: { type: 'string' },
      'max-usd': { type: 'string' },
      sample: { type: 'string' },
      cache: { type: 'string', default: 'bench/distill/cache/answers.jsonl' },
      task: { type: 'string', default: 'tasks/banking77.task.ts' },
      data: { type: 'string', default: 'data/banking77/train.csv' },
    },
  });
  if (!values.rows || !values.model || !values.out || !values['max-usd']) {
    console.error(USAGE);
    return 1;
  }
  const maxUsd = Number(values['max-usd']);
  if (!(maxUsd > 0)) throw new Error('--max-usd must be a positive number');
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY is not set (environment or .env)');

  const task = (await import(pathToFileURL(resolve(values.task)).href)).default as TaskDefinition;
  const all = new Map(loadRows(values.data, { id: 'id', text: 'text', label: 'label' }, 'id').map((r) => [r.id, r]));
  let ids = readIdFile(values.rows);
  if (values.sample) ids = seededOrder(ids, 'distill-probe', (id) => id).slice(0, Number(values.sample));
  const rows = ids.map((id) => {
    const r = all.get(id);
    if (!r) throw new Error(`Row ${id} from ${values.rows} is not in ${values.data}`);
    return { id: r.id, text: r.text, label: r.label };
  });

  const cache = new AnswerCache(values.cache);
  const res = await labelRows({
    task,
    model: values.model,
    rows,
    cache,
    provider: new AnthropicBatchProvider({ apiKey }),
    maxUsd,
    wait: { intervalMs: 15_000, maxIntervalMs: 120_000, onStatus: (s) => console.log(`  status: ${s}`) },
    log: (l) => console.log(l),
  });

  mkdirSync(dirname(values.out), { recursive: true });
  writeFileSync(
    values.out,
    stringify(
      rows.map((r) => {
        const a = res.answers.get(r.id);
        return { id: r.id, text: r.text, llm_label: a?.label ?? '', gold_label: r.label, model: values.model, provider: a?.provider ?? '' };
      }),
      { header: true, columns: ['id', 'text', 'llm_label', 'gold_label', 'model', 'provider'] },
    ),
  );
  const report = labelReport(rows, res.answers);
  const summaryPath = values.out.replace(/\.csv$/, '') + '.summary.json';
  writeFileSync(summaryPath, JSON.stringify({ model: values.model, promptHash: res.promptHash, rowsFile: values.rows, sample: values.sample ? Number(values.sample) : null, submittedThisRun: res.submitted, ...report }, null, 2) + '\n');
  console.log(renderLabelReport(values.model, report));
  console.log(`wrote ${values.out} and ${summaryPath}`);
  return report.failed ? 3 : 0;
}
