import {
  type CompanyDetail,
  type EnrichStep,
  EnrichStepSchema,
  type Signal,
  SignalSchema,
} from "@willy/shared";
import { eq, sql } from "drizzle-orm";
import { anyId } from "../db/any-id";
import { companies, companyPages, companySources, signals, sources } from "../db/schema";
import { groupBy } from "../group-by";
import type { DbOrTx } from "../jobs/queue";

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

/** Each company with its sources, signals grouped by step and fetched pages, in 4 statements; unknown ids are absent. */
export async function companyDetails(
  db: DbOrTx,
  ids: string[],
): Promise<Map<string, CompanyDetail>> {
  const out = new Map<string, CompanyDetail>();
  if (ids.length === 0) return out;
  const [rows, links, signalRows, pages] = await Promise.all([
    db.select().from(companies).where(anyId(companies.id, ids)),
    db
      .select({
        companyId: companySources.companyId,
        name: sources.name,
        sourceUrl: companySources.sourceUrl,
        facts: companySources.facts,
      })
      .from(companySources)
      .innerJoin(sources, eq(sources.id, companySources.sourceId))
      .where(anyId(companySources.companyId, ids))
      .orderBy(companySources.firstSeenAt, sources.name),
    db
      .select()
      .from(signals)
      .where(anyId(signals.companyId, ids))
      .orderBy(signals.observedAt, signals.id),
    db
      .select({
        companyId: companyPages.companyId,
        url: companyPages.url,
        kind: companyPages.kind,
        fetchedAt: companyPages.fetchedAt,
        chars: sql<number>`char_length(${companyPages.text})`,
      })
      .from(companyPages)
      .where(anyId(companyPages.companyId, ids))
      .orderBy(sql`${companyPages.source} = 'search'`, companyPages.url),
  ]);
  const linksBy = groupBy(links, (l) => l.companyId);
  const signalsBy = groupBy(signalRows, (s) => s.companyId);
  const pagesBy = groupBy(pages, (p) => p.companyId);
  for (const company of rows) {
    const byStep = new Map<EnrichStep, Signal[]>();
    for (const row of signalsBy.get(company.id) ?? []) {
      byStep.set(row.step, [...(byStep.get(row.step) ?? []), signalFromRow(row)]);
    }
    out.set(company.id, {
      id: company.id,
      domain: company.domain,
      name: company.name,
      firstSeenAt: company.firstSeenAt.toISOString(),
      lastSeenAt: company.lastSeenAt.toISOString(),
      lastEnrichedAt: company.lastEnrichedAt?.toISOString() ?? null,
      sources: (linksBy.get(company.id) ?? []).map(({ companyId: _, ...link }) => link),
      signals: STEP_ORDER.flatMap((step) => {
        const group = byStep.get(step);
        return group ? [{ step, signals: group }] : [];
      }),
      pages: (pagesBy.get(company.id) ?? []).map(({ companyId: _, ...p }) => ({
        ...p,
        fetchedAt: p.fetchedAt.toISOString(),
      })),
    });
  }
  return out;
}

/** A company with its sources, signals grouped by step and fetched pages, or undefined when it does not exist. */
export async function companyDetail(db: DbOrTx, id: string): Promise<CompanyDetail | undefined> {
  return (await companyDetails(db, [id])).get(id);
}
