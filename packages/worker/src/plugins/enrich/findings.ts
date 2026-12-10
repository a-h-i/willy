import type { Signal } from "@willy/shared";
import { type Finding, FindingSchema, type JsonValue } from "@willy/shared/engine";

const MAX_QUOTE = 500;

/** Whether a finding may cite the URL (http(s), at most 2048). */
export const isCitable = (url: string | null | undefined): url is string =>
  !!url && FindingSchema.shape.source.shape.url.safeParse(url).success;

/** The URL when it is one a finding may cite, else the fallback. */
export function citableUrl(url: string | null | undefined, fallback: string): string {
  return isCitable(url) ? url : fallback;
}

/** A list finding of the items a finding may cite, citing the first of them or the fallback. */
export function itemsFinding<T extends { url: string }>(
  kind: string,
  items: T[],
  fallback: string,
  seenAt: string,
): Finding {
  const citable = items.filter((item) => isCitable(item.url));
  return finding(kind, { items: citable }, { url: citable[0]?.url ?? fallback }, seenAt);
}

/** A finding whose value is cut down to plain JSON. */
export function finding(
  kind: string,
  value: unknown,
  source: { url: string; quote?: string },
  seenAt: string,
): Finding {
  const quote = source.quote?.slice(0, MAX_QUOTE);
  return {
    kind,
    value: JSON.parse(JSON.stringify(value)) as JsonValue,
    source: { url: source.url, ...(quote ? { quote } : {}) },
    seenAt,
  };
}

export interface SignalMapping {
  /** The kind prefix: the tool's name after its first dot. */
  group: string;
  /** Signal types that carry one value per result. */
  single: readonly string[];
  /** List types the tool always answers: absent from the result, they are reported empty. */
  owned: readonly string[];
  fallbackUrl: string;
  now: Date;
  log?: (msg: string) => void;
}

const itemOf = (signal: Signal, url: string) => ({
  ...signal.value,
  url,
  strength: signal.strength,
  ...(signal.evidence ? { evidence: signal.evidence } : {}),
});

/** One finding per signal type: a `single` type's value with its strength, any other type as the list of its signals. */
export function signalsToFindings(signals: readonly Signal[], mapping: SignalMapping): Finding[] {
  const { group, fallbackUrl } = mapping;
  const byType = new Map<string, Signal[]>();
  for (const signal of signals) {
    const same = byType.get(signal.type);
    if (same) same.push(signal);
    else byType.set(signal.type, [signal]);
  }
  const findings: Finding[] = [];
  for (const [type, same] of byType) {
    const kind = `${group}.${type}`;
    const first = same[0] as Signal;
    if (mapping.single.includes(type)) {
      if (same.length > 1) mapping.log?.(`${kind}: ${same.length - 1} further signal dropped`);
      findings.push(
        finding(
          kind,
          { ...first.value, strength: first.strength },
          { url: citableUrl(first.url, fallbackUrl), quote: first.evidence },
          first.observedAt,
        ),
      );
      continue;
    }
    const urls = same.map((s) => citableUrl(s.url, fallbackUrl));
    const newest = same
      .map((s) => s.observedAt)
      .sort()
      .at(-1) as string;
    findings.push(
      finding(
        kind,
        { items: same.map((s, i) => itemOf(s, urls[i] as string)) },
        { url: urls[0] as string },
        newest,
      ),
    );
  }
  for (const type of mapping.owned) {
    if (byType.has(type)) continue;
    findings.push(
      finding(`${group}.${type}`, { items: [] }, { url: fallbackUrl }, mapping.now.toISOString()),
    );
  }
  return findings;
}
