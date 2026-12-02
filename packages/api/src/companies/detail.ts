import {
  type CompanyDetail,
  type EnrichStep,
  EnrichStepSchema,
  type Signal,
  SignalSchema,
} from "@willy/shared";
import { eq, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { companies, companyPages, companySources, signals, sources } from "../db/schema";

const STEP_ORDER = EnrichStepSchema.options;

/** A stored signal row as the typed signal the API returns. */
export function signalFromRow(row: typeof signals.$inferSelect): Signal {
  return SignalSchema.parse({
    type: row.type,
    step: row.step,
    url: row.url,
    observedAt: row.observedAt.toISOString(),
    strength: row.strength,
    evidence: row.evidence ?? undefined,
    value: row.value,
  });
}

/** A company with its sources, signals grouped by step and fetched pages, or undefined when it does not exist. */
export async function companyDetail(db: Db, id: string): Promise<CompanyDetail | undefined> {
  const [company] = await db.select().from(companies).where(eq(companies.id, id));
  if (!company) return undefined;
  const [links, signalRows, pages] = await Promise.all([
    db
      .select({
        name: sources.name,
        sourceUrl: companySources.sourceUrl,
        facts: companySources.facts,
      })
      .from(companySources)
      .innerJoin(sources, eq(sources.id, companySources.sourceId))
      .where(eq(companySources.companyId, id))
      .orderBy(companySources.firstSeenAt, sources.name),
    db
      .select()
      .from(signals)
      .where(eq(signals.companyId, id))
      .orderBy(signals.observedAt, signals.id),
    db
      .select({
        url: companyPages.url,
        kind: companyPages.kind,
        fetchedAt: companyPages.fetchedAt,
        chars: sql<number>`char_length(${companyPages.text})`,
      })
      .from(companyPages)
      .where(eq(companyPages.companyId, id))
      .orderBy(sql`${companyPages.source} = 'search'`, companyPages.url),
  ]);
  const byStep = new Map<EnrichStep, Signal[]>();
  for (const row of signalRows) {
    const signal = signalFromRow(row);
    byStep.set(row.step, [...(byStep.get(row.step) ?? []), signal]);
  }
  return {
    id: company.id,
    domain: company.domain,
    name: company.name,
    firstSeenAt: company.firstSeenAt.toISOString(),
    lastSeenAt: company.lastSeenAt.toISOString(),
    lastEnrichedAt: company.lastEnrichedAt?.toISOString() ?? null,
    sources: links,
    signals: STEP_ORDER.flatMap((step) => {
      const group = byStep.get(step);
      return group ? [{ step, signals: group }] : [];
    }),
    pages: pages.map((p) => ({ ...p, fetchedAt: p.fetchedAt.toISOString() })),
  };
}
