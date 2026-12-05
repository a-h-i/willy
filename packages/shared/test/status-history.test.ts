import { describe, expect, test } from "bun:test";
import { checkExpression, type EvalSignal, evaluateRules } from "../src/cel";
import type { Rule } from "../src/rules";
import { renderSignalValue } from "../src/signal-text";
import { type Signal, SignalSchema, signalKey } from "../src/signals";

const NOW = new Date("2026-12-05T12:00:00Z");

const value = (over: Record<string, unknown> = {}) => ({
  vendor: "statuspage",
  incidents30: 2,
  incidents90: 4,
  lastIncidentDays: 12,
  longestHours90: 5,
  ...over,
});

const signalOf = (v: Record<string, unknown>) => ({
  type: "status_history",
  step: "status",
  url: "https://status.acme.example/",
  observedAt: "2026-12-05T12:00:00.000Z",
  strength: "strong",
  value: v,
});

const evalSignal = (v: Record<string, unknown>): EvalSignal => ({
  key: signalKey({
    type: "status_history",
    url: "https://status.acme.example/",
    value: v as never,
  }),
  type: "status_history",
  step: "status",
  strength: "strong",
  url: "https://status.acme.example/",
  observedAt: "2026-12-05T12:00:00Z",
  firstSeenAt: "2026-12-05T12:00:00Z",
  value: v as EvalSignal["value"],
});

const rule = (filter: string): Rule => ({
  kind: "signal",
  id: "r",
  label: "r",
  filter,
  test: { op: "exists" },
  effect: { points: 30 },
});

const run = (filter: string, v: Record<string, unknown>, onError = () => {}) =>
  evaluateRules([rule(filter)], 25, [evalSignal(v)], {}, {}, NOW, onError);

describe("status_history", () => {
  test("a status_history signal parses with null lastIncidentDays and longestHours90", () => {
    const ok = SignalSchema.safeParse(
      signalOf(value({ lastIncidentDays: null, longestHours90: null })),
    );
    expect(ok.success).toBe(true);
    const bad = SignalSchema.safeParse(signalOf(value({ incidents90: -1 })));
    expect(bad.success).toBe(false);
    expect(bad.error?.issues.map((i) => i.path.join("."))).toContain("value.incidents90");
  });

  test("a rule reads incidents90 and lastIncidentDays", () => {
    const f = `s.type == "status_history" && s.value.incidents90 >= 3`;
    expect(run(f, value({ incidents90: 4 })).matches.length > 0).toBe(true);
    expect(run(f, value({ incidents90: 2 })).matches.length > 0).toBe(false);
    expect(
      run(`s.value.lastIncidentDays <= 30`, value({ lastIncidentDays: 12 })).matches.length > 0,
    ).toBe(true);
  });

  test("a rule on a null longestHours90 misses without an error", () => {
    let errors = 0;
    const result = run(`s.value.longestHours90 >= 4`, value({ longestHours90: null }), () => {
      errors++;
    });
    expect(result.matches.length > 0).toBe(false);
    expect(errors).toBe(0);
  });

  test("checkRule accepts the new fields", () => {
    for (const field of ["incidents30", "incidents90", "lastIncidentDays", "longestHours90"])
      expect(checkExpression("signal", `s.value.${field} >= 1`)).toEqual({ ok: true });
  });

  test("the renderer leaves out null parts", () => {
    const text = renderSignalValue(
      signalOf(
        value({
          vendor: "incidentio",
          incidents30: 1,
          incidents90: 3,
          lastIncidentDays: 5,
          longestHours90: null,
        }),
      ) as Signal,
    );
    expect(text).toContain("incident.io");
    expect(text).toContain("3 incidents in 90 days");
    expect(text).toContain("1 in 30");
    expect(text).not.toContain("longest");
  });

  test("one status_history per company", () => {
    const key = (v: Record<string, unknown>) =>
      signalKey({ type: "status_history", url: "https://x.example/", value: v as never });
    expect(key(value())).toBe(key(value({ vendor: "betterstack", incidents90: 9 })));
  });
});
