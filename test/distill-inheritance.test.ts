import { describe, expect, it } from 'vitest';
import { inheritance, pearson, ranks, spearman } from '../src/distill/inheritance.ts';

describe('correlation helpers', () => {
  it('pearson is 1 for a perfect line and -1 for its mirror', () => {
    expect(pearson([1, 2, 3], [2, 4, 6])).toBeCloseTo(1);
    expect(pearson([1, 2, 3], [6, 4, 2])).toBeCloseTo(-1);
    expect(pearson([1, 1, 1], [1, 2, 3])).toBeNaN();
  });

  it('ranks share ties, and spearman only sees order', () => {
    expect(ranks([10, 20, 20, 5])).toEqual([2, 3.5, 3.5, 1]);
    expect(spearman([1, 2, 3, 4], [1, 10, 100, 1000])).toBeCloseTo(1);
  });
});

describe('inheritance', () => {
  // Intent a: teacher right on training rows, student right on test. Intent b: teacher wrong, student wrong the same way.
  const train = [
    { gold: 'a', teacher: 'a' },
    { gold: 'a', teacher: 'a' },
    { gold: 'b', teacher: 'c' },
    { gold: 'b', teacher: 'b' },
    { gold: 'c', teacher: 'c' },
  ];
  const test = [
    { gold: 'a', student: 'a', teacher: 'a' },
    { gold: 'b', student: 'c', teacher: 'c' },
    { gold: 'b', student: 'b', teacher: 'b' },
    { gold: 'c', student: 'a', teacher: 'c' },
    { gold: 'c', student: 'b', teacher: 'a' },
  ];

  it('pairs each intent\'s teacher accuracy on train with the student\'s on test', () => {
    const r = inheritance({ train, test });
    expect(r.intents.map((p) => [p.intent, p.teacherTrainAccuracy, p.studentTestAccuracy])).toEqual([
      ['a', 1, 1],
      ['b', 0.5, 0.5],
      ['c', 1, 0],
    ]);
  });

  it('counts student mistakes the teacher shares, label for label', () => {
    expect(inheritance({ train, test }).sharedMistakes).toEqual({ studentWrong: 3, teacherAlsoWrong: 2, sameWrongLabel: 1, teacherRight: 1 });
  });

  it('reports no shared-mistake figures when the teacher has no test answers', () => {
    expect(inheritance({ train, test: test.map(({ teacher: _t, ...r }) => r) }).sharedMistakes).toBeNull();
  });
});
