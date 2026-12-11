import { describe, expect, test } from "bun:test";
import { boardKeyOf, compareBoardKeys, type LeadCard } from "../src";

const card = (over: Partial<LeadCard>): LeadCard => ({
  companyId: "00000000-0000-4000-8000-000000000001",
  name: "Loman",
  domain: "loman.example",
  status: "talking",
  statusAt: "2026-12-01T10:00:00.000Z",
  readyAt: null,
  lastActivityAt: "2026-12-01T10:00:00.000Z",
  prospect: false,
  probablyCold: false,
  pitched: [],
  firstFoundBy: null,
  otherFoundBy: 0,
  latestEntry: null,
  readiness: [],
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

  test("orders Ready by the best score not disqualified, no score last, ties by company id", () => {
    const score = (n: number, disqualified = false) => ({
      service: { slug: "audit", name: "Audit" },
      score: n,
      disqualified,
    });
    const cards = [
      card({ name: "none", statusAt: "2026-12-02T00:00:00.000Z" }),
      card({ name: "sixty", readiness: [score(60)] }),
      card({
        name: "dq",
        readiness: [score(90, true)],
        companyId: "00000000-0000-4000-8000-000000000000",
      }),
      card({
        name: "sixty-later-id",
        readiness: [score(60)],
        companyId: "00000000-0000-4000-8000-000000000002",
      }),
    ];
    expect(sorted("ready", cards)).toEqual(["sixty-later-id", "sixty", "none", "dq"]);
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
