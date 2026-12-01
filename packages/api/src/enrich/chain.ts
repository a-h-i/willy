import type { EnrichStep } from "@willy/shared";
import { siteOf } from "@willy/shared/site";
import { eq } from "drizzle-orm";
import { companies } from "../db/schema";
import { enqueue, type Tx } from "../jobs/queue";

interface ChainCompany {
  id: string;
  domain: string;
  name: string;
}

function enqueueStep(
  tx: Tx,
  step: EnrichStep,
  payload: { domain: string } & Record<string, unknown>,
  now: Date,
) {
  return enqueue(tx, `enrich_${step}`, payload, {
    now,
    idempotencyKey: `enrich:${step}:${payload.domain}`,
  });
}

/** Queues the first enrichment steps for a company and marks enrichment as requested. */
export async function startEnrichment(tx: Tx, company: ChainCompany, now: Date): Promise<void> {
  const { domain } = company;
  await enqueueStep(tx, "dns", { domain }, now);
  await enqueueStep(tx, "http", { domain }, now);
  await tx.update(companies).set({ enrichRequestedAt: now }).where(eq(companies.id, company.id));
}

/** Queues the pages step after http, unless the site gave no final URL or redirected to another site. */
export async function continueAfterHttp(
  tx: Tx,
  company: ChainCompany,
  finalUrl: string | null,
  now: Date,
): Promise<void> {
  if (finalUrl === null || siteOf(finalUrl) !== company.domain) return;
  await enqueueStep(tx, "pages", { domain: company.domain, baseUrl: finalUrl }, now);
}

/** Queues the steps that follow pages, passing on the links pages found. */
export async function continueAfterPages(
  tx: Tx,
  company: ChainCompany,
  links: { careers: string[]; github: string[] },
  now: Date,
): Promise<void> {
  const { domain, name } = company;
  await enqueueStep(tx, "subdomains", { domain }, now);
  await enqueueStep(tx, "jobs", { domain, name, careersLinks: links.careers }, now);
  await enqueueStep(tx, "github", { domain, name, githubLinks: links.github }, now);
}
