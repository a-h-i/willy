import {
  acceptTraits,
  DEFAULT_LLM_OPTIONS,
  JOBS,
  modelRequirement,
  type Signal,
  signalKey,
  TRAITS,
  TRAITS_OUTPUT_SCHEMA,
  TRAITS_PROMPT_VERSION,
  type TraitsPayload,
  traitSignals,
  traitsModel,
  traitsPrompt,
} from "@willy/shared";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { companies, signals } from "../db/schema";
import { enqueueStep } from "../flows/enqueue";
import { canonical, countMerge } from "../flows/merge";
import { loadResults, putResult } from "../flows/results";
import { stampStep, writeSignals } from "../flows/signals";
import type { Applier } from "../jobs/appliers";
import { stripNul, type Tx } from "../jobs/queue";
import { requestReevaluation } from "../reevaluation/mark";
import { getLlmSettings } from "../settings/repo";
import { offeredWithinDay } from "../workers/offered";
import { currentBrief, type ResearchRow } from "./store";

const TraitsDataSchema = z.object({
  researchId: z.uuid(),
  traits: z.array(
    z.object({
      trait: z.enum(TRAITS),
      answer: z.string(),
      sources: z.array(z.number().int()),
      reason: z.string(),
    }),
  ),
});

/** Queues the traits read from the research row's brief on the traits setting's model; false when one is active, traits have no model, it is no capability or no worker offered it within the day. */
export async function queueTraits(
  tx: Tx,
  company: { id: string; domain: string },
  row: ResearchRow,
  now: Date,
  priority: number,
): Promise<boolean> {
  if (row.brief === null) return false;
  const model = traitsModel(await getLlmSettings(tx));
  if (model === null) return false;
  const requirement = modelRequirement(model.provider, model.model);
  if (requirement === null || !(await offeredWithinDay(tx, requirement, now))) return false;
  const payload: TraitsPayload = {
    researchId: row.id,
    model: { ...model, options: { ...DEFAULT_LLM_OPTIONS } },
    prompt: { version: TRAITS_PROMPT_VERSION, ...traitsPrompt(row.brief, row.sources) },
    schema: TRAITS_OUTPUT_SCHEMA,
  };
  return enqueueStep(tx, company, "traits", "traits", payload, now, {
    requires: [requirement],
    priority,
  });
}

/** Stores the traits accepted against their brief's sources as the company's `traits` result and asks for a merging pass; a result for a superseded brief is not stored, and traits are queued for the current brief after the commit. */
export const applyTraits: Applier = async (tx, job, now, ctx) => {
  if (job.companyId === null) return;
  const [company] = await tx
    .select({ id: companies.id, domain: companies.domain })
    .from(companies)
    .where(eq(companies.id, job.companyId));
  if (!company) return;
  const { researchId } = JOBS.traits.payload.parse(job.payload);
  const brief = await currentBrief(tx, company.id);
  if (brief === null || brief.id !== researchId) {
    ctx.logger.debug({ companyId: company.id, jobId: job.id }, "traits for a superseded brief");
    ctx.afterCommit((db) =>
      db.transaction((sp) => queueCurrentTraits(sp, company, now, job.priority)),
    );
    return;
  }
  const { output } = JOBS.traits.result.parse(stripNul(job.result));
  const traits = acceptTraits(output, brief.sources.length);
  await putResult(tx, company.id, "traits", { researchId, traits }, job.id, now);
  ctx.logger.debug(
    { companyId: company.id, jobId: job.id, traits: traits.length },
    "traits landed",
  );
  await requestReevaluation(tx, company.id, now, { merge: true, logger: ctx.logger });
};

/** Queues traits for the company's current brief unless its traits already landed. */
async function queueCurrentTraits(
  tx: Tx,
  company: { id: string; domain: string },
  now: Date,
  priority: number,
): Promise<void> {
  const brief = await currentBrief(tx, company.id);
  if (brief === null) return;
  const [landed] = await loadResults(tx, company.id, ["traits"]);
  const data = TraitsDataSchema.safeParse(landed?.data);
  if (data.success && data.data.researchId === brief.id) return;
  await queueTraits(tx, company, brief, now, priority);
}

/** Rewrites the company's `research` signals from its landed traits when they read the current brief and differ by a key or its sources, counting a merge and stamping the step; a stored row whose key and sources match is kept as it is. */
export async function mergeTraits(
  tx: Tx,
  companyId: string,
  now: Date,
): Promise<"changed" | "same"> {
  const [landed] = await loadResults(tx, companyId, ["traits"]);
  if (!landed) return "same";
  const data = TraitsDataSchema.safeParse(landed.data);
  if (!data.success) return "same";
  const brief = await currentBrief(tx, companyId);
  if (!brief || brief.id !== data.data.researchId) return "same";
  const fresh = traitSignals(data.data.traits, brief.sources, landed.landedAt.toISOString());
  const stored = await tx
    .select()
    .from(signals)
    .where(and(eq(signals.companyId, companyId), eq(signals.step, "research")));
  const storedByKey = new Map(stored.map((s) => [s.key, s]));
  const jobIds = new Map<string, string | null>();
  let kept = 0;
  const merged = fresh.map((f): Signal => {
    const key = signalKey(f);
    jobIds.set(key, landed.jobId);
    const s = storedByKey.get(key);
    if (!s || canonical(sourcesOf(s.value)) !== canonical(sourcesOf(f.value))) return f;
    kept += 1;
    jobIds.set(key, s.jobId);
    return {
      type: "trait",
      step: "research",
      value: s.value as Extract<Signal, { type: "trait" }>["value"],
      url: s.url,
      strength: s.strength,
      observedAt: s.observedAt.toISOString(),
      ...(s.evidence === null ? {} : { evidence: s.evidence }),
    };
  });
  if (kept === merged.length && kept === stored.length) return "same";
  await writeSignals(tx, companyId, "research", merged, landed.jobId, jobIds);
  await countMerge(tx, companyId);
  await stampStep(tx, companyId, "research", now);
  return "changed";
}

const sourcesOf = (value: unknown): unknown =>
  typeof value === "object" && value !== null
    ? (value as { sources?: unknown }).sources
    : undefined;
