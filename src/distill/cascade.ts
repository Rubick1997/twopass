import { fitThreshold, NEVER, type ThresholdFit } from '../calibrate.ts';

// Tier E: the fine-tuned student (D) first, then the decision model (B), then the LLM writer (A). Pure.
//
// A row stops at the first stage whose confidence reaches that stage's threshold; A always answers (it is the last
// stage, no human). Thresholds are fitted on held-out calibration rows with part 1's fitThreshold, for the same
// precision target. t_B is fitted only on the rows D does not accept, because those are the only rows B ever sees
// (the lesson of part 1's verify2Conditional).

export interface StageAnswer {
  /** null when the stage abstained (e.g. Clef's cannot_tell). */
  label: string | null;
  /** The probability of `label`; 0 when abstaining. */
  confidence: number;
  costUsd: number;
  latencyMs: number;
}

export interface CascadeRow {
  id: string;
  gold: string;
  d: StageAnswer;
  b: StageAnswer;
  a: StageAnswer;
}

export interface CascadeThresholds {
  tD: number;
  tB: number;
}

export interface CascadeFit extends CascadeThresholds {
  target: number;
  d: ThresholdFit;
  /** Fitted on the calibration rows D did not accept. */
  b: ThresholdFit;
  rows: number;
  rowsReachingB: number;
}

const point = (s: StageAnswer, gold: string) => ({ score: s.label === null ? 0 : s.confidence, p: s.confidence, correct: s.label === gold });

export function fitCascade(calibration: CascadeRow[], target: number): CascadeFit {
  const d = fitThreshold(calibration.map((r) => point(r.d, r.gold)), target);
  const reachB = calibration.filter((r) => !accepts(r.d, d.threshold));
  const b = fitThreshold(reachB.map((r) => point(r.b, r.gold)), target);
  return { tD: d.threshold, tB: b.threshold, target, d, b, rows: calibration.length, rowsReachingB: reachB.length };
}

const accepts = (s: StageAnswer, t: number) => s.label !== null && t < NEVER && s.confidence >= t;

export interface Routed {
  id: string;
  gold: string;
  stage: 'D' | 'B' | 'A';
  label: string | null;
  correct: boolean;
  /** Every stage the row went through is paid for and waited for. */
  costUsd: number;
  latencyMs: number;
}

export function route(r: CascadeRow, t: CascadeThresholds): Routed {
  const out = (stage: Routed['stage'], s: StageAnswer, costUsd: number, latencyMs: number): Routed => ({
    id: r.id,
    gold: r.gold,
    stage,
    label: s.label,
    correct: s.label === r.gold,
    costUsd,
    latencyMs,
  });
  if (accepts(r.d, t.tD)) return out('D', r.d, r.d.costUsd, r.d.latencyMs);
  if (accepts(r.b, t.tB)) return out('B', r.b, r.d.costUsd + r.b.costUsd, r.d.latencyMs + r.b.latencyMs);
  return out('A', r.a, r.d.costUsd + r.b.costUsd + r.a.costUsd, r.d.latencyMs + r.b.latencyMs + r.a.latencyMs);
}

export interface CascadeSummary {
  rows: number;
  accuracy: number;
  /** Share of rows answered by each stage. */
  share: { D: number; B: number; A: number };
  /** Accuracy of the rows each stage answered (NaN when it answered none). */
  stageAccuracy: { D: number; B: number; A: number };
  costPer1k: number;
}

export function summarizeCascade(routed: Routed[]): CascadeSummary {
  const n = routed.length;
  const by = (s: Routed['stage']) => routed.filter((r) => r.stage === s);
  const acc = (rs: Routed[]) => (rs.length ? rs.filter((r) => r.correct).length / rs.length : NaN);
  return {
    rows: n,
    accuracy: acc(routed),
    share: { D: by('D').length / n, B: by('B').length / n, A: by('A').length / n },
    stageAccuracy: { D: acc(by('D')), B: acc(by('B')), A: acc(by('A')) },
    costPer1k: (1000 * routed.reduce((s, r) => s + r.costUsd, 0)) / n,
  };
}
