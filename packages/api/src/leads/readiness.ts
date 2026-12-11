import type { LeadReadiness, ReadinessDetail } from "@willy/shared";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { evidence, leads, readiness, services } from "../db/schema";
import type { DbOrTx } from "../jobs/queue";

/** A company's latest readiness row for one active service. */
export interface LatestReadiness {
  id: string;
  companyId: string;
  service: { id: string; slug: string; name: string };
  score: number;
  disqualified: boolean;
  runId: string | null;
  nodeId: string;
  detail: ReadinessDetail;
  createdAt: Date;
}

/** The latest readiness row per company and service for these companies, only services active now, by company and service id. */
export async function latestReadiness(
  db: DbOrTx,
  companyIds: string[],
): Promise<LatestReadiness[]> {
  if (companyIds.length === 0) return [];
  const rows = await db
    .selectDistinctOn([readiness.companyId, readiness.serviceId], {
      id: readiness.id,
      companyId: readiness.companyId,
      serviceId: services.id,
      slug: services.slug,
      name: services.name,
      score: readiness.score,
      disqualified: readiness.disqualified,
      runId: readiness.runId,
      nodeId: readiness.nodeId,
      detail: readiness.detail,
      createdAt: readiness.createdAt,
    })
    .from(readiness)
    .innerJoin(services, and(eq(services.id, readiness.serviceId), eq(services.active, true)))
    .where(inArray(readiness.companyId, companyIds))
    .orderBy(
      readiness.companyId,
      readiness.serviceId,
      desc(readiness.createdAt),
      desc(readiness.id),
    );
  return rows.map(({ serviceId, slug, name, ...row }) => ({
    ...row,
    service: { id: serviceId, slug, name },
  }));
}

/** The lead's latest readiness per active service with the evidence each cites, flags read now; null for an unknown lead. */
export async function leadReadiness(db: DbOrTx, companyId: string): Promise<LeadReadiness | null> {
  const [lead] = await db
    .select({ id: leads.companyId })
    .from(leads)
    .where(eq(leads.companyId, companyId));
  if (!lead) return null;
  const rows = await latestReadiness(db, [companyId]);
  const cited = [
    ...new Set(rows.flatMap((r) => r.detail.citations.flatMap((c) => c.evidenceId ?? []))),
  ];
  const found =
    cited.length === 0
      ? []
      : await db
          .select({
            id: evidence.id,
            kind: evidence.kind,
            url: evidence.sourceUrl,
            title: sql<string | null>`${evidence.value}->>'title'`,
            quote: sql<
              string | null
            >`coalesce(${evidence.sourceQuote}, ${evidence.value}->>'quote')`,
            flagged: evidence.flagged,
          })
          .from(evidence)
          .where(
            and(
              inArray(evidence.id, cited),
              eq(evidence.entityType, "company"),
              eq(evidence.entityId, companyId),
            ),
          );
  const byId = new Map(found.map((e) => [e.id, e]));
  const entries = rows
    .toSorted(
      (a, b) =>
        Number(a.disqualified) - Number(b.disqualified) ||
        b.score - a.score ||
        a.service.slug.localeCompare(b.service.slug),
    )
    .map((row) => ({
      service: { slug: row.service.slug, name: row.service.name },
      score: row.score,
      disqualified: row.disqualified,
      createdAt: row.createdAt.toISOString(),
      detail: row.detail,
      evidence: row.detail.citations.flatMap(({ ref, evidenceId }) => {
        const cite = evidenceId === null ? undefined : byId.get(evidenceId);
        return cite ? [{ ...cite, ref }] : [];
      }),
    }));
  return { services: entries };
}
