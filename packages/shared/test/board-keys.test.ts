import { describe, expect, test } from "bun:test";
import { boardKeyOf, compareBoardKeys, type LeadCard } from "../src";

const card = (over: Partial<LeadCard>): LeadCard => ({
  companyId: "00000000-0000-4000-8000-000000000001",
  name: "Loman",
  domain: "loman.example",
  status: "talking",
  statusReason: null,
  statusAt: "2026-12-01T10:00:00.000Z",
  lastActivityAt: "2026-12-01T10:00:00.000Z",
  prospect: false,
  probablyCold: false,
  score: null,
  topService: null,
  breakdown: [],
  why: null,
  pitched: [],
  firstSource: null,
  otherSources: 0,
  notResearched: false,
  latestEntry: null,
  ...over,
});

const sorted = (list: Parameters<typeof boardKeyOf>[0], cards: LeadCard[]) =>
  [...cards]
    .sort((a, b) => compareBoardKeys(boardKeyOf(list, a), boardKeyOf(list, b)))
    .map((c) => c.name);

describe("boardKeyOf", () => {
  test("orders In Talks talking first, then by last activity", () => {
    const cards = [
      card({ name: "replied-new", status: "replied", lastActivityAt: "2026-12-03T00:00:00.000Z" }),
      card({ name: "talking-old", status: "talking", lastActivityAt: "2026-12-01T00:00:00.000Z" }),
      card({ name: "talking-new", status: "talking", lastActivityAt: "2026-12-02T00:00:00.000Z" }),
      card({ name: "replied-old", status: "replied", lastActivityAt: "2026-12-02T00:00:00.000Z" }),
    ];
    expect(sorted("inTalks", cards)).toEqual([
      "talking-new",
      "talking-old",
      "replied-new",
      "replied-old",
    ]);
  });

  test("orders Ready by score, a lead without one last, ties by company id", () => {
    const cards = [
      card({ name: "none", score: null }),
      card({ name: "low", score: 10, companyId: "00000000-0000-4000-8000-000000000002" }),
      card({ name: "high", score: 90 }),
      card({ name: "low-first", score: 10, companyId: "00000000-0000-4000-8000-000000000003" }),
    ];
    expect(sorted("ready", cards)).toEqual(["high", "low-first", "low", "none"]);
  });

  test("orders Contacted and Older by the newest status change", () => {
    const cards = [
      card({ name: "old", statusAt: "2026-12-01T00:00:00.000Z" }),
      card({ name: "new", statusAt: "2026-12-02T00:00:00.000Z" }),
    ];
    expect(sorted("contacted", cards)).toEqual(["new", "old"]);
    expect(sorted("older", cards)).toEqual(["new", "old"]);
  });
});
