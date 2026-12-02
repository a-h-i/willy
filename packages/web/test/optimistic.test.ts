import { describe, expect, test } from "bun:test";
import type { LeadCard } from "@willy/shared";
import {
  applyCounts,
  applyMove,
  type LeadListsCache,
  listFor,
  moveCard,
} from "../src/leads/optimistic";

const AT = "2026-12-02T09:00:00.000Z";
const EARLIER = "2026-11-20T09:00:00.000Z";

let n = 0;
const card = (overrides: Partial<LeadCard> = {}): LeadCard => {
  n += 1;
  return {
    companyId: `6f1c2b0e-1d6a-4a7e-9a55-0d0c2f4b8b${String(n).padStart(2, "0")}`,
    name: `Oliver Supplies ${n}`,
    domain: `oliver${n}.example`,
    status: "ready",
    statusReason: null,
    statusAt: EARLIER,
    probablyCold: false,
    score: 50,
    topService: null,
    breakdown: [],
    why: null,
    pitched: [],
    ...overrides,
  };
};

const pages = (...items: LeadCard[][]) => ({
  pages: items.map((list, i) => ({
    items: list,
    nextCursor: i < items.length - 1 ? String(i + 1) : null,
  })),
  pageParams: items.map((_, i) => (i === 0 ? undefined : String(i))),
});

const names = (lists: LeadListsCache, list: keyof LeadListsCache) =>
  lists[list]?.pages.map((p) => p.items.map((c) => c.name)) ?? [];

describe("listFor", () => {
  test("maps each state to the list that shows it", () => {
    expect(listFor("ready")).toBe("ready");
    expect(listFor("contacted")).toBe("contacted");
    expect(listFor("replied")).toBe("inTalks");
    expect(listFor("talking")).toBe("inTalks");
    expect(listFor("won")).toBe("older");
    expect(listFor("lost")).toBe("older");
    expect(listFor("cold")).toBe("older");
    expect(listFor("new")).toBeNull();
    expect(listFor("disqualified")).toBeNull();
    expect(listFor("do_not_contact")).toBeNull();
  });
});

describe("applyMove", () => {
  test("applyMove takes a card from ready to the top of contacted", () => {
    const moving = card({ name: "Biff", probablyCold: true });
    const stays = card({ name: "Happy" });
    const already = card({ name: "Charley", status: "contacted" });
    const lists: LeadListsCache = {
      ready: pages([stays, moving]),
      contacted: pages([already], [card({ name: "Howard", status: "contacted" })]),
    };
    const next = applyMove(lists, moving.companyId, "contacted", AT);
    expect(names(next, "ready")).toEqual([["Happy"]]);
    expect(names(next, "contacted")).toEqual([["Biff", "Charley"], ["Howard"]]);
    const moved = next.contacted?.pages[0]?.items[0];
    expect(moved?.status).toBe("contacted");
    expect(moved?.statusAt).toBe(AT);
    expect(moved?.probablyCold).toBe(false);
    expect(lists.ready?.pages[0]?.items).toHaveLength(2);
  });

  test("a move to won puts it first in older", () => {
    const moving = card({ name: "Biff", status: "talking" });
    const lists: LeadListsCache = {
      inTalks: pages([moving]),
      older: pages([card({ name: "Ben", status: "lost" })]),
    };
    const next = applyMove(lists, moving.companyId, "won", AT);
    expect(names(next, "inTalks")).toEqual([[]]);
    expect(names(next, "older")).toEqual([["Biff", "Ben"]]);
  });

  test("a move to disqualified removes it from every list", () => {
    const moving = card({ name: "Biff", status: "contacted" });
    const lists: LeadListsCache = {
      ready: pages([card({ name: "Happy" })]),
      contacted: pages([moving]),
      inTalks: pages([]),
      older: pages([]),
    };
    const next = applyMove(lists, moving.companyId, "disqualified", AT);
    expect(names(next, "contacted")).toEqual([[]]);
    expect(names(next, "ready")).toEqual([["Happy"]]);
    expect(names(next, "older")).toEqual([[]]);
  });

  test("a move back to ready places the card by score in the first page", () => {
    const moving = card({ name: "Biff", status: "contacted", score: 60 });
    const lists: LeadListsCache = {
      ready: pages([card({ name: "High", score: 80 }), card({ name: "Low", score: 40 })]),
      contacted: pages([moving]),
    };
    const next = applyMove(lists, moving.companyId, "ready", AT);
    expect(names(next, "ready")).toEqual([["High", "Biff", "Low"]]);
  });

  test("a card in no cached list leaves the lists as they are", () => {
    const lists: LeadListsCache = { ready: pages([card({ name: "Happy" })]) };
    const next = applyMove(lists, "6f1c2b0e-1d6a-4a7e-9a55-0d0c2f4b8bff", "contacted", AT);
    expect(next).toEqual(lists);
  });
});

describe("moveCard", () => {
  test("places a card found in another cache into the target list", () => {
    const linda = card({ name: "Linda", status: "won" });
    const lists: LeadListsCache = {
      inTalks: pages([card({ name: "Bernard", status: "talking" })]),
    };
    const next = moveCard(lists, linda, "talking", AT);
    expect(names(next, "inTalks")).toEqual([["Linda", "Bernard"]]);
  });
});

describe("applyCounts", () => {
  const summary = {
    asOf: AT,
    ready: 3,
    newlyReady: 0,
    contacted: 1,
    inTalks: 0,
    older: 2,
    fitting: 0,
    rejections: { below_cutoff: 0, llm_disqualified: 0, no_service_passes: 0 },
    disqualified: 0,
    hidden: 0,
  };

  test("counts one lead out of its list and into the target", () => {
    const next = applyCounts(summary, "ready", "contacted");
    expect([next.ready, next.contacted]).toEqual([2, 2]);
  });

  test("a move off the board only counts it out", () => {
    const next = applyCounts(summary, "older", null);
    expect(next.older).toBe(1);
    expect(next.ready).toBe(3);
  });
});
