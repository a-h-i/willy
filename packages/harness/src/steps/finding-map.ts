import type { Finding, FindingMap, JsonValue } from "@willy/shared/engine";

type Resolved = { found: true; value: unknown } | { found: false };

/** Follows an RFC 6901 JSON Pointer into a value. */
function resolve(root: unknown, pointer: string): Resolved {
  let node = root;
  if (pointer === "") return { found: true, value: node };
  for (const raw of pointer.slice(1).split("/")) {
    const key = raw.replaceAll("~1", "/").replaceAll("~0", "~");
    if (Array.isArray(node)) {
      if (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= node.length) return { found: false };
      node = node[Number(key)];
    } else if (node !== null && typeof node === "object" && Object.hasOwn(node, key)) {
      node = (node as Record<string, unknown>)[key];
    } else {
      return { found: false };
    }
  }
  return { found: true, value: node };
}

/** The findings a map reads out of a model's answer; throws naming the kind and pointer that did not resolve. */
export function mapFindings(output: unknown, map: FindingMap, seenAt: string): Finding[] {
  return map.flatMap((entry) => {
    let items: unknown[] = [output];
    if (entry.each !== undefined) {
      const each = resolve(output, entry.each);
      if (!each.found || !Array.isArray(each.value)) {
        throw new Error(
          `finding map ${entry.kind}: each ${entry.each} is not an array in the output`,
        );
      }
      items = each.value;
    }
    return items.map((item): Finding => {
      const required = (name: "value" | "url", pointer: string) => {
        const at = resolve(item, pointer);
        if (!at.found) throw new Error(`finding map ${entry.kind}: ${name} ${pointer} not found`);
        return at.value;
      };
      const quote = entry.quote === undefined ? undefined : resolve(item, entry.quote);
      return {
        kind: entry.kind,
        value: required("value", entry.value) as JsonValue,
        source: {
          url: required("url", entry.url) as string,
          ...(quote?.found ? { quote: quote.value as string } : {}),
        },
        seenAt,
      };
    });
  });
}
