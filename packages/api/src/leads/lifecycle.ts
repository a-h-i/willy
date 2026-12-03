import type { LeadStatus, Transition, TransitionRequest, Verdict } from "@willy/shared";
import { asc, desc, eq, inArray, sql } from "drizzle-orm";
import { endFirstPassUnlessProspect } from "../companies/first-pass";
import { lockCompany } from "../companies/lock";
import type { Db } from "../db/client";
import {
  feedbackEvents,
  leads,
  leadTransitionServices,
  leadTransitions,
  services,
  users,
} from "../db/schema";
import type { DbOrTx, Tx } from "../jobs/queue";
import { touch } from "../live/touch";
import { lockActiveFitJobs, queuePassingFits, touchLead } from "./actions";
import {
  DoNotContactPermanentError,
  LeadNotFoundError,
  NoChangeError,
  StatusConflictError,
  UnactivatedServiceError,
  UnknownServiceError,
} from "./errors";
import { isProspect, willyMoves } from "./prospect";
import { leadContext } from "./read";

export interface WillyVerdict {
  status: "new" | "ready";
  reason: Verdict | null;
}

/** Gives the company its lead in `new` and the lead its first history row, each only when missing; the caller holds the company row lock. */
export async function ensureLead(tx: Tx, companyId: string, now: Date): Promise<void> {
  const created = await tx
    .insert(leads)
    .values({ companyId, status: "new", statusAt: now })
    .onConflictDoNothing()
    .returning({ id: leads.companyId });
  const [first] = await tx.execute<{ id: string }>(sql`
    INSERT INTO ${leadTransitions} ("company_id", "to_status", "actor", "at")
    SELECT ${companyId}::uuid, 'new', 'willy', ${now.toISOString()}::timestamptz
    WHERE NOT EXISTS (
      SELECT 1 FROM ${leadTransitions} WHERE ${leadTransitions.companyId} = ${companyId}::uuid
    )
    RETURNING "id"`);
  if (created.length > 0 || first) touchLead(tx, companyId, first?.id);
}

/** Moves a prospect in `new` or `ready` to willy's verdict, whoever moved it last, with a history row when the status changes; the caller holds the company row lock. */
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
      willyMoves: sql<boolean>`${willyMoves}`,
    })
    .from(leads)
    .where(eq(leads.companyId, companyId));
  if (!lead?.willyMoves) return;
  if (lead.status === verdict.status && lead.statusReason === verdict.reason) return;
  await tx
    .update(leads)
    .set({ status: verdict.status, statusReason: verdict.reason, statusAt: now })
    .where(eq(leads.companyId, companyId));
  touch(tx, { kind: "lead", companyId });
  touch(tx, { kind: "card", companyId });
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
  if (transition) touch(tx, { kind: "leadLog", companyId, itemId: transition.id });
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

/** The lead's latest history row with its services, or null when it has none. */
export async function latestTransition(db: DbOrTx, companyId: string): Promise<Transition | null> {
  const [found] = await db
    .select({ row: leadTransitions, by: { id: users.id, name: users.name } })
    .from(leadTransitions)
    .leftJoin(users, eq(users.id, leadTransitions.userId))
    .where(eq(leadTransitions.companyId, companyId))
    .orderBy(desc(leadTransitions.at), desc(leadTransitions.id))
    .limit(1);
  if (!found) return null;
  const { row, by } = found;
  const pitched = await db
    .select({ slug: services.slug, name: leadTransitionServices.serviceName })
    .from(leadTransitionServices)
    .leftJoin(services, eq(services.id, leadTransitionServices.serviceId))
    .where(eq(leadTransitionServices.transitionId, row.id))
    .orderBy(asc(leadTransitionServices.serviceName));
  return {
    id: row.id,
    from: row.fromStatus,
    to: row.toStatus,
    actor: row.actor,
    reason: row.reason,
    verdict: row.verdict,
    reset: row.reset,
    services: pitched,
    at: row.at.toISOString(),
    by,
  };
}

/** Whether a move sent expecting `expected` still applies; on a lead willy moves, ready and new match each other. */
function expectationHolds(
  expected: LeadStatus,
  lead: { status: LeadStatus; willyMoves: boolean },
): boolean {
  if (expected === lead.status) return true;
  return lead.willyMoves && (expected === "new" || expected === "ready");
}

