import type { LeadStatus, Signal } from "@willy/shared";
import { type Logger, silentLogger } from "@willy/shared/log";
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { lockCompany } from "../companies/lock";
import { buildVersion } from "../config";
import type { Db } from "../db/client";
import {
  companies,
  type FeedbackKind,
  feedbackEvents,
  fits,
  leads,
  leadTransitions,
  ruleResults,
  services,
  signalFlags,
  signals,
} from "../db/schema";
import { startFactsRun } from "../flows/backfill";
import { type IssueRecorder, noIssues } from "../issues/record";
import { type AfterCommit, type ApplyContext, runAfterCommit } from "../jobs/after-commit";
import type { Tx } from "../jobs/queue";
import { touch } from "../live/touch";
import { enqueueFit, HIGH_PRIORITY, lockFitJobs } from "../qualify/enqueue";
import { reflagFits } from "../qualify/reflag";
import { factsState, markFitsDue } from "../qualify/sweep";
import { PASS_STEPS, reevaluateCompany } from "../reevaluation/pass";
import { LeadNotFoundError } from "./errors";
import { isProspect } from "./prospect";
import { type FeedbackContext, leadContext } from "./read";

export class UnknownSignalError extends Error {}
export class RulesDisqualifiedError extends Error {}
export class ServiceNotFoundError extends Error {}

interface LockedLead {
  status: LeadStatus;
  userActedAt: Date | null;
  prospect: boolean;
}

/** Locks the company row and returns its lead, null when it has none; throws when the company does not exist. */
async function lockLead(tx: Tx, companyId: string): Promise<LockedLead | null> {
  if (!(await lockCompany(tx, companyId))) throw new LeadNotFoundError(companyId);
  const [row] = await tx
    .select({
      status: leads.status,
      userActedAt: leads.userActedAt,
      prospect: sql<boolean>`${isProspect}`,
    })
    .from(leads)
    .where(eq(leads.companyId, companyId));
  return row ? { status: row.status, userActedAt: row.userActedAt, prospect: row.prospect } : null;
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

/** True when a current fit of the company lists the key as flagged, which outlives its flag row once post retention deletes it. */
async function currentFitListsFlag(tx: Tx, companyId: string, signalKey: string) {
  const [row] = await tx
    .select({ id: fits.id })
    .from(fits)
    .where(
      and(
        eq(fits.companyId, companyId),
        isNull(fits.supersededAt),
        sql`${fits.snapshot}->'flagged' @> ${JSON.stringify([signalKey])}::jsonb`,
      ),
    )
    .limit(1);
  return row !== undefined;
}

/** Flags or unflags a company's signal, records the change, writes a new snapshot of each fit it touches and re-evaluates the company. */
export async function setFlag(
  db: Db,
  companyId: string,
  signalKey: string,
  flagged: boolean,
  now: Date,
  issues: IssueRecorder = noIssues,
  logger: Logger = silentLogger,
): Promise<void> {
  const committed: AfterCommit[] = [];
  const ctx: ApplyContext = {
    logger,
    issues,
    afterCommit: (fn) => committed.push(fn),
  };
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
      changed = rows.length > 0 || (await currentFitListsFlag(tx, companyId, signalKey));
    }
    if (!changed) return;
    await record(tx, companyId, flagged ? "flag" : "unflag", context, now, { signalKey });
    await reflagFits(tx, companyId, signalKey, flagged, now, buildVersion());
    touchLead(tx, companyId);
    await reevaluateCompany(tx, companyId, now, ctx, PASS_STEPS, { markFits: true });
  });
  await runAfterCommit(committed, logger, db);
}

export type RequalifyOutcome = "queued" | "running" | "waiting_for_facts";
type RequalifySkip = Exclude<RequalifyOutcome, "queued">;

export interface RequalifyResult {
  queued: number;
  skipped: { service: string; reason: RequalifySkip }[];
}

