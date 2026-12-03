import { describe, expect, it } from 'vitest';
import { percentile, renderSummary, resultsCsv, scoreLabels, tierResult, type BenchMeta } from '../src/distill/bench.ts';

describe('scoreLabels', () => {
  it('computes accuracy and macro-F1 over the gold intents, abstentions counting as wrong', () => {
    const s = scoreLabels([
      { gold: 'a', label: 'a' },
      { gold: 'a', label: 'b' },
      { gold: 'b', label: 'b' },
      { gold: 'b', label: null },
    ]);
    expect(s.accuracy).toBe(0.5);
    // a: P 1, R 0.5, F1 2/3; b: P 0.5, R 0.5, F1 0.5
    expect(s.macroF1).toBeCloseTo((2 / 3 + 0.5) / 2, 10);
  });
});

describe('percentile', () => {
  it('uses the nearest rank and treats missing values as the slowest', () => {
    expect(percentile([5, 1, 3, 2, 4], 0.5)).toBe(3);
    expect(percentile([1, 2, 3, 4, NaN], 0.5)).toBe(3);
    expect(percentile([1, NaN, NaN], 0.5)).toBeNaN();
    expect(percentile([], 0.5)).toBeNaN();
  });
});

describe('renderSummary', () => {
  const rows = (labels: Array<string | null>, cost: number) => labels.map((label, i) => ({ id: `t${i}`, gold: 'a', label, confidence: 0.9, costUsd: cost }));
  const meta: BenchMeta = {
    createdAt: '2026-11-29T00:00:00.000Z',
    machine: 'test CPU',
    testRows: 4,
    calibrationRows: 10,
    target: 0.95,
    oneTime: ['Haiku 5.5 labels for 3000 distill rows: $0.045'],
    notes: ['Students never saw gold labels.'],
  };
  const results = [
    tierResult('A', 'LLM on every row', rows(['a', 'a', 'b', 'a'], 0.00003)),
    tierResult('C', 'CPU classifier', rows(['a', 'b', 'b', 'a'], 0), { latency: { singleP50: 1.84, singleP95: 2.6, batch32P50: 54.2, batch32P95: 110 } }),
    tierResult('E', 'Cascade', rows(['a', 'a', 'a', null], 0.0004).map((r, i) => ({ ...r, stage: (['D', 'D', 'B', 'A'] as const)[i] })), {
      share: { D: 0.5, B: 0.25, A: 0.25 },
      fit: { tD: 0.9, tB: 0.5, target: 0.95, rows: 10, rowsReachingB: 6, d: { threshold: 0.9, accepted: 4, precision: 1, coverage: 0.4, recall: 0.5 }, b: { threshold: 0.5, accepted: 5, precision: 0.96, coverage: 0.83, recall: 0.9 } },
      notes: ['latency note'],
    }),
  ];

  it('renders the tier table, the cascade thresholds, one-time costs and notes', () => {
    expect(renderSummary(results, meta)).toMatchInlineSnapshot(`
      "# Distilled tier: results on the Banking77 test split

      4 test rows. Generated 2026-11-29T00:00:00.000Z by \`twopass distill bench\`. Latency measured on test CPU.

      | Tier | What | Accuracy | Macro-F1 | Cost / 1k rows | Latency p50 / p95 (1 message) | Batch of 32 p50 / p95 | Answered by D / B / A |
      |---|---|---|---|---|---|---|---|
      | A | LLM on every row | 75.0% | 0.857 | $0.030 | – / – | – / – | – |
      | C | CPU classifier | 50.0% | 0.667 | $0 | 1.8 ms / 2.6 ms | 54 ms / 110 ms | – |
      | E | Cascade | 75.0% | 0.857 | $0.400 | – / – | – / – | 50.0% / 25.0% / 25.0% |

      ## Cascade thresholds (fitted on 10 calibration rows for 95.0% precision)

      - **E**: t_D = 0.9000 (accepts 40.0% of calibration rows at 100.0%); t_B = 0.5000, fitted on the 6 rows D passes on (accepts 5 at 96.0%). Test: D answers 50.0% at 100.0%, B 25.0% at 100.0%, A 25.0% at 0.0%.

      ## One-time costs

      - Haiku 5.5 labels for 3000 distill rows: $0.045

      ## Notes

      - Students never saw gold labels.
      - E: latency note
      "
    `);
  });

  it('writes one CSV line per tier and row', () => {
    const csv = resultsCsv(results).trim().split('\n');
    expect(csv[0]).toBe('tier,id,gold,label,correct,confidence,cost_usd,stage');
    expect(csv).toHaveLength(1 + 12);
    expect(csv.at(-1)).toBe('E,t3,a,,0,0.9000,4.0000e-4,A');
  });
});
