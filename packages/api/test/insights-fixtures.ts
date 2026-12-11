import type { LeadStatus, TransitionActor } from "@willy/shared";
import { and, eq, sql } from "drizzle-orm";
import {
  companies,
  companySightings,
  leads,
  leadTransitionServices,
  leadTransitions,
  pipelines,
  services,
} from "../src/db/schema";
import type { DbOrTx } from "../src/jobs/queue";
import { ACTIVATED } from "./helpers";

/** Inserts a pipeline named `name` and returns its id. */
export async function seedPipeline(db: DbOrTx, name: string): Promise<string> {
  const [row] = await db.insert(pipelines).values({ name }).returning({ id: pipelines.id });
  if (!row) throw new Error("pipeline not created");
  return row.id;
}

/** Inserts an activated service and returns its id. */
export async function seedService(db: DbOrTx, slug: string, name: string): Promise<string> {
  const [row] = await db
    .insert(services)
    .values({ slug, name, pitch: `${name} pitch`, ...ACTIVATED })
    .returning({ id: services.id });
  if (!row) throw new Error("service not created");
  return row.id;
}

/** Inserts a company and its lead, admitted by willy's first `new` at `admittedAt`, found by the `foundBy` pipelines; returns the company id. */
export async function seedLead(
  db: DbOrTx,
  opts: { domain: string; admittedAt: Date; foundBy?: string[] },
): Promise<string> {
  const { domain, admittedAt } = opts;
  const [company] = await db
    .insert(companies)
    .values({ domain, name: domain, firstSeenAt: admittedAt, lastSeenAt: admittedAt })
    .returning({ id: companies.id });
  if (!company) throw new Error("company not created");
  await db.insert(leads).values({ companyId: company.id, status: "new", statusAt: admittedAt });
  await db
    .insert(leadTransitions)
    .values({ companyId: company.id, toStatus: "new", actor: "willy", at: admittedAt });
  for (const pipelineId of opts.foundBy ?? []) {
    await db.insert(companySightings).values({
      companyId: company.id,
      pipelineId,
      sourceUrl: `https://${domain}/`,
      firstSeenAt: admittedAt,
    });
  }
  return company.id;
}

/** Records a move of the lead to `to` at `at` (unique per lead) with its services, and sets the lead to its latest transition; returns the transition id. */
export async function move(
  db: DbOrTx,
  companyId: string,
  to: LeadStatus,
  at: Date,
  opts: { services?: string[]; reset?: boolean; actor?: TransitionActor } = {},
): Promise<string> {
  const [taken] = await db
    .select({ id: leadTransitions.id })
    .from(leadTransitions)
    .where(and(eq(leadTransitions.companyId, companyId), eq(leadTransitions.at, at)));
  if (taken) throw new Error(`lead ${companyId} already has a transition at ${at.toISOString()}`);
  const [lead] = await db
    .select({ status: leads.status })
    .from(leads)
    .where(eq(leads.companyId, companyId));
  const [row] = await db
    .insert(leadTransitions)
    .values({
      companyId,
      fromStatus: lead?.status ?? null,
      toStatus: to,
      actor: opts.actor ?? "willy",
      reset: opts.reset ?? false,
      at,
    })
    .returning({ id: leadTransitions.id });
  if (!row) throw new Error("transition not created");
  for (const serviceId of opts.services ?? []) {
    const [service] = await db
      .select({ name: services.name })
      .from(services)
      .where(eq(services.id, serviceId));
    if (!service) throw new Error(`service ${serviceId} not found`);
    await db
      .insert(leadTransitionServices)
      .values({ transitionId: row.id, serviceId, serviceName: service.name });
  }
  await db.execute(sql`
    update leads l set status = t.to_status, status_at = t.at
    from (
      select to_status, at from lead_transitions
      where company_id = ${companyId}
      order by at desc, id desc limit 1
    ) t
    where l.company_id = ${companyId}
  `);
  return row.id;
}
