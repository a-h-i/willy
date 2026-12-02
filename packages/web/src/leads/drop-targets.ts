import type { LeadStatus, UserStatus } from "@willy/shared";
import type { MovableLead } from "./status-change";

export type DropId =
  | "ready"
  | "contacted"
  | "talks:talking"
  | "talks:replied"
  | "close:won"
  | "close:lost"
  | "close:cold"
  | "close:disqualified";

const STATUS: Record<DropId, UserStatus> = {
  ready: "ready",
  contacted: "contacted",
  "talks:talking": "talking",
  "talks:replied": "replied",
  "close:won": "won",
  "close:lost": "lost",
  "close:cold": "cold",
  "close:disqualified": "disqualified",
};

export const DROP_LABELS: Record<DropId, string> = {
  ready: "Ready",
  contacted: "Contacted",
  "talks:talking": "In talks, talking",
  "talks:replied": "In talks, replied",
  "close:won": "Won",
  "close:lost": "Lost",
  "close:cold": "Cold",
  "close:disqualified": "Disqualify",
};

/** The status a drop on `id` moves a lead to. */
export const dropStatus = (id: DropId): UserStatus => STATUS[id];

export const isDropId = (id: unknown): id is DropId =>
  typeof id === "string" && Object.hasOwn(STATUS, id);

/** Whether `id` is the In talks column or one of its halves. */
export const isTalksId = (id: unknown): boolean =>
  id === "talks" || (typeof id === "string" && id.startsWith("talks:"));

/** Whether a lead in `from` can be dropped on `id`: not on its own state. */
export const acceptsDrop = (from: LeadStatus, id: DropId): boolean => STATUS[id] !== from;

export interface DragEndEvent {
  active: { data: { current?: { lead?: MovableLead } } };
  over: { id: string | number } | null;
}

/** The lead and state a drop asks for, or null when it lands nowhere that accepts the lead. */
export function dropMove(event: DragEndEvent): { lead: MovableLead; to: UserStatus } | null {
  const lead = event.active.data.current?.lead;
  const id = event.over?.id;
  if (!lead || !isDropId(id) || !acceptsDrop(lead.status, id)) return null;
  return { lead, to: STATUS[id] };
}

/** Sends a drop through the move flow. */
export function handleDragEnd(
  event: DragEndEvent,
  requestMove: (lead: MovableLead, to: UserStatus) => void,
): void {
  const move = dropMove(event);
  if (move) requestMove(move.lead, move.to);
}
