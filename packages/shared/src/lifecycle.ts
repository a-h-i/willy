import { z } from "zod";
import { pageSchema } from "./pagination";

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

/** What is wrong with the services of a move to `to`: contacted needs one, won takes any, others none. */
export function transitionIssue(
  _from: LeadStatus | undefined,
  to: UserStatus,
  services: string[],
): "services_required" | "services_not_allowed" | null {
  if (to === "contacted") return services.length === 0 ? "services_required" : null;
  if (to === "won") return null;
  return services.length > 0 ? "services_not_allowed" : null;
}

export const TransitionRequestSchema = z
  .object({
    to: UserStatusSchema,
    services: z.array(z.string().min(1)).max(20).default([]),
    reason: z.string().trim().min(1).max(500).optional(),
    expectedFrom: LeadStatusSchema.optional(),
  })
  .superRefine((request, ctx) => {
    const issue = transitionIssue(undefined, request.to, request.services);
    if (issue) ctx.addIssue({ code: "custom", path: ["services"], message: issue });
  });
export type TransitionRequest = z.infer<typeof TransitionRequestSchema>;

/** One row of a lead's status history; a service's slug is null once the service is gone. */
export const TransitionSchema = z.object({
  id: z.uuid(),
  from: LeadStatusSchema.nullable(),
  to: LeadStatusSchema,
  actor: TransitionActorSchema,
  reason: z.string().nullable(),
  verdict: VerdictSchema.nullable(),
  services: z.array(z.object({ slug: z.string().nullable(), name: z.string() })),
  at: z.iso.datetime(),
});
export type Transition = z.infer<typeof TransitionSchema>;

export const TransitionPageSchema = pageSchema(TransitionSchema);
export type TransitionPage = z.infer<typeof TransitionPageSchema>;

/** The days a lead has spent in one state, summed over its visits. */
export const LifecycleSegmentSchema = z.object({
  status: LeadStatusSchema,
  days: z.number().int(),
  current: z.boolean(),
});
export type LifecycleSegment = z.infer<typeof LifecycleSegmentSchema>;
