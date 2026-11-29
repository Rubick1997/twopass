import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readIdFile } from '../src/gate/data.ts';
import { buildDistillRows, overlap } from '../src/distill/rows.ts';

const committed = JSON.parse(readFileSync('bench/distill/distill-rows.json', 'utf8')) as {
  total: number;
  seed: number;
  counts: Record<string, number>;
  ids: string[];
};

describe('distill row set (committed file)', () => {
  it('has the promised size and no duplicates', () => {
    expect(committed.ids).toHaveLength(committed.total);
    expect(new Set(committed.ids).size).toBe(committed.ids.length);
    expect(Object.values(committed.counts).reduce((a, b) => a + b, 0)).toBe(committed.total);
  });

  it('shares no row with the calibration rows, the CI slice or the test split', () => {
    expect(overlap(committed.ids, readIdFile('bench/gate/calibration-ids.json'))).toEqual([]);
    expect(overlap(committed.ids, readIdFile('bench/gate/ci-slice.json'))).toEqual([]);
    expect(committed.ids.every((id) => id.startsWith('train-'))).toBe(true);
    // The data folder is local only; when it is there, check against the real test IDs too.
    if (existsSync('data/banking77/test.csv')) {
      const testIds = readFileSync('data/banking77/test.csv', 'utf8').match(/^test-\d+/gm) ?? [];
      expect(testIds.length).toBeGreaterThan(3000);
      expect(overlap(committed.ids, testIds)).toEqual([]);
    }
  });

  it('covers all 77 intents', () => {
    expect(Object.keys(committed.counts)).toHaveLength(77);
    expect(Math.min(...Object.values(committed.counts))).toBeGreaterThan(0);
  });
});

describe('buildDistillRows', () => {
  const rows = [
    ...Array.from({ length: 10 }, (_, i) => ({ id: `a${i}`, label: 'a' })),
    ...Array.from({ length: 10 }, (_, i) => ({ id: `b${i}`, label: 'b' })),
    ...Array.from({ length: 2 }, (_, i) => ({ id: `c${i}`, label: 'c' })),
  ];

  it('splits evenly, gives a short intent all it has, and moves its deficit to the others', () => {
    const s = buildDistillRows(rows, { total: 12, seed: 1, exclude: new Set() });
    expect(s.ids).toHaveLength(12);
    expect(s.counts.c).toBe(2);
    expect(s.counts.a! + s.counts.b!).toBe(10);
    expect(Math.abs(s.counts.a! - s.counts.b!)).toBeLessThanOrEqual(1);
    expect(s.shortLabels).toEqual({ c: { available: 2, share: 4 } });
  });

  it('never picks an excluded row', () => {
    const exclude = new Set(['a0', 'a1', 'b5']);
    const s = buildDistillRows(rows, { total: 15, seed: 1, exclude });
    expect(s.ids.filter((id) => exclude.has(id))).toEqual([]);
  });

  it('is deterministic and independent of input order, and the seed changes it', () => {
    const one = buildDistillRows(rows, { total: 9, seed: 7, exclude: new Set() });
    expect(buildDistillRows([...rows].reverse(), { total: 9, seed: 7, exclude: new Set() })).toEqual(one);
    expect(buildDistillRows(rows, { total: 9, seed: 8, exclude: new Set() }).ids).not.toEqual(one.ids);
  });

  it('refuses a total larger than what is left', () => {
    expect(() => buildDistillRows(rows, { total: 23, seed: 1, exclude: new Set() })).toThrow(/only 22/);
  });
});
