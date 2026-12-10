import type { LeadDetail } from "@willy/shared";
import { and, desc, eq, sql } from "drizzle-orm";
import { companyDetail } from "../companies/detail";
import { leads, leadTransitionServices, leadTransitions, services } from "../db/schema";
import type { DbOrTx } from "../jobs/queue";
import { getLeadSettings } from "../settings/repo";
import { lifecycleSegments } from "./history";
import { probablyColdSql } from "./lists";
import { isProspect } from "./prospect";

/** One lead with its company, status, lifecycle and latest pitch, or null when the company or its lead does not exist. */
export async function getLead(
  db: DbOrTx,
  companyId: string,
  now: Date,
): Promise<LeadDetail | null> {
  const company = await companyDetail(db, companyId);
  if (!company) return null;
  const { probablyColdDays } = await getLeadSettings(db);
  const [[lead], lifecycle, pitched] = await Promise.all([
    db
      .select({
        status: leads.status,
        statusAt: leads.statusAt,
        userActedAt: leads.userActedAt,
        probablyCold: probablyColdSql(probablyColdDays, now),
        prospect: sql<boolean>`${isProspect}`,
      })
      .from(leads)
      .where(eq(leads.companyId, companyId)),
    lifecycleSegments(db, companyId, now),
    db
      .select({ slug: services.slug, name: leadTransitionServices.serviceName })
      .from(leadTransitionServices)
      .leftJoin(services, eq(services.id, leadTransitionServices.serviceId))
      .where(
        eq(
          leadTransitionServices.transitionId,
          db
            .select({ id: leadTransitions.id })
            .from(leadTransitions)
            .where(
              and(
                eq(leadTransitions.companyId, companyId),
                eq(leadTransitions.toStatus, "contacted"),
              ),
            )
            .orderBy(desc(leadTransitions.at), desc(leadTransitions.id))
            .limit(1),
        ),
      )
      .orderBy(leadTransitionServices.serviceName),
  ]);
  if (!lead) return null;
  return {
    company,
    status: lead.status,
    statusAt: lead.statusAt.toISOString(),
    prospect: lead.prospect,
    userActed: lead.userActedAt !== null,
    probablyCold: lead.probablyCold,
    probablyColdDays,
    lifecycle,
    pitched,
  };
}
