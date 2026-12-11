import type { InfiniteData } from "@tanstack/react-query";
import {
  boardKeyOf,
  compareBoardKeys,
  type LeadCard,
  type LeadCardPage,
  type LeadDetail,
  type LeadStatus,
  type LeadSummary,
  type LifecycleSegment,
  type UserStatus,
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

/** The card first in the first page, or in the place the Ready board's score order gives it, or not at all when that is past the loaded pages. */
function insert(
  data: InfiniteData<LeadCardPage>,
  name: ListName,
  moved: LeadCard,
): InfiniteData<LeadCardPage> {
  const [first, ...rest] = data.pages;
  if (!first) return data;
  if (name !== "ready")
    return { ...data, pages: [{ ...first, items: [moved, ...first.items] }, ...rest] };
  const key = boardKeyOf("ready", moved);
  const at = data.pages
    .flatMap((p, pageIndex) => p.items.map((c, index) => ({ pageIndex, index, c })))
    .find(({ c }) => compareBoardKeys(key, boardKeyOf("ready", c)) < 0);
  const last = data.pages.length - 1;
  const place =
    at ?? (data.pages[last]?.nextCursor ? undefined : { pageIndex: last, index: Infinity });
  if (!place) return data;
  return {
    ...data,
    pages: data.pages.map((p, i) =>
      i === place.pageIndex
        ? { ...p, items: [...p.items.slice(0, place.index), moved, ...p.items.slice(place.index)] }
        : p,
    ),
  };
}

/** The card with `companyId` in any of the lists, if cached. */
export function findCard(lists: LeadListsCache, companyId: string): LeadCard | undefined {
  return LIST_NAMES.flatMap((name) => lists[name]?.pages ?? [])
    .flatMap((p) => p.items)
    .find((c) => c.companyId === companyId);
}

/** Whether a lead is a prospect after a user's move to `to`: a move back to ready makes it one, cold keeps what it was. */
export const prospectAfter = (prospect: boolean, to: UserStatus): boolean =>
  to === "ready" || (to === "cold" && prospect);

/** The lists with `card` moved to `to` at `at`: out of every list and first in the target's first page. */
export function moveCard(
  lists: LeadListsCache,
  card: LeadCard,
  to: UserStatus,
  at: string,
): LeadListsCache {
  const moved: LeadCard = {
    ...card,
    status: to,
    statusAt: at,
    prospect: prospectAfter(card.prospect, to),
    probablyCold: false,
  };
  const target = listFor(to);
  const next: LeadListsCache = {};
  for (const name of LIST_NAMES) {
    const data = lists[name];
    if (!data) continue;
    const stripped = withoutCard(data, card.companyId);
    next[name] = name === target ? insert(stripped, name, moved) : stripped;
  }
  return next;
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

/** A move shown before every read has it: held, being sent, or confirmed by the server at `confirmedAt`. */
export interface ShownMove {
  id: number;
  companyId: string;
  from: LeadStatus;
  /** The list that showed the lead when it moved. */
  fromList: ListName | null;
  to: UserStatus;
  at: string;
  card: LeadCard | undefined;
  confirmedAt: number | null;
}

/** Whether a read last updated at `updatedAt` predates the server having `move`. */
const shows = (move: ShownMove, updatedAt: number) =>
  move.confirmedAt === null || updatedAt < move.confirmedAt;

/** One list's pages with the shown moves on top. */
export function overlayList(
  name: ListName,
  data: InfiniteData<LeadCardPage> | undefined,
  moves: readonly ShownMove[],
  updatedAt: number,
): InfiniteData<LeadCardPage> | undefined {
  let out = data;
  for (const move of moves) {
    if (!out || !shows(move, updatedAt)) continue;
    const card = findCard({ [name]: out }, move.companyId) ?? move.card;
    out = card
      ? moveCard({ [name]: out }, card, move.to, move.at)[name]
      : withoutCard(out, move.companyId);
  }
  return out;
}

/** The summary with the shown moves counted. */
export function overlaySummary(
  summary: LeadSummary | undefined,
  moves: readonly ShownMove[],
  updatedAt: number,
): LeadSummary | undefined {
  if (!summary) return summary;
  return moves.reduce(
    (s, move) => (shows(move, updatedAt) ? applyCounts(s, move.fromList, listFor(move.to)) : s),
    summary,
  );
}

/** A lead's detail with its shown moves applied. */
export function overlayLead(
  lead: LeadDetail | null | undefined,
  moves: readonly ShownMove[],
  updatedAt: number,
): LeadDetail | null | undefined {
  if (!lead) return lead;
  const mine = moves.filter((m) => m.companyId === lead.company.id && shows(m, updatedAt));
  const last = mine.at(-1);
  if (!last) return lead;
  const lifecycle = mine.reduce((l, m) => moveLifecycle(l, m.to), lead.lifecycle);
  const prospect = mine.reduce((p, m) => prospectAfter(p, m.to), lead.prospect);
  return { ...lead, status: last.to, statusAt: last.at, prospect, probablyCold: false, lifecycle };
}
