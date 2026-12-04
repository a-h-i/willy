import type { FitGate, QualifyFitPayload, QueuedFitTrigger } from "@willy/shared";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { companies, jobs, ruleResults, services } from "../db/schema";
import { enqueue, type Tx } from "../jobs/queue";
import { touch } from "../live/touch";
import { fitResearch } from "../research/state";
import { buildDossier } from "./dossier";

/** Priority of on-demand fits, above automatic ones ordered by rule score. */
export const HIGH_PRIORITY = 100_000;

function fitKey(companyId: string, serviceId: string): string {
  return `fit:${companyId}:${serviceId}`;
}

/** Locks the company's active fit jobs for the services in id order, before any company row lock as `complete()` does; returns the services whose fit job is leased. */
export async function lockFitJobs(
  tx: Tx,
  companyId: string,
  serviceIds: string[],
): Promise<Set<string>> {
  if (serviceIds.length === 0) return new Set();
  const rows = await tx
    .select({ payload: jobs.payload, status: jobs.status })
    .from(jobs)
    .where(
      and(
        inArray(
          jobs.idempotencyKey,
          serviceIds.map((id) => fitKey(companyId, id)),
        ),
        inArray(jobs.status, ["queued", "leased"]),
      ),
    )
    .orderBy(asc(jobs.id))
    .for("update");
  return new Set(
    rows
      .filter((r) => r.status === "leased")
      .map((r) => (r.payload as { serviceId: string }).serviceId),
  );
}

/** The service's copied fields and the company's rule result for it, as a fit's gate; null when the service is gone. */
export async function readGate(
  tx: Tx,
  companyId: string,
  serviceId: string,
): Promise<FitGate | null> {
  const [service] = await tx
    .select({
      slug: services.slug,
      name: services.name,
      pitch: services.pitch,
      priceNotes: services.priceNotes,
      targetSignals: services.targetSignals,
      disqualifiers: services.disqualifiers,
      priorityWeight: services.priorityWeight,
      active: services.active,
      rules: services.rules,
      llmThreshold: services.llmThreshold,
    })
    .from(services)
    .where(eq(services.id, serviceId));
  if (!service) return null;
  const [ruleResult] = await tx
    .select({
      score: ruleResults.score,
      passed: ruleResults.passed,
      disqualified: ruleResults.disqualified,
      matches: ruleResults.matches,
      misses: ruleResults.misses,
    })
    .from(ruleResults)
    .where(and(eq(ruleResults.companyId, companyId), eq(ruleResults.serviceId, serviceId)));
  return { service, ruleResult: ruleResult ?? null };
}

/** The trigger of the company's queued fit job for the service, if one is queued. */
async function queuedTrigger(tx: Tx, companyId: string, serviceId: string) {
  const [row] = await tx
    .select({ trigger: sql<string | null>`${jobs.payload}->>'trigger'` })
    .from(jobs)
    .where(and(eq(jobs.idempotencyKey, fitKey(companyId, serviceId)), eq(jobs.status, "queued")));
  return row?.trigger ?? null;
}

/** Queues (or refreshes) the fit job for a company and service, with the company's merge count, the fit's gate, its trigger and the research it reads, which stays `requalified` on a refresh; the caller holds the company row lock. */
export async function enqueueFit(
  tx: Tx,
  companyId: string,
  serviceId: string,
  now: Date,
  opts: { priority: number; expedite: boolean; trigger: QueuedFitTrigger },
): Promise<{ id: string; created: boolean }> {
  const trigger =
    (await queuedTrigger(tx, companyId, serviceId)) === "requalified"
      ? "requalified"
      : opts.trigger;
  const gate = await readGate(tx, companyId, serviceId);
  if (!gate) throw new Error(`service ${serviceId} not found`);
  const { name, pitch, targetSignals, disqualifiers } = gate.service;
  const [company] = await tx
    .select({ mergeSeq: companies.mergeSeq })
    .from(companies)
    .where(eq(companies.id, companyId));
  const research = await fitResearch(tx, companyId);
  const payload: QualifyFitPayload = {
    companyId,
    serviceId,
    service: { name, pitch, targetSignals, disqualifiers },
    dossier: await buildDossier(tx, companyId, serviceId, research.dossier),
    mergeSeq: company?.mergeSeq ?? 0,
    gate,
    trigger,
    research: research.state,
  };
  touch(tx, { kind: "lead", companyId });
  return enqueue(tx, "qualify_fit", payload, {
    now,
    idempotencyKey: fitKey(companyId, serviceId),
    runAfter: now,
    priority: opts.priority,
    expedite: opts.expedite,
  });
}
