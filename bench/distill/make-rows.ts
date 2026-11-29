// Writes bench/distill/distill-rows.json: the 3,000 Banking77 train rows the LLM labels for the distilled students.
//
//   node bench/distill/make-rows.ts
//
// Excludes part 1's calibration rows and the eval gate's CI slice. Test rows have their own IDs (test-…) and come
// from another file, so they cannot be picked; test/distill-rows.test.ts checks all three anyway.

import { loadRows, readIdFile, writeJson } from '../../src/gate/data.ts';
import { buildDistillRows } from '../../src/distill/rows.ts';

const TOTAL = 3000;
const SEED = 2026;
const TRAIN = 'data/banking77/train.csv';
const EXCLUDE = ['bench/gate/calibration-ids.json', 'bench/gate/ci-slice.json'];

const rows = loadRows(TRAIN, { id: 'id', text: 'text', label: 'label' }, 'id');
const exclude = new Set(EXCLUDE.flatMap(readIdFile));
const set = buildDistillRows(rows, { total: TOTAL, seed: SEED, exclude });

writeJson('bench/distill/distill-rows.json', {
  note:
    `${TOTAL} Banking77 train rows, stratified by intent (floor(${TOTAL}/intents) each, remainder one each in a seeded intent order), ` +
    `seed ${SEED}. Excludes part 1's calibration rows and the CI slice (${exclude.size} IDs). Never test rows. Gold labels are not ` +
    'given to the students; they are only used to score the LLM labels and for the gold-trained control.',
  source: TRAIN,
  total: TOTAL,
  seed: SEED,
  excluded: EXCLUDE,
  shortLabels: set.shortLabels,
  counts: set.counts,
  ids: set.ids,
});

const c = Object.values(set.counts);
console.log(
  `wrote bench/distill/distill-rows.json: ${set.ids.length} rows over ${c.length} intents, ${Math.min(...c)}–${Math.max(...c)} per intent; ` +
    `short intents: ${Object.keys(set.shortLabels).length ? JSON.stringify(set.shortLabels) : 'none'}; train rows ${rows.length}, excluded ${exclude.size}`,
);
