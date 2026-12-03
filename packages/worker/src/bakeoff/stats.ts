function averageRanks(values: number[]): number[] {
  const order = values.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v);
  const ranks = new Array<number>(values.length);
  let start = 0;
  while (start < order.length) {
    let end = start;
    while (end + 1 < order.length && order[end + 1]?.v === order[start]?.v) end++;
    for (let k = start; k <= end; k++) ranks[order[k]?.i ?? 0] = (start + end) / 2 + 1;
    start = end + 1;
  }
  return ranks;
}

/** Spearman rank correlation with average ranks for ties; 0 when either series is constant. */
export function spearman(a: number[], b: number[]): number {
  const ra = averageRanks(a);
  const rb = averageRanks(b);
  const n = ra.length;
  const mean = (n + 1) / 2;
  let cov = 0;
  let va = 0;
  let vb = 0;
  for (let i = 0; i < n; i++) {
    const da = (ra[i] ?? 0) - mean;
    const db = (rb[i] ?? 0) - mean;
    cov += da * db;
    va += da * da;
    vb += db * db;
  }
  return va === 0 || vb === 0 ? 0 : cov / Math.sqrt(va * vb);
}

/** The share of positions where both lists hold an equal value. */
export function agreement<T>(a: T[], b: T[]): number {
  if (a.length === 0) return 0;
  return a.filter((v, i) => v === b[i]).length / a.length;
}

/** The most common value and the share of the values it holds. */
export function largestShare(values: number[]): { value: number; share: number } {
  const counts = new Map<number, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  let best = { value: 0, count: 0 };
  for (const [value, count] of counts) {
    if (count > best.count || (count === best.count && value < best.value)) best = { value, count };
  }
  return { value: best.value, share: values.length ? best.count / values.length : 0 };
}

/** The lowest score that leaves about `readyShare` of the scores at or above it. */
export function proposeCutoff(scores: number[], readyShare: number): number {
  if (scores.length === 0) return 0;
  const sorted = [...scores].sort((x, y) => y - x);
  const ready = Math.min(
    sorted.length,
    Math.max(1, Math.ceil(Math.round(sorted.length * readyShare * 1e9) / 1e9)),
  );
  return sorted[ready - 1] ?? 0;
}
