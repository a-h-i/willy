import type { LeadStatus, UserStatus } from "@willy/shared";

const NEXT: Record<LeadStatus, UserStatus[]> = {
  new: ["contacted"],
  ready: ["contacted"],
  contacted: ["replied", "talking"],
  replied: ["talking"],
  talking: ["won", "lost"],
  won: ["ready"],
  lost: ["ready"],
  cold: ["ready"],
  disqualified: ["ready"],
  do_not_contact: [],
};

/** The states a lead most likely moves to next, most likely first. */
export function nextStates(status: LeadStatus): UserStatus[] {
  return NEXT[status];
}
