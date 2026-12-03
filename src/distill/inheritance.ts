// How much of the teacher's labelling error the student inherits. Pure, no API calls.
//
// 1. Per intent: the teacher's label accuracy on the training rows vs the student's accuracy on the test rows, and the
//    correlation across intents (Pearson and Spearman).
// 2. Shared mistakes: on test rows where the student is wrong, how often its wrong label is the one the teacher gives
//    the same row. Needs the teacher's answers on the test split (only Haiku has them: tier A).

export interface IntentPoint {
  intent: string;
  teacherTrainAccuracy: number;
  trainRows: number;
  studentTestAccuracy: number;
  testRows: number;
}

export interface Inheritance {
  intents: IntentPoint[];
  pearson: number;
  spearman: number;
  /** null when the teacher has no answers on the test split. */
  sharedMistakes: null | {
    studentWrong: number;
    /** Student wrong and the teacher wrong on the same row. */
    teacherAlsoWrong: number;
    /** Student wrong with exactly the teacher's wrong label. */
    sameWrongLabel: number;
    /** What matching would look like by chance: student wrong rows where the teacher was right. */
    teacherRight: number;
  };
}

export function pearson(xs: number[], ys: number[]): number {
  const n = xs.length;
  if (n < 2) return NaN;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    sxy += (xs[i]! - mx) * (ys[i]! - my);
    sxx += (xs[i]! - mx) ** 2;
    syy += (ys[i]! - my) ** 2;
  }
  return sxx && syy ? sxy / Math.sqrt(sxx * syy) : NaN;
}

/** Average ranks (ties share the mean rank), 1-based. */
export function ranks(xs: number[]): number[] {
  const order = xs.map((x, i) => ({ x, i })).sort((a, b) => a.x - b.x);
  const r = new Array<number>(xs.length);
  for (let s = 0; s < order.length; ) {
    let e = s;
    while (e + 1 < order.length && order[e + 1]!.x === order[s]!.x) e++;
    for (let k = s; k <= e; k++) r[order[k]!.i] = (s + e) / 2 + 1;
    s = e + 1;
  }
  return r;
}

export const spearman = (xs: number[], ys: number[]): number => pearson(ranks(xs), ranks(ys));

export function inheritance(o: {
  /** Training rows: gold and the teacher's label. */
  train: Array<{ gold: string; teacher: string | null }>;
  /** Test rows: gold, the student's label and (when known) the teacher's label on the same row. */
  test: Array<{ gold: string; student: string | null; teacher?: string | null }>;
}): Inheritance {
  const acc = (rows: Array<{ gold: string; ok: boolean }>) => {
    const m = new Map<string, { n: number; right: number }>();
    for (const r of rows) {
      const c = m.get(r.gold) ?? { n: 0, right: 0 };
      c.n++;
      if (r.ok) c.right++;
      m.set(r.gold, c);
    }
    return m;
  };
  const tr = acc(o.train.map((r) => ({ gold: r.gold, ok: r.teacher === r.gold })));
  const te = acc(o.test.map((r) => ({ gold: r.gold, ok: r.student === r.gold })));
  const intents = [...tr.keys()]
    .filter((i) => te.has(i))
    .sort()
    .map((intent) => ({
      intent,
      teacherTrainAccuracy: tr.get(intent)!.right / tr.get(intent)!.n,
      trainRows: tr.get(intent)!.n,
      studentTestAccuracy: te.get(intent)!.right / te.get(intent)!.n,
      testRows: te.get(intent)!.n,
    }));
  const xs = intents.map((p) => p.teacherTrainAccuracy);
  const ys = intents.map((p) => p.studentTestAccuracy);

  const withTeacher = o.test.filter((r) => r.teacher !== undefined);
  let shared: Inheritance['sharedMistakes'] = null;
  if (withTeacher.length === o.test.length && o.test.length) {
    const wrong = o.test.filter((r) => r.student !== r.gold);
    shared = {
      studentWrong: wrong.length,
      teacherAlsoWrong: wrong.filter((r) => r.teacher !== r.gold).length,
      sameWrongLabel: wrong.filter((r) => r.teacher !== r.gold && r.teacher === r.student).length,
      teacherRight: wrong.filter((r) => r.teacher === r.gold).length,
    };
  }
  return { intents, pearson: pearson(xs, ys), spearman: spearman(xs, ys), sharedMistakes: shared };
}
