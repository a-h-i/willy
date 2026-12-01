import type { Verdict } from "@willy/shared";
import { eq, sql } from "drizzle-orm";
import { leads, leadTransitionServices, leadTransitions, services } from "../db/schema";
import type { Tx } from "../jobs/queue";

export interface WillyVerdict {
  status: "new" | "ready";
  reason: Verdict | null;
}

/** Gives the company its lead in `new` and the lead its first history row, each only when missing; the caller holds the company row lock. */
export async function ensureLead(tx: Tx, companyId: string, now: Date): Promise<void> {
  await tx.insert(leads).values({ companyId, status: "new", statusAt: now }).onConflictDoNothing();
  await tx.execute(sql`
    INSERT INTO ${leadTransitions} ("company_id", "to_status", "actor", "at")
    SELECT ${companyId}::uuid, 'new', 'willy', ${now.toISOString()}::timestamptz
    WHERE NOT EXISTS (
      SELECT 1 FROM ${leadTransitions} WHERE ${leadTransitions.companyId} = ${companyId}::uuid
    )`);
}

/** Moves a lead no user has acted on to willy's verdict, with a history row when the status changes; the caller holds the company row lock. */
export async function applyWillyStatus(
  tx: Tx,
  companyId: string,
  verdict: WillyVerdict & { topServiceId: string | null },
  now: Date,
): Promise<void> {
  const [lead] = await tx
    .select({
      status: leads.status,
      statusReason: leads.statusReason,
      userActedAt: leads.userActedAt,
      manualStatus: leads.manualStatus,
    })
    .from(leads)
    .where(eq(leads.companyId, companyId));
  if (!lead || lead.userActedAt || lead.manualStatus) return;
  if (lead.status === verdict.status && lead.statusReason === verdict.reason) return;
  await tx
    .update(leads)
    .set({ status: verdict.status, statusReason: verdict.reason, statusAt: now })
    .where(eq(leads.companyId, companyId));
  if (lead.status === verdict.status) return;
  const [transition] = await tx
    .insert(leadTransitions)
    .values({
      companyId,
      fromStatus: lead.status,
      toStatus: verdict.status,
      actor: "willy",
      verdict: verdict.status === "new" ? verdict.reason : null,
      at: now,
    })
    .returning({ id: leadTransitions.id });
  if (!transition || verdict.status !== "ready" || !verdict.topServiceId) return;
  const [service] = await tx
    .select({ id: services.id, name: services.name })
    .from(services)
    .where(eq(services.id, verdict.topServiceId));
  if (!service) return;
  await tx
    .insert(leadTransitionServices)
    .values({ transitionId: transition.id, serviceId: service.id, serviceName: service.name });
}
