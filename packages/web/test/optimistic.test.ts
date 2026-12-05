import { describe, expect, test } from "bun:test";
import type { LeadCard } from "@willy/shared";
import {
  applyCounts,
  type LeadListsCache,
  listFor,
  moveCard,
  overlayList,
  overlaySummary,
  type ShownMove,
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
    lastActivityAt: EARLIER,
    prospect: true,
    probablyCold: false,
    score: 50,
    topService: null,
    breakdown: [],
    why: null,
    pitched: [],
    firstSource: null,
    otherSources: 0,
    notResearched: false,
    latestEntry: null,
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

describe("moveCard", () => {
  test("moveCard takes a card from ready to the top of contacted", () => {
    const moving = card({ name: "Biff", probablyCold: true });
    const stays = card({ name: "Happy" });
    const already = card({ name: "Charley", status: "contacted" });
    const lists: LeadListsCache = {
      ready: pages([stays, moving]),
      contacted: pages([already], [card({ name: "Howard", status: "contacted" })]),
    };
    const next = moveCard(lists, moving, "contacted", AT);
    expect(names(next, "ready")).toEqual([["Happy"]]);
    expect(names(next, "contacted")).toEqual([["Biff", "Charley"], ["Howard"]]);
    const moved = next.contacted?.pages[0]?.items[0];
    expect(moved?.status).toBe("contacted");
    expect(moved?.statusAt).toBe(AT);
    expect(moved?.probablyCold).toBe(false);
    expect(lists.ready?.pages[0]?.items).toHaveLength(2);
  });

  test("a card moved to ready is a prospect, to contacted is not, and to cold stays what it was", () => {
    const lead = card({ name: "Charley", status: "contacted", prospect: false });
    const lists: LeadListsCache = { contacted: pages([lead]), ready: pages([]) };
    expect(moveCard(lists, lead, "ready", AT).ready?.pages[0]?.items[0]?.prospect).toBe(true);
    const fresh = card({ name: "Biff" });
    const fromReady: LeadListsCache = { ready: pages([fresh]), contacted: pages([]) };
    expect(
      moveCard(fromReady, fresh, "contacted", AT).contacted?.pages[0]?.items[0]?.prospect,
    ).toBe(false);
    const older: LeadListsCache = { contacted: pages([lead]), older: pages([]) };
    expect(moveCard(older, lead, "cold", AT).older?.pages[0]?.items[0]?.prospect).toBe(false);
  });

  test("a move to won puts it first in older", () => {
    const moving = card({ name: "Biff", status: "talking" });
    const lists: LeadListsCache = {
      inTalks: pages([moving]),
      older: pages([card({ name: "Ben", status: "lost" })]),
    };
    const next = moveCard(lists, moving, "won", AT);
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
    const next = moveCard(lists, moving, "disqualified", AT);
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
    const next = moveCard(lists, moving, "ready", AT);
    expect(names(next, "ready")).toEqual([["High", "Biff", "Low"]]);
  });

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

describe("overlays", () => {
  const shown = (moving: LeadCard, confirmedAt: number | null): ShownMove => ({
    id: 1,
    companyId: moving.companyId,
    from: moving.status,
    to: "contacted",
    at: AT,
    card: moving,
    confirmedAt,
  });

  test("a held move shows on lists read after it, even one that never had the card", () => {
    const moving = card({ name: "Biff" });
    const ready = overlayList(
      "ready",
      pages([moving, card({ name: "Happy" })]),
      [shown(moving, null)],
      5,
    );
    const contacted = overlayList("contacted", pages([]), [shown(moving, null)], 5);
    expect(ready?.pages[0]?.items.map((c) => c.name)).toEqual(["Happy"]);
    expect(contacted?.pages[0]?.items.map((c) => [c.name, c.status])).toEqual([
      ["Biff", "contacted"],
    ]);
  });

  test("a confirmed move shows only on reads older than its confirmation", () => {
    const moving = card({ name: "Biff" });
    const move = [shown(moving, 100)];
    expect(overlayList("ready", pages([moving]), move, 99)?.pages[0]?.items).toEqual([]);
    expect(overlayList("ready", pages([moving]), move, 100)?.pages[0]?.items).toEqual([moving]);
  });

  test("the summary counts a shown move once, and not on reads after its confirmation", () => {
    const summary = {
      asOf: AT,
      ready: 3,
      newlyReady: 0,
      contacted: 1,
      inTalks: 0,
      older: 0,
      fitting: 0,
      rejections: { below_cutoff: 0, llm_disqualified: 0, no_service_passes: 0 },
      disqualified: 0,
      hidden: 0,
    };
    const move = [shown(card(), 100)];
    expect(overlaySummary(summary, move, 50)).toMatchObject({ ready: 2, contacted: 2 });
    expect(overlaySummary(summary, move, 150)).toMatchObject({ ready: 3, contacted: 1 });
  });
});
