import { seededOrder } from '../gate/stats.ts';

// The distillation row set: Banking77 train rows the LLM labels and the students train on. Pure.

export interface LabeledRow {
  id: string;
  label: string;
}

export interface DistillRowSet {
  ids: string[];
  /** Rows per intent in the set. */
  counts: Record<string, number>;
  /** Intents with fewer rows than the even share after exclusions; their deficit went to other intents. */
  shortLabels: Record<string, { available: number; share: number }>;
}

/**
 * Stratified sample of `total` rows: every intent gets floor(total / intents), the remainder goes one row each to
 * intents in a seeded order, and an intent that runs short gives its deficit to the next intents in that order that
 * still have rows. Within an intent, rows are taken in a seeded order of their IDs, so the result does not depend on
 * row order in the CSV. Excluded IDs never appear. IDs come back sorted by intent, then seeded order.
 */
export function buildDistillRows(rows: LabeledRow[], o: { total: number; seed: number; exclude: Set<string> }): DistillRowSet {
  const byLabel = new Map<string, LabeledRow[]>();
  for (const r of rows) {
    if (o.exclude.has(r.id) || !r.label) continue;
    const list = byLabel.get(r.label) ?? [];
    list.push(r);
    byLabel.set(r.label, list);
  }
  const labels = [...byLabel.keys()].sort();
  const available = labels.reduce((n, l) => n + byLabel.get(l)!.length, 0);
  if (o.total > available) throw new Error(`Asked for ${o.total} rows, only ${available} are left after exclusions`);

  const base = Math.floor(o.total / labels.length);
  const quota = new Map(labels.map((l) => [l, Math.min(base, byLabel.get(l)!.length)]));
  const shortLabels: DistillRowSet['shortLabels'] = {};
  for (const l of labels) if (byLabel.get(l)!.length < base) shortLabels[l] = { available: byLabel.get(l)!.length, share: base };

  // Hand out what is left (the remainder plus any deficit) one row at a time, round robin in a seeded label order.
  const order = seededOrder(labels, `${o.seed}:labels`, (l) => l);
  let left = o.total - [...quota.values()].reduce((a, b) => a + b, 0);
  while (left > 0) {
    for (const l of order) {
      if (left === 0) break;
      if (quota.get(l)! < byLabel.get(l)!.length) {
        quota.set(l, quota.get(l)! + 1);
        left--;
      }
    }
  }

  const ids: string[] = [];
  const counts: Record<string, number> = {};
  for (const l of labels) {
    const picked = seededOrder(byLabel.get(l)!, o.seed, (r) => r.id).slice(0, quota.get(l)!);
    counts[l] = picked.length;
    ids.push(...picked.map((r) => r.id));
  }
  return { ids, counts, shortLabels };
}

/** IDs that appear in both lists. */
export function overlap(a: Iterable<string>, b: Iterable<string>): string[] {
  const set = new Set(a);
  return [...new Set(b)].filter((id) => set.has(id));
}
