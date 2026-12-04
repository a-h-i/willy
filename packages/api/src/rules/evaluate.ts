import {
  type CompanyFacts,
  companyFacts,
  type EnrichStep,
  factSignalsOf,
  type Rule,
  type RuleFitReason,
  traitFields,
} from "@willy/shared";
import { type EvalCompany, type EvalSignal, evaluateRules } from "@willy/shared/cel";
import type { Logger } from "@willy/shared/log";
import { and, asc, desc, eq, isNotNull, isNull, notInArray, sql } from "drizzle-orm";
import { lockCompany } from "../companies/lock";
import {
  companyIndustries,
  companySources,
  enrichSteps,
  fits,
  industryAnchors,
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
import { currentBrief } from "../research/store";

export interface EvaluationInputs {
  signals: EvalSignal[];
  /** Source facts, trait fields and whether the company has a brief. */
  facts: CompanyFacts & Omit<EvalCompany, "industries">;
  /** The keys of the company's live industry tags. */
  industries: string[];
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

/** The keys of the company's industry tags on live anchors, sorted. */
async function industryKeys(db: DbOrTx, companyId: string): Promise<string[]> {
  const rows = await db
    .select({ key: industryAnchors.key })
    .from(companyIndustries)
    .innerJoin(industryAnchors, eq(industryAnchors.id, companyIndustries.anchorId))
    .where(and(eq(companyIndustries.companyId, companyId), isNull(industryAnchors.archivedAt)))
    .orderBy(asc(industryAnchors.key));
  return rows.map((r) => r.key);
}

/** Everything a company's rules are evaluated against: unflagged signals, source facts, trait fields, whether it was researched, industry tags, completed steps and the active services. */
export async function evaluationInputs(db: DbOrTx, companyId: string): Promise<EvaluationInputs> {
  const sources = await db
    .select({ facts: companySources.facts })
    .from(companySources)
    .where(eq(companySources.companyId, companyId));
  const unflagged = await unflaggedSignals(db, companyId);
  return {
    signals: unflagged,
    facts: {
      ...companyFacts(sources, factSignalsOf(unflagged)),
      ...traitFields(unflagged),
      researched: (await currentBrief(db, companyId)) !== null,
    },
    industries: await industryKeys(db, companyId),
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

/** The company's rule results before this evaluation, by service, each with whether its service's rules version changed since, and whether its lead was ever evaluated. */
async function priorEvaluation(tx: Tx, companyId: string) {
  const results = await tx
    .select({
      serviceId: ruleResults.serviceId,
      passed: ruleResults.passed,
      disqualified: ruleResults.disqualified,
      fitReason: ruleResults.fitReason,
      rulesChanged: sql<boolean>`${ruleResults.rulesUpdatedAt} <> ${services.rulesUpdatedAt}`,
    })
    .from(ruleResults)
    .innerJoin(services, eq(services.id, ruleResults.serviceId))
    .where(eq(ruleResults.companyId, companyId));
  const [lead] = await tx
    .select({ evaluatedAt: leads.rulesEvaluatedAt })
    .from(leads)
    .where(eq(leads.companyId, companyId));
  return {
    results: new Map(results.map((r) => [r.serviceId, r])),
    evaluated: lead?.evaluatedAt != null,
  };
}

/** The services that have a current fit for the company, stale or not. */
async function servicesWithFit(tx: Tx, companyId: string): Promise<Set<string>> {
  const rows = await tx
    .select({ serviceId: fits.serviceId })
    .from(fits)
    .where(and(eq(fits.companyId, companyId), isNull(fits.supersededAt)));
  return new Set(rows.map((r) => r.serviceId));
}

/** Stores the company's rule result for every active service, stamped with the service's rules version and, when a service newly passes with no current fit, why: activated for an evaluated lead or its rules changed (kept while it passes); drops results of inactive ones, stamps its lead as evaluated, with `markFits` (the default) marks a prospect's fits due when a passing service has no current fit, and refreshes its rank. */
export async function evaluateCompany(
  tx: Tx,
  companyId: string,
  now: Date,
  opts: { markFits?: boolean; logger?: Logger } = {},
): Promise<void> {
  if (!(await lockCompany(tx, companyId))) return;
  const inputs = await evaluationInputs(tx, companyId);
  const activeIds = inputs.services.map((s) => s.id);
  const prior = await priorEvaluation(tx, companyId);
  const withFit = await servicesWithFit(tx, companyId);
  const fitReason = (
    serviceId: string,
    result: { passed: boolean; disqualified: boolean },
  ): RuleFitReason | null => {
    if (!result.passed || result.disqualified || withFit.has(serviceId)) return null;
    const before = prior.results.get(serviceId);
    if (before?.passed && !before.disqualified) return before.fitReason;
    if (!prior.evaluated) return null;
    if (!before) return "service_activated";
    return before.rulesChanged ? "rules_changed" : null;
  };
  await tx
    .delete(ruleResults)
    .where(
      and(
        eq(ruleResults.companyId, companyId),
        activeIds.length > 0 ? notInArray(ruleResults.serviceId, activeIds) : undefined,
      ),
    );
  const rows = inputs.services.map((service) => {
    const result = evaluateRules(
      service.rules,
      service.llmThreshold,
      inputs.signals,
      { ...inputs.facts, industries: inputs.industries },
      inputs.completed,
      now,
      (ruleIndex) =>
        opts.logger?.warn({ serviceId: service.id, ruleIndex }, "rule expression failed"),
    );
    return {
      companyId,
      serviceId: service.id,
      ...result,
      rulesUpdatedAt: sql`${service.rulesVersion}::timestamptz`,
      evaluatedAt: now,
      fitReason: fitReason(service.id, result),
    };
  });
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
          fitReason: sql`excluded.fit_reason`,
        },
      });
  }
  await ensureLead(tx, companyId, now);
  await tx.update(leads).set({ rulesEvaluatedAt: now }).where(eq(leads.companyId, companyId));
  if ((opts.markFits ?? true) && (await passesWithoutFit(tx, companyId)))
    await markFitsDue(tx, companyId);
  await refreshLead(tx, companyId, now);
}
