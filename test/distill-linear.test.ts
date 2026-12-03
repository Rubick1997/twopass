import { describe, expect, it } from 'vitest';
import { parseLinearModel, predictLinear, trainLinear } from '../src/distill/linear.ts';

// Three well-separated clusters in 4 dimensions, with a little seeded noise.
function fixture(n: number, seed: number) {
  let s = seed;
  const rand = () => ((s = (s * 1103515245 + 12345) % 2 ** 31) / 2 ** 31 - 0.5) * 0.4;
  const centres: Record<string, number[]> = { a: [1, 0, 0, 0], b: [0, 1, 0, 0], c: [0, 0, 1, 1] };
  const x: number[][] = [];
  const y: string[] = [];
  for (let i = 0; i < n; i++) {
    const label = ['a', 'b', 'c'][i % 3]!;
    x.push(centres[label]!.map((v) => v + rand()));
    y.push(label);
  }
  return { x, y };
}

describe('trainLinear / predictLinear', () => {
  const train = fixture(90, 1);
  const model = trainLinear(train.x, train.y, ['a', 'b', 'c'], { epochs: 60, learningRate: 0.05, seed: 7 });

  it('learns separable classes and generalises to new points', () => {
    const test = fixture(30, 99);
    const right = test.x.filter((x, i) => predictLinear(model, x).label === test.y[i]).length;
    expect(right).toBe(30);
  });

  it('returns a probability distribution and the top probability as confidence', () => {
    const p = predictLinear(model, [1, 0, 0, 0]);
    expect(p.label).toBe('a');
    expect([...p.probabilities].reduce((a, b) => a + b, 0)).toBeCloseTo(1, 10);
    expect(p.confidence).toBe(Math.max(...p.probabilities));
    expect(p.confidence).toBeGreaterThan(0.8);
  });

  it('is deterministic for a seed', () => {
    const again = trainLinear(train.x, train.y, ['a', 'b', 'c'], { epochs: 60, learningRate: 0.05, seed: 7 });
    expect(again.weights).toEqual(model.weights);
  });

  it('round-trips through JSON and rejects a malformed file', () => {
    const back = parseLinearModel(JSON.stringify(model));
    expect(predictLinear(back, [0, 0, 1, 1]).label).toBe('c');
    expect(() => parseLinearModel(JSON.stringify({ ...model, bias: [0] }))).toThrow(/wrong shape/);
  });

  it('refuses unknown labels and wrong dimensions', () => {
    expect(() => trainLinear([[1, 2]], ['z'], ['a'])).toThrow(/not in the label list/);
    expect(() => predictLinear(model, [1, 2])).toThrow(/expected 4 dimensions/);
  });
});
