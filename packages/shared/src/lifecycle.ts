import { z } from "zod";

export const LeadStatusSchema = z.enum([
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
export type LeadStatus = z.infer<typeof LeadStatusSchema>;

/** The states a user may move a lead to. */
export const UserStatusSchema = LeadStatusSchema.exclude(["new"]);
export type UserStatus = z.infer<typeof UserStatusSchema>;

export const CLOSED_STATUSES = [
  "won",
  "lost",
  "cold",
  "disqualified",
  "do_not_contact",
] as const satisfies readonly LeadStatus[];

/** Why willy has not qualified a lead in `new`. */
export const VerdictSchema = z.enum(["below_cutoff", "llm_disqualified", "no_service_passes"]);
export type Verdict = z.infer<typeof VerdictSchema>;

export const TransitionActorSchema = z.enum(["user", "willy"]);
export type TransitionActor = z.infer<typeof TransitionActorSchema>;
