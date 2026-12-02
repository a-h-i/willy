import type { QualifyFitPayload } from "@willy/shared";
import { and, asc, eq, inArray } from "drizzle-orm";
import { companies, jobs, services } from "../db/schema";
import { enqueue, type Tx } from "../jobs/queue";
import { buildDossier } from "./dossier";

/** Priority of on-demand fits, above automatic ones ordered by rule score. */
export const HIGH_PRIORITY = 100_000;

function fitKey(companyId: string, serviceId: string): string {
  return `fit:${companyId}:${serviceId}`;
}

/** Locks the company's active fit jobs for the services, before any company row lock as `complete()` does; returns the services whose fit job is leased. */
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
    .orderBy(asc(jobs.idempotencyKey))
    .for("update");
  return new Set(
    rows
      .filter((r) => r.status === "leased")
      .map((r) => (r.payload as { serviceId: string }).serviceId),
  );
}

/** Queues (or refreshes) the fit job for a company and service, with the company's merge count; the caller holds the company row lock. */
export async function enqueueFit(
  tx: Tx,
  companyId: string,
  serviceId: string,
  now: Date,
  opts: { priority: number; expedite: boolean },
): Promise<{ id: string; created: boolean }> {
  const [service] = await tx
    .select({
      name: services.name,
      pitch: services.pitch,
      targetSignals: services.targetSignals,
      disqualifiers: services.disqualifiers,
    })
    .from(services)
    .where(eq(services.id, serviceId));
  if (!service) throw new Error(`service ${serviceId} not found`);
  const [company] = await tx
    .select({ mergeSeq: companies.mergeSeq })
    .from(companies)
    .where(eq(companies.id, companyId));
  const payload: QualifyFitPayload = {
    companyId,
    serviceId,
    service,
    dossier: await buildDossier(tx, companyId, serviceId),
    mergeSeq: company?.mergeSeq ?? 0,
  };
  return enqueue(tx, "qualify_fit", payload, {
    now,
    idempotencyKey: fitKey(companyId, serviceId),
    runAfter: now,
    priority: opts.priority,
    expedite: opts.expedite,
  });
}
