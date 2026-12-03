import { z } from "zod";
import { pageSchema } from "./pagination";

export const IssueLevelSchema = z.enum(["warning", "error"]);
export type IssueLevel = z.infer<typeof IssueLevelSchema>;

export const IssueSourceSchema = z.enum(["job", "worker", "api"]);
export type IssueSource = z.infer<typeof IssueSourceSchema>;

/** Kinds of the Issues a flow records. */
export const FlowIssueKindSchema = z.enum(["follow_up_failed", "backfill_failed", "merge_failed"]);
export type FlowIssueKind = z.infer<typeof FlowIssueKindSchema>;

/** A problem grouped by fingerprint, with how often and when it was seen. */
export const IssueSchema = z.object({
  id: z.uuid(),
  level: IssueLevelSchema,
  source: IssueSourceSchema,
  kind: z.string(),
  title: z.string(),
  lastMessage: z.string(),
  detail: z.record(z.string(), z.string()),
  count: z.number().int(),
  firstSeenAt: z.iso.datetime(),
  lastSeenAt: z.iso.datetime(),
  resolvedAt: z.iso.datetime().nullable(),
});
export type Issue = z.infer<typeof IssueSchema>;

export const IssuePageSchema = pageSchema(IssueSchema).extend({ openCount: z.number().int() });
export type IssuePage = z.infer<typeof IssuePageSchema>;
