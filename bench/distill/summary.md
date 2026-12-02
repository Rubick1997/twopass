# Distilled tier: results on the Banking77 test split

3080 test rows. Generated 2026-12-02T02:30:57.839Z by `twopass distill bench`. Latency measured on Apple M2 Max, 12 cores, Node v26.3.0.

| Tier | What | Accuracy | Macro-F1 | Cost / 1k rows | Latency p50 / p95 (1 message) | Batch of 32 p50 / p95 | Answered by D / B / A |
|---|---|---|---|---|---|---|---|
| A | LLM on every row (Haiku 5.5, part 1 writer, no checker) | 77.9% | 0.772 | $0.030 | 1149 ms / 2260 ms | – / – | – |
| B | Decision model on every row (Clef triage, part 1 controller) | 94.5% | 0.945 | $0.408 | 758 ms / 3123 ms | – / – | – |
| C | CPU classifier: MiniLM embeddings + logistic regression, haiku labels | 77.7% | 0.768 | $0 | 1.8 ms / 2.9 ms | 60 ms / 107 ms | – |
| D | Fine-tuned ModernBERT-base (ONNX fp16), haiku labels | 74.2% | 0.734 | $0 | 15 ms / 22 ms | 452 ms / 630 ms | – |
| E | Cascade D → B → A | 93.6% | 0.936 | $0.372 | 684 ms / 3141 ms | – / – | 9.2% / 87.2% / 3.6% |
| E-C | Cascade C → B → A (Haiku-label linear model first) | 93.6% | 0.935 | $0.355 | 638 ms / 3120 ms | – / – | 13.3% / 82.9% / 3.8% |
| C-gold | CPU classifier: MiniLM embeddings + logistic regression, gold labels | 89.5% | 0.895 | $0 | – / – | – / – | – |
| C-sonnet | CPU classifier: MiniLM embeddings + logistic regression, sonnet labels | 82.0% | 0.811 | $0 | – / – | – / – | – |
| D-gold | Fine-tuned ModernBERT-base (ONNX fp16), gold labels | 88.2% | 0.882 | $0 | – / – | – / – | – |
| D-sonnet | Fine-tuned ModernBERT-base (ONNX fp16), sonnet labels | 80.2% | 0.793 | $0 | – / – | – / – | – |

## Cascade thresholds (fitted on 1000 calibration rows for 95.0% precision)

- **E**: t_D = 0.9976 (accepts 7.2% of calibration rows at 95.8%); t_B = 0.5163, fitted on the 928 rows D passes on (accepts 885 at 95.0%). Test: D answers 9.2% at 95.0%, B 87.2% at 96.2%, A 3.6% at 28.6%.
- **E-C**: t_D = 0.8899 (accepts 12.5% of calibration rows at 95.2%); t_B = 0.5348, fitted on the 875 rows D passes on (accepts 831 at 95.1%). Test: D answers 13.3% at 94.1%, B 82.9% at 96.3%, A 3.8% at 33.1%.

## One-time costs

- Haiku 5.5 labels for 3000 distill rows: $0.045 of Anthropic credits (batch price; list price is twice that)
- Sonnet 5.5 labels for 3000 distill rows: $0.633 of Anthropic credits (batch price; list price is twice that)

## Notes

- Students never saw gold labels; C-gold and D-gold are controls trained on gold labels for the same 3,000 rows.
- A: answers from part 1's OpenRouter batch run (cache tier-a.jsonl); cost at Anthropic list price 2026-11-23 with the 1941-token label list read from cache.
- A: latency: 100 synchronous calls to Anthropic directly, one at a time, from this machine (`distill latency-a`). Route agreement on those rows (Anthropic direct vs part 1's OpenRouter batch answer): 98 of 100.
- B: answers, billed cost and latency from part 1's 2026-11-08 Clef run (cache tier-b.jsonl); latency is the API round trip from the run, not this machine.
- E: per-row latency: the student's median single-message time on this machine + Clef's recorded API time + Haiku's median probe time for rows that reach A (unknown without `distill latency-a`).
- E-C: per-row latency: the student's median single-message time on this machine + Clef's recorded API time + Haiku's median probe time for rows that reach A (unknown without `distill latency-a`).
