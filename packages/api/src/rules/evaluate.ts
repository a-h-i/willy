import {
  type CompanyFacts,
  companyFacts,
  type EnrichStep,
  factSignalsOf,
  type Rule,
} from "@willy/shared";
import { type EvalSignal, evaluateRules } from "@willy/shared/cel";
import { and, asc, desc, eq, isNotNull, notInArray, sql } from "drizzle-orm";
import {
  companies,
  companySources,
  enrichSteps,
  fits,
  leads,
  ruleResults,
  services,
  signalFirstSeen,
  signalFlags,
  signals,
} from "../db/schema";
import type { DbOrTx, Tx } from "../jobs/queue";
import { ensureLead } from "../leads/lifecycle";
import { isProspect } from "../leads/prospect";
import { refreshLead } from "../leads/refresh";
import { markFitsDue } from "../qualify/sweep";

export interface EvaluationInputs {
  signals: EvalSignal[];
  facts: CompanyFacts;
  completed: Partial<Record<EnrichStep, Date>>;
  services: { id: string; rules: Rule[]; llmThreshold: number; rulesVersion: string }[];
}

/** When each enrichment step last completed for the company. */
export async function completedSteps(
  db: DbOrTx,
  companyId: string,
): Promise<Partial<Record<EnrichStep, Date>>> {
  const rows = await db.select().from(enrichSteps).where(eq(enrichSteps.companyId, companyId));
  return Object.fromEntries(rows.map((r) => [r.step, r.completedAt]));
}

/** The company's unflagged signals, one per key at its newest observation, with the key's first-seen time. */
export async function unflaggedSignals(db: DbOrTx, companyId: string): Promise<EvalSignal[]> {
  const rows = await db
    .selectDistinctOn([signals.key], {
      key: signals.key,
      type: signals.type,
      step: signals.step,
      strength: signals.strength,
      url: signals.url,
      evidence: signals.evidence,
      observedAt: signals.observedAt,
      firstSeenAt: signalFirstSeen.firstSeenAt,
      value: signals.value,
    })
    .from(signals)
    .leftJoin(
      signalFirstSeen,
      and(eq(signalFirstSeen.companyId, signals.companyId), eq(signalFirstSeen.key, signals.key)),
    )
    .where(
      and(
        eq(signals.companyId, companyId),
        isNotNull(signals.key),
        sql`NOT EXISTS (SELECT 1 FROM ${signalFlags} WHERE ${signalFlags.companyId} = ${signals.companyId} AND ${signalFlags.signalKey} = ${signals.key})`,
      ),
    )
    .orderBy(asc(signals.key), desc(signals.observedAt), asc(signals.step));
  return rows.map((r) => ({
    key: r.key as string,
    type: r.type,
    step: r.step,
    strength: r.strength,
    url: r.url,
    ...(r.evidence === null ? {} : { evidence: r.evidence }),
    observedAt: r.observedAt.toISOString(),
    firstSeenAt: (r.firstSeenAt ?? r.observedAt).toISOString(),
    value: r.value,
  }));
}

/** Everything a company's rules are evaluated against: unflagged signals, source facts, completed steps and the active services. */
export async function evaluationInputs(db: DbOrTx, companyId: string): Promise<EvaluationInputs> {
  const sources = await db
    .select({ facts: companySources.facts })
    .from(companySources)
    .where(eq(companySources.companyId, companyId));
  const unflagged = await unflaggedSignals(db, companyId);
  return {
    signals: unflagged,
    facts: companyFacts(sources, factSignalsOf(unflagged)),
    completed: await completedSteps(db, companyId),
    services: await db
      .select({
        id: services.id,
        rules: services.rules,
        llmThreshold: services.llmThreshold,
        rulesVersion: sql<string>`${services.rulesUpdatedAt}::text`,
      })
      .from(services)
      .where(eq(services.active, true))
      .orderBy(asc(services.id)),
  };
}

/** True when the company's lead is a prospect and an active service passes it with no current fit. */
async function passesWithoutFit(tx: Tx, companyId: string): Promise<boolean> {
  const [row] = await tx
    .select({ companyId: leads.companyId })
    .from(leads)
    .where(
      and(
        eq(leads.companyId, companyId),
        isProspect,
        sql`EXISTS (
          SELECT 1 FROM ${ruleResults}
          JOIN ${services} ON ${services.id} = ${ruleResults.serviceId}
          WHERE ${ruleResults.companyId} = ${leads.companyId}
            AND ${services.active}
            AND ${ruleResults.passed}
            AND NOT EXISTS (
              SELECT 1 FROM ${fits}
              WHERE ${fits.companyId} = ${ruleResults.companyId}
                AND ${fits.serviceId} = ${ruleResults.serviceId}
                AND ${fits.supersededAt} IS NULL
            )
        )`,
      ),
    );
  return row !== undefined;
}

/** Stores the company's rule result for every active service, stamped with the service's rules version, drops results of inactive ones, stamps its lead as evaluated, marks a prospect's fits due when a passing service has no current fit, and refreshes its rank. */
export async function evaluateCompany(tx: Tx, companyId: string, now: Date): Promise<void> {
  const [company] = await tx
    .select({ id: companies.id })
    .from(companies)
    .where(eq(companies.id, companyId))
    .for("update");
  if (!company) return;
  const inputs = await evaluationInputs(tx, companyId);
  const activeIds = inputs.services.map((s) => s.id);
  await tx
    .delete(ruleResults)
    .where(
      and(
        eq(ruleResults.companyId, companyId),
        activeIds.length > 0 ? notInArray(ruleResults.serviceId, activeIds) : undefined,
      ),
    );
  const rows = inputs.services.map((service) => ({
    companyId,
    serviceId: service.id,
    ...evaluateRules(
      service.rules,
      service.llmThreshold,
      inputs.signals,
      inputs.facts,
      inputs.completed,
      now,
    ),
    rulesUpdatedAt: sql`${service.rulesVersion}::timestamptz`,
    evaluatedAt: now,
  }));
  if (rows.length > 0) {
    await tx
      .insert(ruleResults)
      .values(rows)
      .onConflictDoUpdate({
        target: [ruleResults.companyId, ruleResults.serviceId],
        set: {
          score: sql`excluded.score`,
          passed: sql`excluded.passed`,
          disqualified: sql`excluded.disqualified`,
          matches: sql`excluded.matches`,
          misses: sql`excluded.misses`,
          rulesUpdatedAt: sql`excluded.rules_updated_at`,
          evaluatedAt: sql`excluded.evaluated_at`,
        },
      });
  }
  await ensureLead(tx, companyId, now);
  await tx.update(leads).set({ rulesEvaluatedAt: now }).where(eq(leads.companyId, companyId));
  if (await passesWithoutFit(tx, companyId)) await markFitsDue(tx, companyId);
  await refreshLead(tx, companyId, now);
}
