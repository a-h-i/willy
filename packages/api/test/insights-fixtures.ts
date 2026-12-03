import {
  DEFAULT_FILTERS,
  type LeadStatus,
  type Signal,
  signalKey,
  type TransitionActor,
} from "@willy/shared";
import { and, eq, sql } from "drizzle-orm";
import {
  companies,
  companySources,
  leads,
  leadTransitionServices,
  leadTransitions,
  services,
  signalFirstSeen,
  signals,
  sources,
} from "../src/db/schema";
import type { DbOrTx } from "../src/jobs/queue";
import { ACTIVATED } from "./helpers";

/** Inserts a source named `name` and returns its id. */
export async function seedSource(db: DbOrTx, name: string): Promise<string> {
  const [row] = await db
    .insert(sources)
    .values({ kind: "yc", name, config: {}, filters: DEFAULT_FILTERS })
    .returning({ id: sources.id });
  if (!row) throw new Error("source not created");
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

/** Inserts a company and its lead, admitted by willy's first `new` at `admittedAt`, found by `sources`; returns the company id. */
export async function seedLead(
  db: DbOrTx,
  opts: { domain: string; admittedAt: Date; sources?: string[] },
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
  for (const sourceId of opts.sources ?? []) {
    await db
      .insert(companySources)
      .values({ companyId: company.id, sourceId, facts: {}, sourceUrl: `https://${domain}/` });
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

/** A signal's type and value, checked against its type. */
export type SeedSignal = Signal extends infer S
  ? S extends Signal
    ? Pick<S, "type" | "value">
    : never
  : never;

let signalSeq = 0;

/** Inserts a live signal of the company keyed by `signalKey`, and its key's first sighting at `firstSeenAt`; returns the key. */
export async function seedSignal(
  db: DbOrTx,
  companyId: string,
  signal: SeedSignal,
  firstSeenAt: Date,
): Promise<string> {
  const url = `https://signal-${++signalSeq}.example/`;
  const key = signalKey({ ...signal, url } as Pick<Signal, "type" | "value" | "url">);
  await db.insert(signals).values({
    companyId,
    step: "dns",
    type: signal.type,
    value: signal.value,
    url,
    strength: "medium",
    key,
  });
  await seedFirstSeen(db, companyId, key, firstSeenAt);
  return key;
}

/** Records the company's first sighting of `key` at `at`, with no live signal. */
export async function seedFirstSeen(db: DbOrTx, companyId: string, key: string, at: Date) {
  await db.insert(signalFirstSeen).values({ companyId, key, firstSeenAt: at });
}
