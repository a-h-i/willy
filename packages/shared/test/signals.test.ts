import { expect, test } from "bun:test";
import { SignalSchema } from "../src/signals";

const base = {
  step: "dns",
  url: "https://example.com",
  observedAt: "2026-01-01T00:00:00.000Z",
  strength: "strong",
};

test("signal union accepts a valid signal", () => {
  expect(
    SignalSchema.safeParse({ ...base, type: "mx_provider", value: { provider: "google" } }).success,
  ).toBe(true);
});

test("signal union rejects unknown type and wrong value shape", () => {
  expect(SignalSchema.safeParse({ ...base, type: "nope", value: {} }).success).toBe(false);
  expect(
    SignalSchema.safeParse({ ...base, type: "mx_provider", value: { vendor: "x" } }).success,
  ).toBe(false);
  expect(
    SignalSchema.safeParse({
      ...base,
      type: "job_post",
      value: { board: "indeed", title: "t", keywords: [] },
    }).success,
  ).toBe(false);
});