/** Queues a high-priority fit due now unless `skip` says why not, and records the request with its outcome. */
async function queueRequalify(
  tx: Tx,
  companyId: string,
  serviceId: string,
  ruleScore: number,
  skip: RequalifySkip | null,
  context: FeedbackContext,
  now: Date,
): Promise<RequalifyOutcome> {
  if (!skip) {
    await enqueueFit(tx, companyId, serviceId, now, {
      priority: HIGH_PRIORITY + ruleScore,
      expedite: true,
      trigger: "requalified",
    });
  }
  const outcome: RequalifyOutcome = skip ?? "queued";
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

function activeServices(tx: Tx) {
  return tx
    .select({ id: services.id, slug: services.slug })
    .from(services)
    .where(eq(services.active, true))
    .orderBy(asc(services.id));
}

function ruleResultsOf(tx: Tx, companyId: string, serviceIds: string[]) {
  if (serviceIds.length === 0) return Promise.resolve([]);
  return tx
    .select()
    .from(ruleResults)
    .where(and(eq(ruleResults.companyId, companyId), inArray(ruleResults.serviceId, serviceIds)))
    .orderBy(asc(ruleResults.serviceId));
}

/** Queues a manual-priority fit for each pick unless its fit is running, and records each request. */
async function queuePicks(
  tx: Tx,
  companyId: string,
  picks: { serviceId: string; score: number }[],
  slugOf: Map<string, string>,
  leased: Set<string>,
  context: FeedbackContext,
  now: Date,
): Promise<RequalifyResult> {
  const out: RequalifyResult = { queued: 0, skipped: [] };
  for (const pick of picks) {
    const outcome = await queueRequalify(
      tx,
      companyId,
      pick.serviceId,
      pick.score,
      leased.has(pick.serviceId) ? "running" : null,
      context,
      now,
    );
    tally(out, slugOf.get(pick.serviceId) ?? pick.serviceId, outcome);
  }
  return out;
}

/** The active services with the company's fit jobs for them locked, before any company row lock; `leased` holds the services whose fit is running. */
export async function lockActiveFitJobs(
  tx: Tx,
  companyId: string,
): Promise<{ active: { id: string; slug: string }[]; leased: Set<string> }> {
  const active = await activeServices(tx);
  const leased = await lockFitJobs(
    tx,
    companyId,
    active.map((s) => s.id),
  );
  return { active, leased };
}

/** Queues manual-priority fits for each of the active services whose rules pass; the caller holds their fit job locks and the company row lock. */
export async function queuePassingFits(
  tx: Tx,
  companyId: string,
  locked: { active: { id: string; slug: string }[]; leased: Set<string> },
  context: FeedbackContext,
  now: Date,
): Promise<RequalifyResult> {
  const { active, leased } = locked;
  const results = await ruleResultsOf(
    tx,
    companyId,
    active.map((s) => s.id),
  );
  const picks = results.filter((r) => r.passed && !r.disqualified);
  const slugOf = new Map(active.map((s) => [s.id, s.slug]));
  return queuePicks(tx, companyId, picks, slugOf, leased, context, now);
}

/** Records that the lead, its card and, for a history row, that log item changed. */
export function touchLead(tx: Tx, companyId: string, transitionId?: string): void {
  touch(tx, { kind: "lead", companyId });
  touch(tx, { kind: "card", companyId });
  if (transitionId) touch(tx, { kind: "leadLog", companyId, itemId: transitionId });
}

/** The user's reset of a lead that is not a prospect: back to `new`, recorded as a reset; the caller holds the company row lock. */
async function resetToNew(
  tx: Tx,
  companyId: string,
  lead: LockedLead,
  userId: string,
  now: Date,
): Promise<void> {
  await tx
    .update(leads)
    .set({ status: "new", statusReason: null, statusAt: now, userActedAt: lead.userActedAt ?? now })
    .where(eq(leads.companyId, companyId));
  const [row] = await tx
    .insert(leadTransitions)
    .values({
      companyId,
      fromStatus: lead.status,
      toStatus: "new",
      actor: "user",
      userId,
      reset: true,
      at: now,
    })
    .returning({ id: leadTransitions.id });
  if (row) touch(tx, { kind: "leadLog", companyId, itemId: row.id });
}

/** Re-qualifies one lead: resets it to a prospect in `new` when it is not one, then queues fresh fits for the given service unless its rules disqualify it, else for every passing service. */
export async function requalifyLead(
  db: Db,
  companyId: string,
  serviceSlug: string | undefined,
  now: Date,
  userId: string,
): Promise<RequalifyResult> {
  return db.transaction(async (tx) => {
    const candidates = serviceSlug
      ? [await activeService(tx, serviceSlug)]
      : await activeServices(tx);
    const ids = candidates.map((s) => s.id);
    const leased = await lockFitJobs(tx, companyId, ids);
    const lead = await lockLead(tx, companyId);
    const results = await ruleResultsOf(tx, companyId, ids);
    let picks: { serviceId: string; score: number }[];
    if (serviceSlug) {
      const result = results[0];
      if (result?.disqualified) throw new RulesDisqualifiedError(serviceSlug);
      picks = candidates.map((c) => ({ serviceId: c.id, score: result?.score ?? 0 }));
    } else {
      picks = results.filter((r) => r.passed && !r.disqualified);
    }
    const context = await leadContext(tx, companyId, now);
    if (lead && !lead.prospect) await resetToNew(tx, companyId, lead, userId, now);
    touchLead(tx, companyId);
    const slugOf = new Map(candidates.map((c) => [c.id, c.slug]));
    return queuePicks(tx, companyId, picks, slugOf, leased, context, now);
  });
}

/** Prospects whose rules for the service are not disqualifying and either pass or back a current fit. */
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
        isProspect,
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

/** Queues fresh fits for a service's affected leads, one transaction per company in domain order; a company with no fit for the service that still waits on facts is skipped, and one with no facts run gets it started. */
export async function requalifyService(
  db: Db,
  slug: string,
  now: Date,
  logger: Logger = silentLogger,
): Promise<RequalifyResult> {
  const service = await activeService(db, slug);
  const affected = await affectedLeads(db, service.id);
  const out: RequalifyResult = { queued: 0, skipped: [] };
  for (const { id: companyId } of affected) {
    const committed: AfterCommit[] = [];
    const ctx: ApplyContext = { logger, issues: noIssues, afterCommit: (fn) => committed.push(fn) };
    const outcome = await db.transaction(async (tx) => {
      const leased = await lockFitJobs(tx, companyId, [service.id]);
      await lockCompany(tx, companyId);
      const [still] = await affectedLeads(tx, service.id, companyId);
      if (!still) return null;
      const context = await leadContext(tx, companyId, now);
      const facts = await factsState(tx, companyId, now);
      if (facts.unstarted) {
        const [company] = await tx
          .select({ id: companies.id, domain: companies.domain, name: companies.name })
          .from(companies)
          .where(eq(companies.id, companyId));
        if (company) await startFactsRun(tx, company, now, ctx, 0);
        await markFitsDue(tx, companyId);
      }
      const [current] = await tx
        .select({ id: fits.id })
        .from(fits)
        .where(
          and(
            eq(fits.companyId, companyId),
            eq(fits.serviceId, service.id),
            isNull(fits.supersededAt),
          ),
        );
      const skip =
        !current && (facts.active || facts.unstarted)
          ? "waiting_for_facts"
          : leased.has(service.id)
            ? "running"
            : null;
      touchLead(tx, companyId);
      return queueRequalify(tx, companyId, service.id, still.score, skip, context, now);
    });
    await runAfterCommit(committed, logger, db);
    if (outcome) tally(out, service.slug, outcome);
  }
  return out;
}
