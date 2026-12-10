import { type Finding, FindingSchema, type JsonValue, type StepResult } from "@willy/shared/engine";

/** The value with NUL removed from every string and key. */
export function withoutNul(value: JsonValue): JsonValue {
  if (typeof value === "string") return value.replaceAll("\0", "");
  if (Array.isArray(value)) return value.map(withoutNul);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, v]) => [key.replaceAll("\0", ""), withoutNul(v)]),
    );
  }
  return value;
}

/** The findings with NUL removed, less those the finding schema still refuses, which are counted in the log. */
export function cleanFindings(findings: Finding[], log: (msg: string) => void): Finding[] {
  const kept = findings
    .map((f) => ({
      ...f,
      value: withoutNul(f.value),
      source: {
        ...f.source,
        ...(f.source.quote === undefined ? {} : { quote: f.source.quote.replaceAll("\0", "") }),
      },
    }))
    .filter((f) => FindingSchema.safeParse(f).success);
  if (kept.length < findings.length)
    log(`${findings.length - kept.length} refused findings dropped`);
  return kept;
}

/** The result with its findings cleaned. */
export const cleanResult = (result: StepResult, log: (msg: string) => void): StepResult => ({
  ...result,
  findings: cleanFindings(result.findings, log),
});
