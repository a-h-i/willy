import { bestScore, type LeadCard } from "./leads";

export type BoardList = "ready" | "contacted" | "inTalks" | "older";

/** A card's position key in a board list; the list shows keys in descending order. */
export function boardKeyOf(list: BoardList, card: LeadCard): (string | number)[] {
  switch (list) {
    case "inTalks":
      return [card.status === "talking" ? 1 : 0, card.lastActivityAt, card.companyId];
    case "ready":
      return [bestScore(card), card.companyId];
    case "contacted":
    case "older":
      return [card.statusAt, card.companyId];
  }
}

/** Negative when `a` comes before `b` in a board list (keys descending). */
export function compareBoardKeys(a: (string | number)[], b: (string | number)[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const x = a[i] as string | number;
    const y = b[i] as string | number;
    if (x < y) return 1;
    if (x > y) return -1;
  }
  return 0;
}
