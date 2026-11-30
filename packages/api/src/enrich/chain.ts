import { eq } from "drizzle-orm";
import { companies } from "../db/schema";
import { enqueue, type Tx } from "../jobs/queue";

/** Queues the first enrichment steps for a company and marks enrichment as requested. */
export async function startEnrichment(
  tx: Tx,
  company: { id: string; domain: string; name: string },
  now: Date,
): Promise<void> {
  const { domain } = company;
  await enqueue(tx, "enrich_dns", { domain }, { now, idempotencyKey: `enrich:dns:${domain}` });
  await enqueue(tx, "enrich_http", { domain }, { now, idempotencyKey: `enrich:http:${domain}` });
  await tx.update(companies).set({ enrichRequestedAt: now }).where(eq(companies.id, company.id));
}
