import { modelCapability, QUALIFY_PROMPT_VERSION, type QualifyFitPayload } from "@willy/shared";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { jobs, services } from "../db/schema";
import { enqueue, type Tx } from "../jobs/queue";
import { getLlmSettings } from "../settings/repo";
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

/** Queues (or refreshes) the fit job for a company and service with the model from the qualify setting, or skips when that model has no valid capability. */
export async function enqueueFit(
  tx: Tx,
  companyId: string,
  serviceId: string,
  now: Date,
  opts: { priority: number; expedite: boolean },
): Promise<{ id: string; created: boolean } | { skipped: "no_model_capability" }> {
  const { qualify } = await getLlmSettings(tx);
  const capability = modelCapability(qualify.provider, qualify.model);
  if (capability === null) return { skipped: "no_model_capability" };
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
  const payload: QualifyFitPayload = {
    companyId,
    serviceId,
    provider: qualify.provider,
    model: qualify.model,
    promptVersion: QUALIFY_PROMPT_VERSION,
    service,
    dossier: await buildDossier(tx, companyId, serviceId),
  };
  return enqueue(tx, "qualify_fit", payload, {
    now,
    idempotencyKey: fitKey(companyId, serviceId),
    runAfter: now,
    priority: opts.priority,
    requires: [capability],
    expedite: opts.expedite,
  });
}

/** Points every queued fit job at the model and capability from the qualify setting, locking them in `lockFitJobs` order; leased jobs keep theirs. */
export async function retargetQueuedFits(tx: Tx, now: Date): Promise<void> {
  const { qualify } = await getLlmSettings(tx);
  const capability = modelCapability(qualify.provider, qualify.model);
  if (capability === null) return;
  const queued = await tx
    .select({ id: jobs.id })
    .from(jobs)
    .where(and(eq(jobs.type, "qualify_fit"), eq(jobs.status, "queued")))
    .orderBy(asc(jobs.idempotencyKey))
    .for("update");
  if (queued.length === 0) return;
  await tx
    .update(jobs)
    .set({
      payload: sql`${jobs.payload} || ${JSON.stringify({ provider: qualify.provider, model: qualify.model })}::jsonb`,
      requires: sql`array(SELECT r FROM unnest(${jobs.requires}) AS r WHERE r NOT LIKE 'llm:%') || ${capability}::text`,
      updatedAt: now,
    })
    .where(
      inArray(
        jobs.id,
        queued.map((j) => j.id),
      ),
    );
}
