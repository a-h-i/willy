import type { ManualStatus, Signal } from "@willy/shared";
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import {
  companies,
  type FeedbackKind,
  feedbackEvents,
  fits,
  leads,
  ruleResults,
  services,
  signalFlags,
  signals,
} from "../db/schema";
import type { Tx } from "../jobs/queue";
import { enqueueFit, HIGH_PRIORITY, lockFitJobs } from "../qualify/enqueue";
import { markFitsDue } from "../qualify/sweep";
import { evaluateCompany } from "../rules/evaluate";
import { ensureLead } from "./lifecycle";
import { type FeedbackContext, leadContext } from "./read";
import { refreshLead } from "./refresh";

export class LeadNotFoundError extends Error {}
export class UnknownSignalError extends Error {}
export class DoNotContactPermanentError extends Error {}
export class RulesDisqualifiedError extends Error {}
export class ServiceNotFoundError extends Error {}

/** Locks the company row and returns its manual status, or throws when the company does not exist. */
async function lockLead(tx: Tx, companyId: string): Promise<ManualStatus | null> {
  const [row] = await tx
    .select({ manualStatus: leads.manualStatus })
    .from(companies)
    .leftJoin(leads, eq(leads.companyId, companies.id))
    .where(eq(companies.id, companyId))
    .for("update", { of: companies });
  if (!row) throw new LeadNotFoundError(companyId);
  return row.manualStatus;
}

async function record(
  tx: Tx,
  companyId: string,
  kind: FeedbackKind,
  context: unknown,
  now: Date,
  extra: { signalKey?: string; serviceId?: string; reason?: string | null } = {},
): Promise<void> {
  await tx.insert(feedbackEvents).values({ companyId, kind, context, createdAt: now, ...extra });
}

/** The type of a signal key seen on the company now or in one of its fits' signal snapshots. */
async function signalTypeOf(
  tx: Tx,
  companyId: string,
  signalKey: string,
): Promise<Signal["type"] | null> {
  const [current] = await tx
    .select({ type: signals.type })
    .from(signals)
    .where(and(eq(signals.companyId, companyId), eq(signals.key, signalKey)))
    .orderBy(desc(signals.observedAt))
    .limit(1);
  if (current) return current.type;
  const [cited] = await tx
    .select({ citations: fits.citations })
    .from(fits)
    .where(
      and(
        eq(fits.companyId, companyId),
        sql`${fits.citations} @> ${JSON.stringify([{ source: "signal", key: signalKey }])}::jsonb`,
      ),
    )
    .limit(1);
  const snap = cited?.citations.find((c) => c.key === signalKey);
  return snap?.source === "signal" ? snap.type : null;
}

/** Flags or unflags a company's signal, records the change and re-evaluates the company's rules. */
export async function setFlag(
  db: Db,
  companyId: string,
  signalKey: string,
  flagged: boolean,
  now: Date,
): Promise<void> {
  await db.transaction(async (tx) => {
    await lockLead(tx, companyId);
    const context = await leadContext(tx, companyId, now);
    let changed: boolean;
    if (flagged) {
      const signalType = await signalTypeOf(tx, companyId, signalKey);
      if (!signalType) throw new UnknownSignalError(signalKey);
      const rows = await tx
        .insert(signalFlags)
        .values({ companyId, signalKey, signalType, createdAt: now })
        .onConflictDoNothing()
        .returning({ key: signalFlags.signalKey });
      changed = rows.length > 0;
    } else {
      const rows = await tx
        .delete(signalFlags)
        .where(and(eq(signalFlags.companyId, companyId), eq(signalFlags.signalKey, signalKey)))
        .returning({ key: signalFlags.signalKey });
      changed = rows.length > 0;
    }
    if (!changed) return;
    await record(tx, companyId, flagged ? "flag" : "unflag", context, now, { signalKey });
    await evaluateCompany(tx, companyId, now);
    await markFitsDue(tx, companyId);
  });
}

/** Sets or clears Ahmed's status for a lead and records it; do-not-contact is permanent and keeps its first time and reason. */
export async function setManualStatus(
  db: Db,
  companyId: string,
  status: ManualStatus | null,
  reason: string | null,
  now: Date,
): Promise<void> {
  await db.transaction(async (tx) => {
    const current = await lockLead(tx, companyId);
    if (current === "do_not_contact" && status !== "do_not_contact") {
      throw new DoNotContactPermanentError(companyId);
    }
    if (current === status && (status === null || status === "do_not_contact")) return;
    const context = await leadContext(tx, companyId, now);
    const set = {
      manualStatus: status,
      manualReason: status === null ? null : reason,
      manualStatusAt: status === null ? null : now,
    };
    await ensureLead(tx, companyId, now);
    await tx.update(leads).set(set).where(eq(leads.companyId, companyId));
    if (status === null) await refreshLead(tx, companyId, now);
    await record(tx, companyId, status ?? "clear_status", context, now, {
      reason: set.manualReason,
    });
  });
}

export type RequalifyOutcome = "queued" | "running";

export interface RequalifyResult {
  queued: number;
  skipped: { service: string; reason: Exclude<RequalifyOutcome, "queued"> }[];
}

