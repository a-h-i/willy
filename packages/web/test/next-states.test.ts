import { describe, expect, test } from "bun:test";
import { type LeadStatus, LeadStatusSchema, type UserStatus } from "@willy/shared";
import { nextStates } from "../src/lead/next-states";

const TABLE: Record<LeadStatus, UserStatus[]> = {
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

describe("nextStates", () => {
  test("next states follow the lifecycle", () => {
    for (const status of LeadStatusSchema.options) {
      expect(nextStates(status)).toEqual(TABLE[status]);
    }
  });
});
