import { expect, test } from "bun:test";
import { LeadStatusSchema, UserStatusSchema } from "../src/lifecycle";

test("the user states are every state but new", () => {
  expect(LeadStatusSchema.options).toEqual([
    "new",
    "ready",
    "contacted",
    "replied",
    "talking",
    "won",
    "lost",
    "cold",
    "disqualified",
    "do_not_contact",
  ]);
  expect(UserStatusSchema.options).toEqual(LeadStatusSchema.options.filter((s) => s !== "new"));
});