/** Queues a high-priority fit due now unless one is running, and records the request with its outcome. */
async function queueRequalify(
  tx: Tx,
  companyId: string,
  serviceId: string,
  ruleScore: number,
  running: boolean,
  context: FeedbackContext,
  now: Date,
): Promise<RequalifyOutcome> {
  if (!running) {
    await enqueueFit(tx, companyId, serviceId, now, {
      priority: HIGH_PRIORITY + ruleScore,
      expedite: true,
    });
  }
  const outcome: RequalifyOutcome = running ? "running" : "queued";
  await record(tx, companyId, "requalify", { ...context, outcome }, now, { serviceId });
  return outcome;
}

function tally(result: RequalifyResult, service: string, outcome: RequalifyOutcome): void {
  if (outcome === "queued") result.queued++;
  else result.skipped.push({ service, reason: outcome });
}

async function activeService(tx: Tx | Db, slug: string): Promise<{ id: string; slug: string }> {
  const [service] = await tx
    .select({ id: services.id, slug: services.slug })
    .from(services)
    .where(and(eq(services.slug, slug), eq(services.active, true)));
  if (!service) throw new ServiceNotFoundError(slug);
  return service;
}

/** Queues fresh fits for one lead: the given service unless its rules disqualify it, else every passing service. */
export async function requalifyLead(
  db: Db,
  companyId: string,
  serviceSlug: string | undefined,
  now: Date,
): Promise<RequalifyResult> {
  return db.transaction(async (tx) => {
    const candidates = serviceSlug
      ? [await activeService(tx, serviceSlug)]
      : await tx
          .select({ id: services.id, slug: services.slug })
          .from(services)
          .where(eq(services.active, true))
          .orderBy(asc(services.id));
    const ids = candidates.map((s) => s.id);
    const leased = await lockFitJobs(tx, companyId, ids);
    if ((await lockLead(tx, companyId)) === "do_not_contact") {
      throw new DoNotContactPermanentError(companyId);
    }
    const results =
      ids.length === 0
        ? []
        : await tx
            .select()
            .from(ruleResults)
            .where(and(eq(ruleResults.companyId, companyId), inArray(ruleResults.serviceId, ids)))
            .orderBy(asc(ruleResults.serviceId));
    let picks: { serviceId: string; score: number }[];
    if (serviceSlug) {
      const result = results[0];
      if (result?.disqualified) throw new RulesDisqualifiedError(serviceSlug);
      picks = candidates.map((c) => ({ serviceId: c.id, score: result?.score ?? 0 }));
    } else {
      picks = results.filter((r) => r.passed && !r.disqualified);
    }
    const slugOf = new Map(candidates.map((c) => [c.id, c.slug]));
    const context = await leadContext(tx, companyId, now);
    const out: RequalifyResult = { queued: 0, skipped: [] };
    for (const pick of picks) {
      const running = leased.has(pick.serviceId);
      const outcome = await queueRequalify(
        tx,
        companyId,
        pick.serviceId,
        pick.score,
        running,
        context,
        now,
      );
      tally(out, slugOf.get(pick.serviceId) ?? pick.serviceId, outcome);
    }
    return out;
  });
}

/** Leads without a manual status whose rules for the service are not disqualifying and either pass or back a current fit. */
function affectedLeads(db: Db | Tx, serviceId: string, companyId?: string) {
  return db
    .select({ id: companies.id, score: sql<number>`coalesce(${ruleResults.score}, 0)` })
    .from(companies)
    .innerJoin(leads, eq(leads.companyId, companies.id))
    .leftJoin(
      ruleResults,
      and(eq(ruleResults.companyId, companies.id), eq(ruleResults.serviceId, serviceId)),
    )
    .where(
      and(
        companyId ? eq(companies.id, companyId) : undefined,
        isNull(leads.manualStatus),
        sql`${ruleResults.disqualified} IS NOT TRUE`,
        sql`(${ruleResults.passed} OR EXISTS (
          SELECT 1 FROM ${fits}
          WHERE ${fits.companyId} = ${companies.id}
            AND ${fits.serviceId} = ${serviceId}
            AND ${fits.supersededAt} IS NULL
        ))`,
      ),
    )
    .orderBy(asc(companies.domain));
}

/** Queues fresh fits for a service's affected leads, one transaction per company in domain order. */
export async function requalifyService(db: Db, slug: string, now: Date): Promise<RequalifyResult> {
  const service = await activeService(db, slug);
  const affected = await affectedLeads(db, service.id);
  const out: RequalifyResult = { queued: 0, skipped: [] };
  for (const { id: companyId } of affected) {
    const outcome = await db.transaction(async (tx) => {
      const leased = await lockFitJobs(tx, companyId, [service.id]);
      await tx
        .select({ id: companies.id })
        .from(companies)
        .where(eq(companies.id, companyId))
        .for("update");
      const [still] = await affectedLeads(tx, service.id, companyId);
      if (!still) return null;
      const context = await leadContext(tx, companyId, now);
      const running = leased.has(service.id);
      return queueRequalify(tx, companyId, service.id, still.score, running, context, now);
    });
    if (outcome) tally(out, service.slug, outcome);
  }
  return out;
}
