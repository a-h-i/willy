import { expect, test } from "bun:test";
import type { Finding } from "@willy/shared/engine";
import { cleanFindings } from "../src/plugins/clean";

test("a finding the schema still refuses is dropped and counted, the rest are kept", () => {
  const at = "2026-12-01T00:00:00.000Z";
  const good: Finding = { kind: "a.b", value: 1, source: { url: "https://a.example" }, seenAt: at };
  const bad: Finding = { ...good, source: { url: `https://a.example/${"a".repeat(2100)}` } };
  const logs: string[] = [];
  expect(cleanFindings([bad, good], (msg) => void logs.push(msg))).toEqual([good]);
  expect(logs).toEqual(["1 refused findings dropped"]);
});
