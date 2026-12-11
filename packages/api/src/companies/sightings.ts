import type { CompanyDetail } from "@willy/shared";
import { type AnyColumn, eq, getTableName, inArray, sql } from "drizzle-orm";
import { anyId } from "../db/any-id";
import { companySightings, pipelines } from "../db/schema";
import { groupBy } from "../group-by";
import type { DbOrTx, Tx } from "../jobs/queue";

/** Records that the pipeline found each company, keeping the first sighting; returns the companies it found for the first time. */
export async function recordSightings(
  tx: Tx,
  pipelineId: string,
  rows: { companyId: string; sourceUrl: string }[],
  now: Date,
): Promise<string[]> {
  if (rows.length === 0) return [];
  const inserted = await tx
    .insert(companySightings)
    .values(rows.map((r) => ({ ...r, pipelineId, firstSeenAt: now })))
    .onConflictDoNothing()
    .returning({ companyId: companySightings.companyId });
  return inserted.map((r) => r.companyId);
}

/** The pipelines that found each of these companies, the first finder first (ties by name). */
export async function foundByOf(
  db: DbOrTx,
  companyIds: string[],
): Promise<Map<string, CompanyDetail["foundBy"]>> {
  const rows = await db
    .select({
      companyId: companySightings.companyId,
      pipelineId: companySightings.pipelineId,
      name: pipelines.name,
      sourceUrl: companySightings.sourceUrl,
      firstSeenAt: companySightings.firstSeenAt,
    })
    .from(companySightings)
    .innerJoin(pipelines, eq(pipelines.id, companySightings.pipelineId))
    .where(anyId(companySightings.companyId, companyIds))
    .orderBy(companySightings.firstSeenAt, pipelines.name);
  const byCompany = groupBy(rows, (r) => r.companyId);
  return new Map(
    [...byCompany].map(([id, found]) => [
      id,
      found.map(({ companyId: _, firstSeenAt, ...f }) => ({
        ...f,
        firstSeenAt: firstSeenAt.toISOString(),
      })),
    ]),
  );
}

/** The column with its table's name, so it binds to the outer row inside a subquery. */
const outer = (column: AnyColumn) =>
  sql`${sql.identifier(getTableName(column.table))}.${sql.identifier(column.name)}`;

/** The name of the pipeline that found the company first, ties by name; null when none did. */
export const firstFoundBy = (companyId: AnyColumn) =>
  sql<
    string | null
  >`(select p.name from ${companySightings} cs join ${pipelines} p on p.id = cs.pipeline_id where cs.company_id = ${outer(companyId)} order by cs.first_seen_at, p.name limit 1)`;

/** How many pipelines besides the first found the company. */
export const otherFoundByCount = (companyId: AnyColumn) =>
  sql<number>`greatest((select count(*) from ${companySightings} cs where cs.company_id = ${outer(companyId)}) - 1, 0)::int`;

/** Whether any of these pipelines found the company. */
export const foundByMatches = (companyId: AnyColumn, pipelineIds: string[]) =>
  sql`exists (select 1 from ${companySightings} cs where cs.company_id = ${outer(companyId)} and ${inArray(sql`cs.pipeline_id`, pipelineIds)})`;
