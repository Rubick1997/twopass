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

export async function distillMain(argv: string[]): Promise<number> {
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
