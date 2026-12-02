import type { LeadStatus } from "@willy/shared";
import { STATUS_WORDS } from "../ui/status-chip";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** Whole days since a state began. */
export function daysIn(statusAt: string, now: number): number {
  return Math.max(0, Math.floor((now - Date.parse(statusAt)) / DAY));
}

const CLOSED = new Set<LeadStatus>(["won", "lost", "disqualified", "do_not_contact"]);

const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"}`;

function span(ms: number): string {
  if (ms < 24 * HOUR) return plural(Math.floor(ms / HOUR), "hour");
  const days = Math.floor(ms / DAY);
  if (days < 14) return plural(days, "day");
  if (days < 60) return plural(Math.floor(days / 7), "week");
  return plural(Math.floor(days / 30), "month");
}

/** "lost just now", "won 3 weeks ago", "cold for 2 months". */
export function closedText(status: LeadStatus, statusAt: string, now: number): string {
  const ms = Math.max(0, now - Date.parse(statusAt));
  if (ms < HOUR) return `${STATUS_WORDS[status]} just now`;
  if (status === "cold") return `cold for ${span(ms)}`;
  return CLOSED.has(status) ? `${STATUS_WORDS[status]} ${span(ms)} ago` : `${span(ms)} ago`;
}