/** The services named by slug, active or not; throws when one does not exist or was never activated. */
async function pitchedServices(tx: Tx, slugs: string[]) {
  if (slugs.length === 0) return [];
  const rows = await tx
    .select({
      id: services.id,
      slug: services.slug,
      name: services.name,
      activatedAt: services.activatedAt,
    })
    .from(services)
    .where(inArray(services.slug, slugs))
    .orderBy(asc(services.name));
  const found = new Set(rows.map((r) => r.slug));
  const missing = slugs.filter((s) => !found.has(s));
  if (missing.length > 0) throw new UnknownServiceError(missing.join(", "));
  const unactivated = rows.filter((r) => r.activatedAt === null).map((r) => r.slug);
  if (unactivated.length > 0) throw new UnactivatedServiceError(unactivated.sort());
  return rows.map(({ activatedAt: _, ...service }) => service);
}

/** A user's move of a lead, with its history row by that user and a feedback event; a move to `ready` of a lead that is not a prospect is a reset and queues its fits; a repeated do not contact returns the existing latest row. */
export async function transitionLead(
  db: Db,
  companyId: string,
  request: TransitionRequest,
  now: Date,
  userId: string,
): Promise<Transition> {
  return db.transaction(async (tx) => {
    const { to } = request;
    const fitLocks = to === "ready" ? await lockActiveFitJobs(tx, companyId) : null;
    if (!(await lockCompany(tx, companyId))) throw new LeadNotFoundError(companyId);
    const [lead] = await tx
      .select({
        status: leads.status,
        userActedAt: leads.userActedAt,
        willyMoves: sql<boolean>`${willyMoves}`,
        prospect: sql<boolean>`${isProspect}`,
      })
      .from(leads)
      .where(eq(leads.companyId, companyId));
    if (!lead) throw new LeadNotFoundError(companyId);
    if (lead.status === "do_not_contact" && to !== "ready") {
      if (to !== "do_not_contact") throw new DoNotContactPermanentError(companyId);
      const latest = await latestTransition(tx, companyId);
      if (!latest) throw new LeadNotFoundError(companyId);
      return latest;
    }
    if (request.expectedFrom && !expectationHolds(request.expectedFrom, lead)) {
      throw new StatusConflictError(lead.status);
    }
    const repitch = to === "contacted" && request.services.length > 0;
    if (lead.status === to && !repitch) throw new NoChangeError(companyId);
    const reset = fitLocks !== null && !lead.prospect;
    const pitched = await pitchedServices(tx, [...new Set(request.services)]);
    const [by] = await tx
      .select({ id: users.id, name: users.name })
      .from(users)
      .where(eq(users.id, userId));
    if (!by) throw new Error("mover not found");

    const context = await leadContext(tx, companyId, now);
    await tx
      .update(leads)
      .set({ status: to, statusReason: null, statusAt: now, userActedAt: lead.userActedAt ?? now })
      .where(eq(leads.companyId, companyId));
    await endFirstPassUnlessProspect(tx, companyId);
    const [row] = await tx
      .insert(leadTransitions)
      .values({
        companyId,
        fromStatus: lead.status,
        toStatus: to,
        actor: "user",
        userId,
        reason: request.reason ?? null,
        reset,
        at: now,
      })
      .returning();
    if (!row) throw new Error("history row not written");
    if (pitched.length > 0) {
      await tx
        .insert(leadTransitionServices)
        .values(
          pitched.map((s) => ({ transitionId: row.id, serviceId: s.id, serviceName: s.name })),
        );
    }
    await tx.insert(feedbackEvents).values({
      companyId,
      kind: to,
      reason: request.reason ?? null,
      context: { ...context, from: lead.status },
      createdAt: now,
    });
    if (reset) await queuePassingFits(tx, companyId, fitLocks, context, now);
    touchLead(tx, companyId, row.id);
    return {
      id: row.id,
      from: row.fromStatus,
      to: row.toStatus,
      actor: row.actor,
      reason: row.reason,
      verdict: row.verdict,
      reset: row.reset,
      services: pitched.map((s) => ({ slug: s.slug, name: s.name })),
      at: row.at.toISOString(),
      by,
    };
  });
}
