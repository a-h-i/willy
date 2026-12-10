import { describe, expect, test } from "bun:test";
import { SignalSchema } from "../src/signals";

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
});
