/** Whether a citation key names a web source of a research brief. */
export const isWebKey = (key: string): boolean => key.startsWith("web:");

/** Display labels of a fit's citations in order of first appearance: signals `s1…`, pages `p1…`, web sources `w1…`. */
export function citationLabels(rationale: { citationKeys: string[] }[]): Map<string, string> {
  const labels = new Map<string, string>();
  const counts = { s: 0, p: 0, w: 0 };
  for (const key of rationale.flatMap((s) => s.citationKeys)) {
    if (labels.has(key)) continue;
    const prefix = key.startsWith("page:") ? "p" : isWebKey(key) ? "w" : "s";
    labels.set(key, `${prefix}${++counts[prefix]}`);
  }
  return labels;
}
