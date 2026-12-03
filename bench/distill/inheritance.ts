// Label-noise inheritance: how much of the teacher's error the student keeps. No API calls.
//
//   node bench/distill/inheritance.ts      (after `twopass distill bench`)
//
// Reads bench/distill/results.csv (students' test answers), the teachers' labels on the distill rows, and each teacher's
// cached answers on the test split (Haiku: tier A; Sonnet: cache/sonnet-test.jsonl, if present). Writes
// bench/distill/inheritance.md and inheritance.json.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { parse } from 'csv-parse/sync';
import banking77 from '../../tasks/banking77.task.ts';
import { AnswerCache } from '../../src/distill/cache.ts';
import { inheritance, type Inheritance } from '../../src/distill/inheritance.ts';
import { promptHash } from '../../src/distill/prompt-hash.ts';
import { teacherTask } from '../../src/distill/label.ts';

type Csv = Array<Record<string, string>>;
const read = (p: string) => parse(readFileSync(p), { columns: true }) as Csv;
const results = read('bench/distill/results.csv');
// Each teacher's answers on the test split, when they exist: a lookup by row ID.
const testAnswers = (cacheFile: string, model: string, hash: string) => {
  if (!existsSync(cacheFile)) return null;
  const cache = new AnswerCache(cacheFile);
  return (id: string) => cache.getAnswer(model, hash, id).label;
};
const teachers: Record<string, { name: string; file: string; test: ((id: string) => string | null) | null }> = {
  haiku: { name: 'Haiku', file: 'bench/distill/llm-labels.csv', test: testAnswers('bench/distill/cache/tier-a.jsonl', 'claude-haiku-5-5', promptHash(banking77, 'claude-haiku-5-5')) },
  sonnet: {
    name: 'Sonnet',
    file: 'bench/distill/llm-labels.sonnet.csv',
    test: testAnswers('bench/distill/cache/sonnet-test.jsonl', 'claude-sonnet-5-5', promptHash(teacherTask(banking77, 'claude-sonnet-5-5'), 'claude-sonnet-5-5')),
  },
};
// Student tier keys in results.csv, by teacher.
const students: Array<{ tier: string; teacher: string; what: string }> = [
  { tier: 'D', teacher: 'haiku', what: 'fine-tuned ModernBERT' },
  { tier: 'C', teacher: 'haiku', what: 'MiniLM + logistic regression' },
  { tier: 'D-sonnet', teacher: 'sonnet', what: 'fine-tuned ModernBERT' },
  { tier: 'C-sonnet', teacher: 'sonnet', what: 'MiniLM + logistic regression' },
];

const pct = (x: number) => `${(100 * x).toFixed(1)}%`;
const out: Record<string, Inheritance> = {};
const lines = ['# Label-noise inheritance', '', 'How much of the teacher\'s labelling error each student keeps. Banking77 test split; teachers\' accuracy measured on the 3,000 distill rows they labelled.', ''];

for (const s of students) {
  const rows = results.filter((r) => r.tier === s.tier);
  if (!rows.length) continue;
  const t = teachers[s.teacher]!;
  const train = read(t.file).map((r) => ({ gold: r.gold_label!, teacher: r.llm_label || null }));
  const test = rows.map((r) => ({
    gold: r.gold!,
    student: r.label || null,
    ...(t.test ? { teacher: t.test(r.id!) } : {}),
  }));
  const res = inheritance({ train, test });
  out[s.tier] = res;
  lines.push(`## ${s.tier}: ${s.what}, ${s.teacher} labels`, '');
  lines.push(`- Across ${res.intents.length} intents, teacher label accuracy (train) vs student accuracy (test): Pearson **${res.pearson.toFixed(2)}**, Spearman ${res.spearman.toFixed(2)}.`);
  if (res.sharedMistakes) {
    const m = res.sharedMistakes;
    lines.push(
      `- The student is wrong on ${m.studentWrong} test rows. ${t.name} is also wrong on ${m.teacherAlsoWrong} of them (${pct(m.teacherAlsoWrong / m.studentWrong)}), ` +
        `and gives **the same wrong label on ${m.sameWrongLabel}** (${pct(m.sameWrongLabel / m.studentWrong)}). On the other ${m.teacherRight}, ${t.name} was right.`,
    );
  } else {
    lines.push('- No teacher answers on the test split, so no row-level comparison.');
  }
  const worst = [...res.intents].sort((a, b) => a.teacherTrainAccuracy - b.teacherTrainAccuracy).slice(0, 5);
  lines.push('', '| Intent (teacher\'s 5 worst) | Teacher on train | Student on test |', '|---|---|---|');
  for (const p of worst) lines.push(`| ${p.intent} | ${pct(p.teacherTrainAccuracy)} (n=${p.trainRows}) | ${pct(p.studentTestAccuracy)} (n=${p.testRows}) |`);
  lines.push('');
}

writeFileSync('bench/distill/inheritance.md', lines.join('\n'));
writeFileSync('bench/distill/inheritance.json', JSON.stringify(out, null, 2) + '\n');
console.log(lines.join('\n'));
