const KEPT = new Set(["type", "required", "enum", "const", "$ref", "description"]);
const FORMATS = new Set([
  "date-time",
  "time",
  "date",
  "duration",
  "email",
  "hostname",
  "uri",
  "ipv4",
  "ipv6",
  "uuid",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mapValues(value: unknown, each: (v: unknown) => unknown): unknown {
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, each(v)]));
}

function clean(node: unknown): unknown {
  if (!isRecord(node)) return node;
  if (isRecord(node.not) && Object.keys(node.not).length === 0) return { type: "string" };
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (KEPT.has(key)) out[key] = structuredClone(value);
    else if (key === "format" && typeof value === "string" && FORMATS.has(value)) out[key] = value;
    else if (key === "properties" || key === "$defs") out[key] = mapValues(value, clean);
    else if (key === "items") out[key] = clean(value);
    else if ((key === "anyOf" || key === "allOf") && Array.isArray(value))
      out[key] = value.map(clean);
  }
  if (out.type === "object") out.additionalProperties = false;
  return out;
}

/** A copy of a JSON Schema reduced to the keywords Anthropic's structured outputs accept, every object closed. */
export function structuredSchema(schema: Record<string, unknown>): Record<string, unknown> {
  return clean(schema) as Record<string, unknown>;
}
