import { expect, test } from "bun:test";
import {
  LeadStatusSchema,
  TransitionRequestSchema,
  transitionIssue,
  UserStatusSchema,
} from "../src/lifecycle";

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

test("contacted needs a service; won takes none or some; replied takes none", () => {
  expect(transitionIssue("ready", "contacted", [])).toBe("services_required");
  expect(transitionIssue("ready", "contacted", ["devops"])).toBeNull();
  expect(transitionIssue("contacted", "contacted", ["devops"])).toBeNull();
  expect(transitionIssue("talking", "won", [])).toBeNull();
  expect(transitionIssue("talking", "won", ["devops", "mail"])).toBeNull();
  expect(transitionIssue("contacted", "replied", [])).toBeNull();
  expect(transitionIssue("contacted", "replied", ["devops"])).toBe("services_not_allowed");
});

test("the request schema rejects contacted with no services at path services", () => {
  const result = TransitionRequestSchema.safeParse({ to: "contacted" });
  expect(result.success).toBe(false);
  expect(result.error?.issues.map((i) => [i.path, i.message])).toEqual([
    [["services"], "services_required"],
  ]);
  expect(TransitionRequestSchema.parse({ to: "won" })).toEqual({ to: "won", services: [] });
  expect(
    TransitionRequestSchema.safeParse({ to: "lost", services: ["devops"] }).error?.issues[0]
      ?.message,
  ).toBe("services_not_allowed");
  expect(TransitionRequestSchema.safeParse({ to: "new" }).success).toBe(false);
});
