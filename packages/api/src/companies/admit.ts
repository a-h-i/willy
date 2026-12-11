import type { EntityRef, NewEntity } from "@willy/shared/engine";
import type { Logger } from "@willy/shared/log";
import { and, eq, inArray, sql } from "drizzle-orm";
import { companies, evidence, runNodes } from "../db/schema";
import type { Tx } from "../jobs/queue";
import { ensureLead, touchLead } from "../leads/lifecycle";
import { isBlocklisted, readBlocklist } from "./blocklist";
import { recordSightings } from "./sightings";

/** What a source node's entities came to: the companies created, the domains blocklisted and how many were known. */
export interface Admitted {
  created: { id: string; domain: string }[];
  blocklisted: string[];
  known: number;
}

/** Admits a source node's entities: creates up to `maxNew` unknown, unblocked companies with their leads, stores the findings and the pipeline's sighting of created ones (and of known ones with `knownFindings`), records the outcome on the node and returns the created companies. */
export async function admit(
  tx: Tx,
  at: { runId: string; nodeId: string; pipelineId: string },
  entities: NewEntity[],
  opts: { maxNew: number; knownFindings: boolean; now: Date; logger: Logger },
): Promise<EntityRef[]> {
  const { maxNew, now } = opts;
  const byDomain = new Map<string, NewEntity>();
  for (const e of entities) {
    const seen = byDomain.get(e.domain);
    byDomain.set(e.domain, seen ? { ...seen, findings: [...seen.findings, ...e.findings] } : e);
  }
  const blocklist = await readBlocklist(tx);
  const blocklisted = [...byDomain.keys()].filter((d) => isBlocklisted(d, blocklist)).sort();
  const wanted = [...byDomain.keys()].filter((d) => !blocklisted.includes(d)).sort();
  const known = await companiesOf(tx, wanted);
  const knownDomains = new Set(known.map((k) => k.domain));
  const fresh = wanted.filter((d) => !knownDomains.has(d)).slice(0, maxNew);
  const created =
    fresh.length === 0
      ? []
      : await tx
          .insert(companies)
          .values(
            fresh.map((domain) => ({
              domain,
              name: byDomain.get(domain)?.name ?? domain,
              firstSeenAt: now,
              lastSeenAt: now,
            })),
          )
          .onConflictDoNothing({ target: companies.domain })
          .returning({ id: companies.id, domain: companies.domain });
  created.sort((x, y) => (x.domain < y.domain ? -1 : 1));
  const createdDomains = new Set(created.map((c) => c.domain));
  const createdIds = new Set(created.map((c) => c.id));
  known.push(
    ...(await companiesOf(
      tx,
      fresh.filter((d) => !createdDomains.has(d)),
    )),
  );
  for (const { id } of created) await ensureLead(tx, id, now);
  const stored = opts.knownFindings ? [...created, ...known] : created;
  await storeFindings(tx, at, stored, byDomain, now);
  const sighted = await recordSightings(
    tx,
    at.pipelineId,
    stored
      .map(({ id, domain }) => ({
        companyId: id,
        sourceUrl: byDomain.get(domain)?.findings[0]?.source.url ?? `https://${domain}`,
      }))
      .sort((x, y) => (x.companyId < y.companyId ? -1 : 1)),
    now,
  );
  for (const id of sighted) if (!createdIds.has(id)) touchLead(tx, id);
  const admitted: Admitted = { created, blocklisted, known: known.length };
  await tx
    .update(runNodes)
    .set({ admitted })
    .where(and(eq(runNodes.runId, at.runId), eq(runNodes.nodeId, at.nodeId)));
  opts.logger.debug(
    { ...at, created: created.length, blocklisted: blocklisted.length, known: known.length },
    "entities admitted",
  );
  return created.map(({ id }) => ({ type: "company" as const, id }));
}

/** The companies with these domains. */
async function companiesOf(tx: Tx, domains: string[]): Promise<{ id: string; domain: string }[]> {
  if (domains.length === 0) return [];
  return tx
    .select({ id: companies.id, domain: companies.domain })
    .from(companies)
    .where(inArray(companies.domain, domains));
}

/** Stores each company's findings as step evidence, skipping one whose kind's current step finding has the same value and URL. */
async function storeFindings(
  tx: Tx,
  at: { runId: string; nodeId: string },
  targets: { id: string; domain: string }[],
  byDomain: Map<string, NewEntity>,
  now: Date,
): Promise<void> {
  const rows = targets.flatMap(({ id, domain }) =>
    (byDomain.get(domain)?.findings ?? []).map((f) => ({
      entityId: id,
      kind: f.kind,
      value: f.value,
      url: f.source.url,
      quote: f.source.quote ?? null,
      seenAt: f.seenAt,
    })),
  );
  if (rows.length === 0) return;
  await tx.execute(sql`
    INSERT INTO ${evidence} (entity_type, entity_id, kind, value, source_url, source_quote, seen_at,
      source_kind, run_id, node_id, created_at)
    SELECT 'company', f."entityId", f.kind, coalesce(f.value, 'null'::jsonb), f.url, f.quote, f."seenAt", 'step',
      ${at.runId}::uuid, ${at.nodeId}, ${now.toISOString()}::timestamptz
    FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
      AS f("entityId" uuid, kind text, value jsonb, url text, quote text, "seenAt" timestamptz)
    WHERE NOT EXISTS (
      SELECT 1 FROM (
        SELECT e.value, e.source_url FROM ${evidence} e
        WHERE e.entity_type = 'company' AND e.entity_id = f."entityId" AND e.kind = f.kind
          AND e.source_kind = 'step'
        ORDER BY e.seen_at DESC, e.created_at DESC
        LIMIT 1
      ) cur
      WHERE cur.value = coalesce(f.value, 'null'::jsonb) AND cur.source_url = f.url
    )`);
}
