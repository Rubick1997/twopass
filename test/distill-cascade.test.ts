import { describe, expect, it } from 'vitest';
import { NEVER } from '../src/calibrate.ts';
import { fitCascade, route, summarizeCascade, type CascadeRow, type StageAnswer } from '../src/distill/cascade.ts';

const ans = (label: string | null, confidence: number, costUsd = 0, latencyMs = 0): StageAnswer => ({ label, confidence, costUsd, latencyMs });
const row = (id: string, d: StageAnswer, b: StageAnswer, a: StageAnswer, gold = 'x'): CascadeRow => ({ id, gold, d, b, a });

describe('route', () => {
  const t = { tD: 0.9, tB: 0.5 };
  const costs = { d: ans('x', 0, 0, 8), b: ans('x', 0, 0.0004, 400), a: ans('x', 0, 0.00003, 900) };

  it('high D confidence stops at D, free and fast', () => {
    const r = route(row('1', ans('x', 0.95, 0, 8), ans('y', 0.99, 0.0004, 400), ans('y', 0, 0.00003, 900)), t);
    expect(r).toMatchObject({ stage: 'D', label: 'x', correct: true, costUsd: 0, latencyMs: 8 });
  });

  it('mid D confidence escalates to B and pays for both stages', () => {
    const r = route(row('2', ans('y', 0.6, 0, 8), ans('x', 0.7, 0.0004, 400), costs.a), t);
    expect(r).toMatchObject({ stage: 'B', label: 'x', correct: true, costUsd: 0.0004, latencyMs: 408 });
  });

  it('low confidence everywhere ends at A, which always answers', () => {
    const r = route(row('3', ans('y', 0.2, 0, 8), ans('z', 0.3, 0.0004, 400), ans('x', 0, 0.00003, 900)), t);
    expect(r).toMatchObject({ stage: 'A', label: 'x', correct: true, latencyMs: 1308 });
    expect(r.costUsd).toBeCloseTo(0.00043, 12);
  });

  it('an abstaining stage never accepts, whatever its confidence', () => {
    expect(route(row('4', ans(null, 0.99), ans(null, 0.99), ans('x', 0)), t).stage).toBe('A');
  });

  it('a NEVER threshold sends every row on', () => {
    expect(route(row('5', ans('x', 1), ans('x', 1), ans('x', 0)), { tD: NEVER, tB: NEVER }).stage).toBe('A');
  });

  it('accepts at exactly the threshold', () => {
    expect(route(row('6', ans('x', 0.9), ans('x', 1), ans('x', 0)), t).stage).toBe('D');
  });
});

describe('fitCascade', () => {
  // D: confident and right on 50 rows, confident and wrong on 10, unsure on 40. B is right on the unsure rows
  // only when confident.
  const rows: CascadeRow[] = [
    ...Array.from({ length: 50 }, (_, i) => row(`r${i}`, ans('x', 0.99), ans('x', 0.9), ans('x', 0))),
    ...Array.from({ length: 10 }, (_, i) => row(`w${i}`, ans('y', 0.8), ans('x', 0.9), ans('x', 0))),
    ...Array.from({ length: 30 }, (_, i) => row(`u${i}`, ans('y', 0.3), ans('x', 0.9), ans('x', 0))),
    ...Array.from({ length: 10 }, (_, i) => row(`v${i}`, ans('y', 0.3), ans('z', 0.4), ans('x', 0))),
  ];

  it('fits t_D for the target, and t_B only on the rows D passes on', () => {
    const f = fitCascade(rows, 0.95);
    expect(f.tD).toBe(0.99);
    expect(f.d.accepted).toBe(50);
    expect(f.rowsReachingB).toBe(50);
    expect(f.tB).toBe(0.9);
    expect(f.b.accepted).toBe(40);
    const s = summarizeCascade(rows.map((r) => route(r, f)));
    expect(s.share).toEqual({ D: 0.5, B: 0.4, A: 0.1 });
    expect(s.accuracy).toBe(1);
  });

  it('when D never reaches the target, t_B is fitted on every row', () => {
    const noD = rows.map((r) => ({ ...r, d: ans('y', 0.5) }));
    const f = fitCascade(noD, 0.95);
    expect(f.tD).toBe(NEVER);
    expect(f.rowsReachingB).toBe(100);
  });
});
