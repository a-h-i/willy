import { z } from "zod";
import { isWebKey } from "./citations";
import { DossierSchema } from "./fits";
import { LlmOptionsSchema } from "./llm";
import { RuleMatchSchema, RuleMissSchema, RuleSchema } from "./rules";
import type { Service } from "./services";

/** The trigger, prompt hash and builds of a snapshot filled in for a fit made before snapshots. */
export const GRANDFATHERED = "grandfathered";

/** Why a fit was made. */
export const FitTriggerSchema = z.enum([
  "first",
  "evidence_changed",
  "service_activated",
  "rules_changed",
  "requalified",
  "prompt_changed",
  "refreshed",
  "signal_flagged",
  "signal_unflagged",
  GRANDFATHERED,
]);
export type FitTrigger = z.infer<typeof FitTriggerSchema>;

/** The triggers a queued fit job carries. */
export type QueuedFitTrigger = Exclude<
  FitTrigger,
  "signal_flagged" | "signal_unflagged" | typeof GRANDFATHERED
>;

/** Why a rules evaluation made a service pass with no current fit. */
export type RuleFitReason = Extract<FitTrigger, "service_activated" | "rules_changed">;

/** A copy of a service's fields as a fit saw them, checked for shape only, not against the edit limits of `ServiceSchema`. */
export const ServiceCopySchema = z.object({
  slug: z.string(),
  name: z.string(),
  pitch: z.string(),
  priceNotes: z.string(),
  targetSignals: z.array(z.string()),
  disqualifiers: z.array(z.string()),
  priorityWeight: z.number(),
  active: z.boolean(),
  rules: z.array(RuleSchema),
  llmThreshold: z.number(),
}) satisfies z.ZodType<Service>;
export type ServiceCopy = z.infer<typeof ServiceCopySchema>;

/** A copy of a company's rule result for one service. */
export const RuleResultCopySchema = z.object({
  score: z.number(),
  passed: z.boolean(),
  disqualified: z.boolean(),
  matches: z.array(RuleMatchSchema),
  misses: z.array(RuleMissSchema),
});
export type RuleResultCopy = z.infer<typeof RuleResultCopySchema>;

/** The service and rule result a fit job was queued with. */
export const FitGateSchema = z.object({
  service: ServiceCopySchema,
  ruleResult: RuleResultCopySchema.nullable(),
});
export type FitGate = z.infer<typeof FitGateSchema>;

/** The company's research as a fit saw it: the brief it read, or why it read none. */
export const FitResearchSchema = z.discriminatedUnion("state", [
  z.object({
    state: z.literal("done"),
    researchId: z.uuid(),
    provider: z.string(),
    model: z.string(),
    researchedAt: z.iso.datetime(),
  }),
  z.object({
    state: z.enum(["none", "waiting", "failed", "skipped"]),
    reason: z.string().max(200).optional(),
  }),
]);
export type FitResearch = z.infer<typeof FitResearchSchema>;

/** A fit's snapshot as 6a wrote it, from the base prompt its worker reported. */
export const FitSnapshotV1Schema = z.object({
  version: z.literal(1),
  trigger: FitTriggerSchema,
  jobId: z.uuid().nullable(),
  service: ServiceCopySchema,
  dossier: DossierSchema.nullable(),
  ruleResult: RuleResultCopySchema.nullable(),
  llm: z.object({ provider: z.string(), model: z.string(), fragments: z.array(z.string()) }),
  lane: z.enum(["local_llm", "remote_llm"]),
  promptVersion: z.string(),
  promptHash: z.string(),
  workerBuild: z.string(),
  apiBuild: z.string(),
  flagged: z.array(z.string()),
});
export type FitSnapshotV1 = z.infer<typeof FitSnapshotV1Schema>;

/** A fit's snapshot with the model options and the exact prompt the API handed out. */
export const FitSnapshotV2Schema = FitSnapshotV1Schema.extend({
  version: z.literal(2),
  llm: z.object({
    provider: z.string(),
    model: z.string(),
    fragments: z.array(z.string()),
    options: LlmOptionsSchema,
  }),
  prompt: z.object({ system: z.string(), user: z.string(), sha256: z.string() }),
  research: FitResearchSchema.optional(),
});
export type FitSnapshotV2 = z.infer<typeof FitSnapshotV2Schema>;

/** Everything a fit was made from, stored with it and never changed. */
export const FitSnapshotSchema = z.discriminatedUnion("version", [
  FitSnapshotV1Schema,
  FitSnapshotV2Schema,
]);
export type FitSnapshot = z.infer<typeof FitSnapshotSchema>;

interface Cites {
  citationKeys: string[];
}

/** The signal keys a fit cites plus those its rule result matched or missed on, each once, without page and web keys. */
export function flaggableKeys(
  fit: { rationale: Cites[]; disqualifiers: Cites[]; ratings: Cites[] | null },
  ruleResult: RuleResultCopy | null,
): string[] {
  const cited = [...fit.rationale, ...fit.disqualifiers, ...(fit.ratings ?? [])].flatMap(
    (s) => s.citationKeys,
  );
  const matched = ruleResult?.matches.flatMap((m) => m.signalKeys) ?? [];
  const missed =
    ruleResult?.misses.flatMap((m) => ("signalKeys" in m.reason ? m.reason.signalKeys : [])) ?? [];
  return [...new Set([...cited, ...matched, ...missed])].filter(
    (k) => !k.startsWith("page:") && !isWebKey(k),
  );
}
