import { expect, test } from "bun:test";
import { STEPS } from "../src/plugins/step-schemas";

test("enrichment results cap pages and signals", () => {
  const page = { url: "https://acme.com/", kind: "home", text: "" };
  const result = (pages: number) => ({
    signals: [],
    pages: Array.from({ length: pages }, () => page),
    links: { careers: [], github: [] },
  });
  expect(STEPS.enrich_pages.result.safeParse(result(20)).success).toBe(true);
  expect(STEPS.enrich_pages.result.safeParse(result(21)).success).toBe(false);
  const signal = {
    type: "tech",
    step: "dns",
    url: "https://acme.com",
    observedAt: "2026-12-01T09:00:00.000Z",
    strength: "weak",
    value: { name: "x" },
  };
  const signals = (n: number) => ({ signals: Array.from({ length: n }, () => signal) });
  expect(STEPS.enrich_dns.result.safeParse(signals(500)).success).toBe(true);
  expect(STEPS.enrich_dns.result.safeParse(signals(501)).success).toBe(false);
});
