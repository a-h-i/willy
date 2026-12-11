import type { ReadinessDetail } from "@willy/shared";
import { and, desc, eq, inArray } from "drizzle-orm";
import { readiness, services } from "../db/schema";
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
