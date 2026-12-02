import type { InfiniteData } from "@tanstack/react-query";
import type {
  LeadCard,
  LeadCardPage,
  LeadStatus,
  LeadSummary,
  LifecycleSegment,
  UserStatus,
} from "@willy/shared";

export type ListName = "ready" | "contacted" | "inTalks" | "older";

/** The cached pages of one search's board lists; a list is absent when it is not cached. */
export type LeadListsCache = Partial<Record<ListName, InfiniteData<LeadCardPage>>>;

const LIST_NAMES: ListName[] = ["ready", "contacted", "inTalks", "older"];

/** The board list that shows a lead in `status`, or null when no default list does. */
export function listFor(status: LeadStatus): ListName | null {
  switch (status) {
    case "ready":
      return "ready";
    case "contacted":
      return "contacted";
    case "replied":
    case "talking":
      return "inTalks";
    case "won":
    case "lost":
    case "cold":
      return "older";
    default:
      return null;
  }
}

const withoutCard = (data: InfiniteData<LeadCardPage>, companyId: string) => ({
  ...data,
  pages: data.pages.map((p) => ({ ...p, items: p.items.filter((c) => c.companyId !== companyId) })),
});

function insert(list: ListName, items: LeadCard[], moved: LeadCard): LeadCard[] {
  if (list !== "ready") return [moved, ...items];
  const score = moved.score ?? -1;
  const at = items.findIndex((c) => (c.score ?? -1) < score);
  return at === -1 ? [...items, moved] : [...items.slice(0, at), moved, ...items.slice(at)];
}

/** The card with `companyId` in any of the lists, if cached. */
export function findCard(lists: LeadListsCache, companyId: string): LeadCard | undefined {
  return LIST_NAMES.flatMap((name) => lists[name]?.pages ?? [])
    .flatMap((p) => p.items)
    .find((c) => c.companyId === companyId);
}

/** The lists with `card` moved to `to` at `at`: out of every list and first in the target's first page. */
export function moveCard(
  lists: LeadListsCache,
  card: LeadCard,
  to: UserStatus,
  at: string,
): LeadListsCache {
  const moved: LeadCard = { ...card, status: to, statusAt: at, probablyCold: false };
  const target = listFor(to);
  const next: LeadListsCache = {};
  for (const name of LIST_NAMES) {
    const data = lists[name];
    if (!data) continue;
    const stripped = withoutCard(data, card.companyId);
    const [first, ...rest] = stripped.pages;
    next[name] =
      name === target && first
        ? { ...stripped, pages: [{ ...first, items: insert(name, first.items, moved) }, ...rest] }
        : stripped;
  }
  return next;
}

/** The lists with the lead moved to `to` at `at`: out of its list and first in the target's first page. */
export function applyMove(
  lists: LeadListsCache,
  companyId: string,
  to: UserStatus,
  at: string,
): LeadListsCache {
  const found = findCard(lists, companyId);
  return found ? moveCard(lists, found, to, at) : lists;
}

/** The summary with one lead counted out of `from` and into `to`. */
export function applyCounts(
  summary: LeadSummary,
  from: ListName | null,
  to: ListName | null,
): LeadSummary {
  if (from === to) return summary;
  const next = { ...summary };
  if (from) next[from] = Math.max(0, next[from] - 1);
  if (to) next[to] += 1;
  return next;
}

/** A lifecycle with `to` as the current segment: the visited one, else a new segment with no days. */
export function moveLifecycle(segments: LifecycleSegment[], to: LeadStatus): LifecycleSegment[] {
  const moved = segments.map((s) => ({ ...s, current: s.status === to }));
  return moved.some((s) => s.current) ? moved : [...moved, { status: to, days: 0, current: true }];
}
