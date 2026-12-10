import type { CompanyDetail } from "@willy/shared";
import { eq } from "drizzle-orm";
import { anyId } from "../db/any-id";
import { companies, companySources, sources } from "../db/schema";
import { groupBy } from "../group-by";
import type { DbOrTx } from "../jobs/queue";

/** Each company with its sources, in 2 statements; unknown ids are absent. */
export async function companyDetails(
  db: DbOrTx,
  ids: string[],
): Promise<Map<string, CompanyDetail>> {
  const out = new Map<string, CompanyDetail>();
  if (ids.length === 0) return out;
  const [rows, links] = await Promise.all([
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
  ]);
  const linksBy = groupBy(links, (l) => l.companyId);
  for (const company of rows) {
    out.set(company.id, {
      id: company.id,
      domain: company.domain,
      name: company.name,
      firstSeenAt: company.firstSeenAt.toISOString(),
      lastSeenAt: company.lastSeenAt.toISOString(),
      sources: (linksBy.get(company.id) ?? []).map(({ companyId: _, ...link }) => link),
    });
  }
  return out;
}

/** A company with its sources, or undefined when it does not exist. */
export async function companyDetail(db: DbOrTx, id: string): Promise<CompanyDetail | undefined> {
  return (await companyDetails(db, [id])).get(id);
}
