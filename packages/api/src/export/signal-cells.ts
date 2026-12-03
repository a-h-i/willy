import { renderSignalValue, type Signal, SignalSchema } from "@willy/shared";

export interface SignalField {
  field: string;
  item_no: number | null;
  value: string | number | boolean;
}

/** A signal's value as one line of text that never lists keywords or languages. */
export function signalSummary(signal: Signal): string {
  switch (signal.type) {
    case "job_post":
      return `${signal.value.title}${signal.value.location ? ` — ${signal.value.location}` : ""}`;
    case "github_org":
      return `${signal.value.login}: ${signal.value.publicRepos} repos`;
    case "tender":
      return signal.value.title;
    default:
      return renderSignalValue(signal);
  }
}

function schemaOrder(type: Signal["type"]): string[] {
  const option = SignalSchema.options.find((o) => o.shape.type.value === type);
  const shape = (option?.shape.value as { shape?: Record<string, unknown> } | undefined)?.shape;
  return shape ? Object.keys(shape) : [];
}

type Scalar = string | number | boolean;

function collect(field: string, value: unknown, itemNo: number | null, out: SignalField[]): void {
  if (value === undefined || value === null) return;
  if (Array.isArray(value)) {
    for (const [i, item] of value.entries()) collect(field, item, i + 1, out);
  } else if (typeof value === "object") {
    for (const [key, child] of Object.entries(value))
      collect(`${field}.${key}`, child, itemNo, out);
  } else {
    out.push({ field, item_no: itemNo, value: value as Scalar });
  }
}

/** One entry per scalar field of the value in schema order, one per list item, nested objects as `parent.child`. */
export function signalFields(signal: Signal): SignalField[] {
  const value = signal.value as Record<string, unknown>;
  const order = schemaOrder(signal.type);
  const keys = [
    ...order.filter((k) => k in value),
    ...Object.keys(value).filter((k) => !order.includes(k)),
  ];
  const out: SignalField[] = [];
  for (const key of keys) collect(key, value[key], null, out);
  return out;
}
