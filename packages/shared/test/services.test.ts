import { expect, test } from "bun:test";
import { ServicesBundleSchema } from "../src/services";

test("services bundle rejects duplicate slugs and unknown versions", () => {
  const s = {
    slug: "aa",
    name: "A",
    pitch: "",
    priceNotes: "",
    targetSignals: [],
    disqualifiers: [],
    priorityWeight: 0.5,
    active: true,
  };
  const base = { kind: "willy.services", version: 1, exportedAt: new Date().toISOString() };
  expect(
    ServicesBundleSchema.safeParse({ ...base, services: [s, { ...s, slug: "ab" }] }).success,
  ).toBe(true);
  expect(ServicesBundleSchema.safeParse({ ...base, services: [{ ...s, slug: "a" }] }).success).toBe(
    false,
  );
  expect(ServicesBundleSchema.safeParse({ ...base, services: [s, s] }).success).toBe(false);
  expect(ServicesBundleSchema.safeParse({ ...base, version: 2, services: [s] }).success).toBe(
    false,
  );
});
