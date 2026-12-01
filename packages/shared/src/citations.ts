/** Display labels of a fit's citations in order of first appearance: signals `s1…`, pages `p1…`. */
export function citationLabels(rationale: { citationKeys: string[] }[]): Map<string, string> {
  const labels = new Map<string, string>();
  let signals = 0;
  let pages = 0;
  for (const key of rationale.flatMap((s) => s.citationKeys)) {
    if (labels.has(key)) continue;
    labels.set(key, key.startsWith("page:") ? `p${++pages}` : `s${++signals}`);
  }
  return labels;
}
