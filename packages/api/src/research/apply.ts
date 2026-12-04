import { JOBS } from "@willy/shared";
import { eq } from "drizzle-orm";
import { companies, companyResearch } from "../db/schema";
import { countMerge } from "../flows/merge";
import type { Applier } from "../jobs/appliers";
import { touch } from "../live/touch";
import { requestReevaluation } from "../reevaluation/mark";
import { currentBrief, pruneResearch } from "./store";
import { queueTraits } from "./traits";

/** Days a brief stays current after it finished. */
export const BRIEF_DAYS = 30;
const DAY_MS = 86_400_000;

/** Stores a landed brief as the company's `done` attempt, queues the traits read from it and prunes its old attempts; the first brief counts a merge so the next pass stales fits made without one. */
export const applyResearch: Applier = async (tx, job, now, ctx) => {
  if (job.companyId === null) return;
  const [company] = await tx
    .select({ id: companies.id, domain: companies.domain })
    .from(companies)
    .where(eq(companies.id, job.companyId));
  if (!company) return;
  const payload = JOBS.research.payload.parse(job.payload);
  const result = JOBS.research.result.parse(job.result);
  const first = (await currentBrief(tx, company.id)) === null;
  const [row] = await tx
    .insert(companyResearch)
    .values({
      companyId: company.id,
      jobId: job.id,
      status: "done",
      provider: payload.model.provider,
      model: payload.model.model,
      promptVersion: payload.prompt.version,
      promptHash: payload.promptHash,
      serviceSlugs: payload.serviceSlugs,
      brief: result.text,
      sources: result.sources,
      usage: result.usage,
      createdAt: now,
      startedAt: new Date(now.getTime() - Math.round(result.seconds * 1000)),
      finishedAt: now,
      expiresAt: new Date(now.getTime() + BRIEF_DAYS * DAY_MS),
    })
    .returning();
  if (row) await queueTraits(tx, company, row, now, job.priority);
  await pruneResearch(tx, [company.id]);
  ctx.logger.debug({ companyId: company.id, jobId: job.id, first }, "research landed");
  if (!first) {
    touch(tx, { kind: "lead", companyId: company.id });
    return;
  }
  await countMerge(tx, company.id);
  await requestReevaluation(tx, company.id, now, { logger: ctx.logger });
};
