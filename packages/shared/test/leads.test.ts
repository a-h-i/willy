import { expect, test } from "bun:test";
import { boardKeyOf } from "../src/board-keys";
import {
  isReady,
  type LeadCard,
  READY_CUTOFF_DEFAULT,
  READY_FILTER_MAX,
  ReadyQuerySchema,
  readyQueryParams,
} from "../src/leads";

test("Ready query params parse back to the same query", () => {
  const q = { q: "acme", foundBy: [crypto.randomUUID()], cutoff: 70 };
  const parsed = ReadyQuerySchema.parse(readyQueryParams(q));
  expect(parsed).toEqual(q);
});

test("an empty Ready query has no params and parses to the default cutoff", () => {
  expect(readyQueryParams({ cutoff: READY_CUTOFF_DEFAULT })).toEqual({});
  expect(ReadyQuerySchema.parse({ q: "  ", foundBy: "" })).toEqual({ cutoff: 50 });
});

test("more than READY_FILTER_MAX finding pipelines is refused", () => {
  const foundBy = Array.from({ length: READY_FILTER_MAX + 1 }, () => crypto.randomUUID()).join(",");
  expect(ReadyQuerySchema.safeParse({ foundBy }).success).toBe(false);
});

test("a cutoff is a whole number from 0 to 100", () => {
  expect(ReadyQuerySchema.parse({ cutoff: "0" }).cutoff).toBe(0);
  expect(ReadyQuerySchema.parse({ cutoff: "100" }).cutoff).toBe(100);
  for (const cutoff of ["101", "-1", "4.5", "x"]) {
    expect(ReadyQuerySchema.safeParse({ cutoff }).success).toBe(false);
  }
});

const card = (status: LeadCard["status"], scores: [number, boolean][]): LeadCard => ({
  companyId: crypto.randomUUID(),
  name: "Acme",
  domain: "acme.example",
  status,
  statusAt: "2026-12-01T10:00:00.000Z",
  readyAt: null,
  lastActivityAt: "2026-12-01T10:00:00.000Z",
  prospect: false,
  probablyCold: false,
  pitched: [],
  firstFoundBy: null,
  otherFoundBy: 0,
  latestEntry: null,
  readiness: scores.map(([score, disqualified], i) => ({
    service: { slug: `s${i}`, name: `S${i}` },
    score,
    disqualified,
  })),
});

test("a lead is Ready when a person moved it there, or when it is new and its best score not disqualified reaches the cutoff", () => {
  expect(isReady(card("ready", []), 50)).toBe(true);
  expect(isReady(card("new", [[50, false]]), 50)).toBe(true);
  expect(isReady(card("new", [[49, false]]), 50)).toBe(false);
  expect(
    isReady(
      card("new", [
        [90, true],
        [10, false],
      ]),
      50,
    ),
  ).toBe(false);
  expect(isReady(card("contacted", [[90, false]]), 50)).toBe(false);
});

test("a Ready card's board key is its best score not disqualified, -1 with none, then its company id", () => {
  const scored = card("new", [
    [90, true],
    [60, false],
    [70, false],
  ]);
  expect(boardKeyOf("ready", scored)).toEqual([70, scored.companyId]);
  const none = card("ready", [[0, true]]);
  expect(boardKeyOf("ready", none)).toEqual([-1, none.companyId]);
});
