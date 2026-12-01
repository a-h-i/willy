import { expect, test } from "bun:test";
import { ServiceSchema, ServicesBundleSchema } from "../src/services";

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
    rules: [],
    llmThreshold: 25,
  };
  const base = { kind: "willy.services", version: 1, exportedAt: new Date().toISOString() };
  expect(
    ServicesBundleSchema.safeParse({ ...base, services: [s, { ...s, slug: "ab" }] }).success,
  ).toBe(true);
  expect(ServicesBundleSchema.safeParse({ ...base, services: [{ ...s, slug: "a" }] }).success).toBe(
    false,
  );
  expect(ServicesBundleSchema.safeParse({ ...base, services: [s, s] }).success).toBe(false);
  expect(ServicesBundleSchema.safeParse({ ...base, version: 3, services: [s] }).success).toBe(
    false,
  );
});

test("service name must not be blank", () => {
  const s = {
    slug: "aa",
    pitch: "",
    priceNotes: "",
    targetSignals: [],
    disqualifiers: [],
    priorityWeight: 1,
    active: true,
  };
  expect(ServiceSchema.safeParse({ ...s, name: "   " }).success).toBe(false);
  expect(ServiceSchema.safeParse({ ...s, name: " A " })).toMatchObject({
    success: true,
    data: { name: "A" },
  });
});

test("services bundle accepts timestamps with an offset", () => {
  const base = { kind: "willy.services", version: 1, services: [] };
  expect(
    ServicesBundleSchema.safeParse({ ...base, exportedAt: "2026-01-01T00:00:00+00:00" }).success,
  ).toBe(true);
  expect(
    ServicesBundleSchema.safeParse({ ...base, exportedAt: "2026-01-01T02:00:00+02:00" }).success,
  ).toBe(true);
});
