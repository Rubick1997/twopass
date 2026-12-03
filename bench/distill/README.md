# Distilled classifier tier

Phase 0 checked on 2026-11-29 on branch `distill`, with no paid calls. Results: [Step 4](#step-4-results).

## 1. Row set

`bench/distill/distill-rows.json`, written by `node bench/distill/make-rows.ts`: **3,000 Banking77 train rows** from
`data/banking77/train.csv` (10,003 rows), seed 2026, stratified by intent. Excluded: part 1's 1,000 calibration rows
(`bench/gate/calibration-ids.json`) and the 1,540-row CI slice (`bench/gate/ci-slice.json`), 2,540 IDs in all. Test
rows come from another file and have their own IDs.

Every intent gets floor(3000 / 77) = 38 rows; the remaining rows go one at a time to intents in a seeded order.
Four intents run short after the exclusions and get every row they have left; their deficit goes to the others:

| Intent | Rows left | Even share |
|---|---|---|
| contactless_not_working | 10 | 38 |
| virtual_card_not_working | 19 | 38 |
| card_acceptance | 36 | 38 |
| card_swallowed | 36 | 38 |

Result: 52 intents with 40 rows, 21 with 39, then 36, 36, 19, 10. `test/distill-rows.test.ts` checks there's no overlap with
the calibration rows, the CI slice or the test split, plus size, uniqueness and determinism.

## 2. Prompt hash and caching

`promptHash` (`src/distill/prompt-hash.ts`) is the SHA-256 of the round-1 writer request in Anthropic Messages form,
built by the pipeline's own code (`writerBody` → `toMessagesParams`), with the row left as the template and the
`cache_control` marker removed. It covers the system prompt and label list, the user template, the answer schema,
`max_tokens`, thinking / effort and the model. The model is the Anthropic ID, so OpenRouter
(`anthropic/claude-haiku-5.5:batch`) and Anthropic direct (`claude-haiku-5-5`) give the same hash. Every cached answer
records its provider instead.

| Writer | promptHash |
|---|---|
| Haiku 5.5, part 1 settings (thinking off, max_tokens 60) | `9dab3e1da608e5f53795d98b70188fda4bbd343eedc584125c4a38961ee1acec` |
| Sonnet 5.5, part 1 escalation settings (effort minimal → low, max_tokens 1024) | `ec770cd9964d5dafcff2168cbd12d1871f1f7958a259969d5676b3d7bf4d1ccc` |

- **Same as part 1.** Today's `tasks/banking77.task.ts` and the task snapshot of part 1's runs (the calibration run and
  the luna test run; the two snapshots are byte-identical) give the same Haiku hash. The text diff between them is
  `inputColumns` (not sent) and `cacheSystem: '1h'` (not part of the hash).
- **Caching applies.** The cached prefix is about 1,941 tokens, above Anthropic's 512-token minimum. Evidence: the
  eval gate's test-split run (`202611232205-banking77-3537-gate`) called Haiku 5.5 directly with this system prompt,
  and all 100 rows read 1,941 cached tokens (0 written; the cache was warm).
- `node bench/distill/prompt-hash.ts` prints both hashes and the full request for the first distill row.

## 3. Reusable runs

| Need | Source | Coverage | Use |
|---|---|---|---|
| **Tier A**: Haiku, part 1 writer, test split | `runs/202611062156-banking77-de4b-luna` (part 1, bench-2026-11-06-f417), round 1. Luna's thresholds (t0 = 1.01, t1 = t2 = 1.0) accepted nothing early, so every row went to the writer | 3,080 / 3,080 test rows, all parsed, all in schema; promptHash matches | **Convert**. Provider: OpenRouter (batch), billed $0.315 |
| **Tier B**: Clef triage (part 1's controller), test split | `runs/202611082311-banking77-2676-clef` (the cached re-run behind the published Clef row) and `…a2be-clef` (2026-11-06) | 3,080 / 3,080, full 77-way probabilities | **Convert** the 2026-11-08 run. $1.258 billed |
| Cascade calibration: Clef on calibration rows | `runs/202611062131-banking77-0a3c-calib/scores.jsonl` | 1,000 / 1,000 | Reuse, no calls |
| Cascade calibration: Haiku on calibration rows | same run, ledger round 1 | 1,000 / 1,000 | Reuse, no calls |
| Haiku on distill rows | none (calibration rows and the CI slice are excluded by design) | 0 | **Pay** (Step 1) |

So the only call Step 1 needs is Haiku on the 3,000 distill rows. Tier B needs no OpenRouter spend.

**Accuracy of the reused answers (vs gold):**

| | Test split (3,080) | Calibration rows (1,000) |
|---|---|---|
| Haiku 5.5 writer alone (tier A) | **77.9%** | 75.7% |
| Clef triage top-1 (tier B) | **94.5%** (2026-11-08 run; 94.2% on 2026-11-06) | 93.3% |

Part 1 never published a Haiku-only accuracy (the closest is Opus 5.5 on every row: 88.1% on 1,000 test rows), so
there's no published number to compare tier A against. The 77.9% is consistent with the 75.7% on calibration rows.
**The teacher is weaker than tier B.** Expect the Haiku labels on the distill rows to be about 76% right. That turns
risk 1 in the handoff upside down: the story is more likely to be "the student inherits a weak teacher's errors" than
"the student matches a strong teacher". See the decision in the Phase 0 report.

## 4. Encoder

**ModernBERT-base runs in transformers.js in Node, tokenizer included.** Checked with `@huggingface/transformers`
4.3.2 on Node 26.3 (macOS, Apple silicon CPU), using `onnx-community/ModernBERT-base-nli-ONNX`. That model is a
ModernBERT-base sequence classifier exported the way our fine-tuned model will be (`onnx/model*.onnx`, `tokenizer.json`).

| Weights | File | Single request p50 / p95 | Batch of 32, p50 |
|---|---|---|---|
| fp32 | 599 MB | 15.6 / 16.6 ms | 245 ms |
| int8 (dynamic) | 151 MB | 7.6 / 9.0 ms | 108 ms |

Caveat: int8 and fp32 disagreed on 1 of 3 test inputs, and the scores moved by up to 0.2. Dynamic int8 quantization
looks lossy for ModernBERT. The notebook's 200-row ONNX-vs-PyTorch agreement check decides: if int8 agreement is
below 99%, ship fp16 or int8 with the sensitive layers left out. Record which.

Tier C: `Xenova/all-MiniLM-L6-v2` loads through the same library (384-dim mean-pooled embeddings).

## 5. Cost projection

Pinned prices in `src/prices-anthropic.ts` (checked 2026-11-23, and they agree with Anthropic's model table on
2026-11-29): Haiku 5.5 $0.10 / $0.50 per million, Sonnet 5.5 $2 / $10. Batch is 50% of list. Cache read is 0.1× input
(Haiku) or 0.05× (Sonnet); a 1-hour cache write is 2× input. Per-row tokens come from part 1's runs: Haiku 27 uncached
+ 1,941 cached input and 16 output; Sonnet 21.5 output on average (part 1 round 2, max 428).

| Item | Rows | Batch, cache hits | Batch, no cache hits | List price (hits / none) |
|---|---|---|---|---|
| Haiku on distill rows | 3,000 | **$0.05** | $0.31 | $0.09 / $0.62 |
| Haiku on test split, Anthropic direct (optional; route agreement with the reused OpenRouter answers) | 3,080 | $0.05 | $0.32 | $0.09 / $0.63 |
| Tier B on test split (OpenRouter) | reused | $0 | $0 | ($1.26 if re-paid) |
| Optional Sonnet teacher on distill rows | 3,000 | $0.69 | $6.20 | $1.38 / $12.40 |
| Optional Sonnet on test split | 3,080 | $0.71 | $6.37 | $1.42 / $12.73 |

Haiku alone: about $0.05–0.31 of credits. Everything above: $1.50–13.20, under the $20 cap. Sonnet's line assumes
part 1's output length. Effort `low` through Anthropic direct may think more; a 20-row probe would pin it down first.

# Step 1: LLM labels (paid)

`twopass distill label` sends the task's round-1 writer prompt to Anthropic's Message Batches API, writer only. Every
answer goes to `bench/distill/cache/answers.jsonl` (key: model, promptHash, row ID; provider, raw usage, computed cost).
The batch ID is recorded before the wait, so a rerun waits on it instead of paying again.

| Teacher | Rows | Batch | Accuracy vs gold | Macro-F1 | Unusable | Cost (credits) | List price |
|---|---|---|---|---|---|---|---|
| Haiku 5.5 (`claude-haiku-5-5`) | 3,000 | `msgbatch_01MSxYBSGcLyn7NoMmycmNgQ` | **75.7%** | 0.753 | 0 | **$0.045** | $0.091 |
| Sonnet 5.5 probe (effort low, max_tokens 1024) | 20 | `msgbatch_011EbEZukWaszixiQjDBL9HH` | 75.0% (15/20) | – | 0 | $0.008 | $0.016 |
| Sonnet 5.5 (`claude-sonnet-5-5`, same settings) | 3,000 | 11 batches of ≤270 rows | **82.0%** | 0.816 | 0 | **$0.633** | $1.27 |

Haiku: 98.6% of prompt tokens read from cache, 16 output tokens on average (max 30), no thinking. Worst intents:
`get_physical_card` 0% (37 of 40 labelled `change_pin`: many of its messages ask about the physical card's PIN),
`top_up_by_bank_transfer_charge` 10%, `balance_not_updated_after_bank_transfer` 25.6%, `order_physical_card` 27.5%,
`beneficiary_not_allowed` 35%. Sonnet probe: 17 output tokens on average, no thinking, so about $0.65 for 3,000 rows.

**Not in the repository.** The Claude labels (`llm-labels.csv`, `llm-labels.sonnet.csv`, `probe.sonnet.csv`,
`cache/answers.jsonl`) and the CPU students trained on them (`models/linear-haiku.json`, `models/linear-sonnet.json`)
are gitignored: Anthropic's Usage Policy asks for prior authorization before training a model on Claude outputs, so
neither the labels nor those models are distributed. The `.summary.json` files (aggregate accuracy, tokens, cost) are
committed. To rebuild: `node src/cli.ts distill label --rows bench/distill/distill-rows.json --model claude-haiku-5-5
--out bench/distill/llm-labels.csv --max-usd 1` (about $0.05 at batch price; Sonnet about $0.63, in chunks of 270
rows with `--sample`), then `distill bench`.

# Step 3: Kaggle notebook

`notebooks/kaggle-finetune.ipynb`, built from `notebooks/kaggle-finetune.py` by `python3 notebooks/build-notebook.py`
(edit the .py). Runs `haiku` (LLM labels), `gold` (control) and `sonnet` (if `llm-labels.sonnet.csv` is in the dataset).
Settings are identical, and early stopping uses a 10% split of the run's own labels. Each run is exported to ONNX in
transformers.js layout (fp32, int8, fp16) and checked against PyTorch on 200 held-out rows. The smallest variant with
≥99% top-1 agreement is the one to serve. It is pushed to a private HF repo only if the `HF_TOKEN` secret exists.

Checked locally on 2026-11-29 (Python 3.13, CPU torch 2.15, `DISTILL_SMOKE=1`: 96 rows, 3 steps). The notebook ran
from start to finish, and transformers.js 4.3.2 in Node loaded the exported fp32, fp16 and q8 models from disk.
Torch is Kaggle's preinstalled build (logged in the last cell), not pinned. Everything else is pinned in the first cell.

## Kaggle run (2026-11-29)

Kernel `rustamkolumbayev1/twopass-distill-finetune` (private), version 3, on one Tesla T4: torch 2.11.0+cu130,
transformers 4.57.6, onnxruntime 1.23.2, seed 42. Each run trains on 2,700 rows and stops early on the other 300.

| Run | Labels | Epochs | Train time | Val vs own labels | Val vs gold |
|---|---|---|---|---|---|
| haiku | Haiku 5.5 | 6 | 145 s | 82.7% | 72.7% |
| gold | gold (control) | 10 | 254 s | 87.7% | 87.7% |
| sonnet | Sonnet 5.5 | 8 | 204 s | 87.7% | 78.0% |

**Dynamic int8 quantization breaks this model.** Top-1 agreement with PyTorch on 200 held-out validation rows: int8 0%, 1.5%
and 1.0%; fp16 99.5%, 100% and 100%; fp32 100%. Every student is served as **fp16** (300 MB; int8 would be 151 MB,
fp32 599 MB). Phase 0's int8 NLI model, which disagreed with fp32 on 1 of 3 inputs, was an early sign.

The models live only in the kernel's output and in `bench/distill/models/kaggle/` (gitignored). The kernel had no
`HF_TOKEN` secret, so the models were pushed from this machine on 2026-12-02 to three **private** repos,
`Rubick1997/twopass-banking77-modernbert-{haiku,gold,sonnet}-labels`: PyTorch weights, fp16 ONNX, tokenizer and a model
card with the test-split accuracy (no fp32 or int8 ONNX, no `training_args.bin`). The haiku model loaded from the Hub gives
the bench's label on 50 of 50 test rows. The gold-label repo was made public the same day; the haiku and sonnet repos stay private,
because Anthropic's Usage Policy asks for prior authorization before training a model on Claude outputs. To fetch the files the bench needs, download them one at a time
(the whole-output download drops the connection):

```bash
kaggle kernels output rustamkolumbayev1/twopass-distill-finetune -p bench/distill/models/kaggle \
  --file-pattern 'model-haiku/onnx/model_fp16\.onnx$'    # also config.json, tokenizer*.json, special_tokens_map.json, per run
```

# Step 4: Results

`node src/cli.ts distill bench --tiers A,B,C,D,E --models bench/distill/models/kaggle --latency-rows 200`, then
`node bench/distill/inheritance.ts`. No API calls: tiers A and B come from the answer cache. Full output:
[`summary.md`](summary.md), [`results.csv`](results.csv) (one row per tier and test row),
[`inheritance.md`](inheritance.md).

Banking77 test split, 3,080 rows. Local latency on an Apple M2 Max (Node 26.3, CPU).

| Tier | What | Accuracy | Macro-F1 | Cost / 1k rows | p50 / p95, one message |
|---|---|---|---|---|---|
| A | Haiku 5.5 on every row (part 1 writer) | 77.9% | 0.772 | $0.030 | 1,149 / 2,260 ms |
| B | Clef triage on every row (part 1 controller) | **94.5%** | 0.945 | $0.408 | 758 / 3,123 ms |
| C | MiniLM + logistic regression, Haiku labels | 77.7% | 0.768 | $0 | **1.8 / 2.9 ms** |
| D | ModernBERT-base fine-tuned, fp16, Haiku labels | 74.2% | 0.734 | $0 | 15 / 22 ms |
| E | Cascade D → B → A | 93.6% | 0.936 | $0.372 | 684 / 3,141 ms |
| E-C | Cascade C → B → A | 93.6% | 0.935 | $0.355 | 638 / 3,120 ms |
| C-sonnet / D-sonnet | Same students, Sonnet labels | 82.0% / 80.2% | 0.811 / 0.793 | $0 | |
| C-gold / D-gold | Controls: same students, gold labels | 89.5% / 88.2% | 0.895 / 0.882 | $0 | |

One-time cost of the labels: $0.045 (Haiku) and $0.633 (Sonnet) of Anthropic credits at batch price.
For the inheritance analysis, Sonnet 5.5 also answered the whole test split (2026-12-02, 12 batches, $0.648):
**84.3%** vs gold, macro-F1 0.836 (`sonnet-test.summary.json`). Its answers (`cache/sonnet-test.jsonl`) stay local, like
the labels. Haiku's test answers are tier A's.

**What it shows:**

- **The labels set the ceiling, not the model.** Trained on Haiku's labels, both students land near Haiku itself (77.7%
  and 74.2% vs 77.9%). Sonnet's labels add 4–6 points, gold labels 12–14.
- **Fine-tuning ModernBERT did not beat embeddings plus logistic regression.** D is 1.3–3.5 points behind C on every
  label set and about 8× slower (15 ms vs 1.8 ms per message; 452 ms vs 60 ms for a batch of 32). With 3,000 noisy
  labels, the larger model has more room to fit the noise.
- **The cascade does not beat the decision model alone.** At 95% precision the student must be very sure, so it
  answers few rows: D 9.2% (t_D = 0.9976), C 13.3% (t_D = 0.8899). Clef answers most of the rest, Haiku the remaining
  3.6–3.8%, at 29–33% accuracy. Against Clef on every row, the cascade saves 9–13% of the cost and loses about 1 point
  of accuracy. Thresholds were fitted on part 1's 1,000 calibration rows; t_B only on the rows the student passes on.
- **Students inherit the teacher's mistakes, label for label.** Across the 77 intents, the teacher's label accuracy on
  the distill rows and the student's accuracy on the test split correlate at Pearson 0.92 (D, C and D-sonnet) to 0.94
  (C-sonnet). Of the 795 test rows D gets wrong, Haiku is wrong on 538 and gives exactly D's wrong label on 363 (45.7%);
  for C, 381 of 687 (55.5%). The better teacher doesn't change this: against Sonnet's own answers on the test split, the
  Sonnet-label students repeat Sonnet's exact wrong label on 298 of 610 errors (D-sonnet, 48.9%) and 289 of 553 (C-sonnet, 52.3%). `get_physical_card` is 0% for both teachers and for every student trained on their labels
  (Haiku files it under `change_pin`).

**Labels came from Claude.** Students C, D and their Sonnet variants are trained on Claude Haiku 5.5 and Sonnet 5.5
output (Anthropic API). Check Anthropic's terms before publishing these models or labels. The message text is Banking77
(PolyAI, CC-BY-4.0).

## Charts

`bench/distill/charts/out/` holds the write-up's charts (1600×900 PNG): accuracy vs cost per tier, accuracy by label
source, per-intent inheritance (one pair, plus all four pairs in `3b`) and who answers in each cascade. Regenerate them
from the repo root, after `distill bench` and `inheritance.ts`:

```bash
uv run bench/distill/charts/make-charts.py
```

The script reads `results.csv`, `inheritance.json` and `sonnet-test.summary.json`, and asserts that every number it
draws matches the ones in this README, so a chart can't silently disagree with the text.
