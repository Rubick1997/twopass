import { seededOrder } from '../gate/stats.ts';

// Tier C: multinomial logistic regression on fixed sentence embeddings. Pure, deterministic, no dependencies.
// Mini-batch Adam with L2; the row order of every epoch is a seeded shuffle.

export interface LinearModel {
  kind: 'twopass-distill-linear';
  version: 1;
  labels: string[];
  dim: number;
  /** labels.length × dim, row-major. */
  weights: number[];
  bias: number[];
  /** How it was trained (for the record). */
  meta: Record<string, unknown>;
}

export interface TrainOptions {
  epochs?: number;
  batchSize?: number;
  learningRate?: number;
  l2?: number;
  seed?: number;
}

export interface Prediction {
  label: string;
  confidence: number;
  probabilities: Float64Array;
}

function softmaxInto(logits: Float64Array, out: Float64Array): void {
  let max = -Infinity;
  for (const v of logits) if (v > max) max = v;
  let sum = 0;
  for (let i = 0; i < logits.length; i++) {
    out[i] = Math.exp(logits[i]! - max);
    sum += out[i]!;
  }
  for (let i = 0; i < out.length; i++) out[i]! /= sum;
}

export function trainLinear(x: ArrayLike<number>[], y: string[], labels: string[], o: TrainOptions = {}): LinearModel {
  if (x.length !== y.length || !x.length) throw new Error('trainLinear: x and y must be non-empty and the same length');
  const epochs = o.epochs ?? 40;
  const batchSize = o.batchSize ?? 64;
  const lr = o.learningRate ?? 0.01;
  const l2 = o.l2 ?? 1e-4;
  const seed = o.seed ?? 42;
  const dim = x[0]!.length;
  const k = labels.length;
  const index = new Map(labels.map((l, i) => [l, i]));
  const target = y.map((l) => {
    const i = index.get(l);
    if (i === undefined) throw new Error(`trainLinear: label "${l}" is not in the label list`);
    return i;
  });

  const w = new Float64Array(k * dim);
  const b = new Float64Array(k);
  // Adam state.
  const mw = new Float64Array(k * dim);
  const vw = new Float64Array(k * dim);
  const mb = new Float64Array(k);
  const vb = new Float64Array(k);
  const gw = new Float64Array(k * dim);
  const gb = new Float64Array(k);
  const logits = new Float64Array(k);
  const p = new Float64Array(k);
  const beta1 = 0.9;
  const beta2 = 0.999;
  const eps = 1e-8;
  let step = 0;
  const rows = x.map((_, i) => i);

  for (let epoch = 0; epoch < epochs; epoch++) {
    const order = seededOrder(rows, `${seed}:${epoch}`, (i) => String(i));
    for (let start = 0; start < order.length; start += batchSize) {
      const batch = order.slice(start, start + batchSize);
      gw.fill(0);
      gb.fill(0);
      for (const r of batch) {
        const xr = x[r]!;
        for (let c = 0; c < k; c++) {
          let s = b[c]!;
          const off = c * dim;
          for (let d = 0; d < dim; d++) s += w[off + d]! * xr[d]!;
          logits[c] = s;
        }
        softmaxInto(logits, p);
        p[target[r]!]! -= 1;
        for (let c = 0; c < k; c++) {
          const g = p[c]!;
          if (g === 0) continue;
          gb[c]! += g;
          const off = c * dim;
          for (let d = 0; d < dim; d++) gw[off + d]! += g * xr[d]!;
        }
      }
      step++;
      const n = batch.length;
      const c1 = 1 - beta1 ** step;
      const c2 = 1 - beta2 ** step;
      for (let i = 0; i < w.length; i++) {
        const g = gw[i]! / n + l2 * w[i]!;
        mw[i] = beta1 * mw[i]! + (1 - beta1) * g;
        vw[i] = beta2 * vw[i]! + (1 - beta2) * g * g;
        w[i]! -= (lr * (mw[i]! / c1)) / (Math.sqrt(vw[i]! / c2) + eps);
      }
      for (let i = 0; i < k; i++) {
        const g = gb[i]! / n;
        mb[i] = beta1 * mb[i]! + (1 - beta1) * g;
        vb[i] = beta2 * vb[i]! + (1 - beta2) * g * g;
        b[i]! -= (lr * (mb[i]! / c1)) / (Math.sqrt(vb[i]! / c2) + eps);
      }
    }
  }
  return {
    kind: 'twopass-distill-linear',
    version: 1,
    labels: [...labels],
    dim,
    weights: Array.from(w),
    bias: Array.from(b),
    meta: { epochs, batchSize, learningRate: lr, l2, seed, rows: x.length },
  };
}

export function predictLinear(m: LinearModel, x: ArrayLike<number>): Prediction {
  if (x.length !== m.dim) throw new Error(`predictLinear: expected ${m.dim} dimensions, got ${x.length}`);
  const k = m.labels.length;
  const logits = new Float64Array(k);
  for (let c = 0; c < k; c++) {
    let s = m.bias[c]!;
    const off = c * m.dim;
    for (let d = 0; d < m.dim; d++) s += m.weights[off + d]! * x[d]!;
    logits[c] = s;
  }
  const probabilities = new Float64Array(k);
  softmaxInto(logits, probabilities);
  let best = 0;
  for (let c = 1; c < k; c++) if (probabilities[c]! > probabilities[best]!) best = c;
  return { label: m.labels[best]!, confidence: probabilities[best]!, probabilities };
}

export function parseLinearModel(json: string): LinearModel {
  const m = JSON.parse(json) as LinearModel;
  if (m.kind !== 'twopass-distill-linear' || m.version !== 1) throw new Error('Not a TwoPass linear model file');
  if (m.weights.length !== m.labels.length * m.dim || m.bias.length !== m.labels.length) throw new Error('Linear model file has the wrong shape');
  return m;
}
