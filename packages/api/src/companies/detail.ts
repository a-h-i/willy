import type { CompanyDetail } from "@willy/shared";
import { anyId } from "../db/any-id";
import { companies } from "../db/schema";
import type { DbOrTx } from "../jobs/queue";
import { foundByOf } from "./sightings";

/** Each company with the pipelines that found it, in 2 statements; unknown ids are absent. */
export async function companyDetails(
  db: DbOrTx,
  ids: string[],
): Promise<Map<string, CompanyDetail>> {
  const out = new Map<string, CompanyDetail>();
  if (ids.length === 0) return out;
  const [rows, foundBy] = await Promise.all([
    db.select().from(companies).where(anyId(companies.id, ids)),
    foundByOf(db, ids),
  ]);
  for (const company of rows) {
    out.set(company.id, {
      id: company.id,
      domain: company.domain,
      name: company.name,
      firstSeenAt: company.firstSeenAt.toISOString(),
      lastSeenAt: company.lastSeenAt.toISOString(),
      foundBy: foundBy.get(company.id) ?? [],
    });
  }
  return out;
}

/** A company with the pipelines that found it, or undefined when it does not exist. */
export async function companyDetail(db: DbOrTx, id: string): Promise<CompanyDetail | undefined> {
  return (await companyDetails(db, [id])).get(id);
}
