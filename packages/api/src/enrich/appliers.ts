import { type EnrichStep, JOBS, type PageKind, type Signal, signalKey } from "@willy/shared";
import { and, eq, sql } from "drizzle-orm";
import {
  companies,
  companyPages,
  enrichSteps,
  leads,
  signalFirstSeen,
  signals,
} from "../db/schema";
import { landSite, queueFactsSteps, startFacts } from "../flows/facts";
import { followUp } from "../flows/follow-up";
import { queuePostsSteps } from "../flows/posts";
import type { AppliedJob, ApplyContext } from "../jobs/appliers";
import type { Tx } from "../jobs/queue";
import { requestReevaluation } from "../reevaluation/mark";
import { evaluateCompany } from "../rules/evaluate";
import { continueAfterHttp, continueAfterPages } from "./chain";

type Company = typeof companies.$inferSelect;

const MAX_ORG_DATA = 10;
const MAX_FEEDS = 10;

async function companyFor(tx: Tx, domain: string): Promise<Company | undefined> {
  const [row] = await tx.select().from(companies).where(eq(companies.domain, domain));
  return row;
}

/** Stamps a step as completed for the company; true when it had no stamp before. */
export async function stampStep(
  tx: Tx,
  companyId: string,
  step: EnrichStep,
  now: Date,
): Promise<boolean> {
  const [row] = await tx
    .insert(enrichSteps)
    .values({ companyId, step, completedAt: now })
    .onConflictDoUpdate({
      target: [enrichSteps.companyId, enrichSteps.step],
      set: { completedAt: now },
    })
    .returning({ created: sql<boolean>`xmax = 0` });
  return row?.created === true;
}

/** Re-evaluates the company's rules in a savepoint, leaving a failed evaluation to the rules sweep. */
export async function evaluateOrDefer(
  tx: Tx,
  company: { id: string; domain: string },
  now: Date,
  { logger }: Pick<ApplyContext, "logger">,
): Promise<void> {
  try {
    await tx.transaction((savepoint) => evaluateCompany(savepoint, company.id, now));
  } catch (err) {
    logger.error(
      { err, domain: company.domain },
      "rule evaluation failed; the rules sweep retries it",
    );
    await tx.update(leads).set({ rulesEvaluatedAt: null }).where(eq(leads.companyId, company.id));
  }
}

/** Replaces the company's signals for one step with the result's signals of that step, one per key, each with its job id from `jobIds` (else `jobId`), and records first-seen for keys never seen before. */
export async function writeSignals(
  tx: Tx,
  company: { id: string },
  step: EnrichStep,
  results: Signal[],
  jobId: string | null,
  now: Date,
  jobIds?: Map<string, string | null>,
): Promise<void> {
  // The company row lock comes first so steps of one company never interleave their key inserts.
  await tx.update(companies).set({ lastEnrichedAt: now }).where(eq(companies.id, company.id));
  await tx.delete(signals).where(and(eq(signals.companyId, company.id), eq(signals.step, step)));
  const byKey = new Map<string, Signal>();
  for (const s of results) {
    const key = signalKey(s);
    if (s.step === step && !byKey.has(key)) byKey.set(key, s);
  }
  const rows = [...byKey].map(([key, s]) => ({
    companyId: company.id,
    step: s.step,
    type: s.type,
    value: s.value,
    url: s.url,
    strength: s.strength,
    observedAt: new Date(s.observedAt),
    key,
    evidence: s.evidence ?? null,
    jobId: jobIds?.has(key) ? (jobIds.get(key) ?? null) : jobId,
  }));
  if (rows.length > 0) {
    await tx.insert(signals).values(rows);
    await tx
      .insert(signalFirstSeen)
      .values(rows.map((r) => ({ companyId: r.companyId, key: r.key, firstSeenAt: r.observedAt })))
      .onConflictDoNothing();
  }
}

/** Writes the step's signals as `writeSignals` does, stamps the step and re-evaluates the company's rules. */
export async function replaceSignals(
  tx: Tx,
  company: { id: string; domain: string },
  step: EnrichStep,
  results: Signal[],
  jobId: string | null,
  now: Date,
  ctx: Pick<ApplyContext, "logger">,
  jobIds?: Map<string, string | null>,
): Promise<void> {
  await writeSignals(tx, company, step, results, jobId, now, jobIds);
  await stampStep(tx, company.id, step, now);
  await evaluateOrDefer(tx, company, now, ctx);
}

/** Replaces the company's site pages, first of each URL; a site page takes over a search page at its URL. */
async function replacePages(
  tx: Tx,
  company: Company,
  pages: { url: string; kind: PageKind; text: string }[],
  now: Date,
): Promise<void> {
  await tx
    .delete(companyPages)
    .where(and(eq(companyPages.companyId, company.id), eq(companyPages.source, "site")));
  const byUrl = new Map(pages.map((p) => [p.url, p] as const).reverse());
  if (byUrl.size === 0) return;
  await tx
    .insert(companyPages)
    .values([...byUrl.values()].map((p) => ({ companyId: company.id, ...p, fetchedAt: now })))
    .onConflictDoUpdate({
      target: [companyPages.companyId, companyPages.url],
      set: {
        kind: sql`excluded.kind`,
        text: sql`excluded.text`,
        fetchedAt: now,
        source: "site",
        title: null,
        snippet: null,
        score: null,
        publishedAt: null,
        purpose: null,
      },
    });
}

/** Builds an applier for a step that only stores signals. */
function signalsOnly(
  type: "enrich_dns" | "enrich_subdomains" | "enrich_jobs" | "enrich_github",
  step: EnrichStep,
) {
  return async (tx: Tx, job: AppliedJob, now: Date, ctx: ApplyContext): Promise<void> => {
    const { domain } = JOBS[type].payload.parse(job.payload);
    const result = JOBS[type].result.parse(job.result);
    const company = await companyFor(tx, domain);
    if (!company) return;
    await replaceSignals(tx, company, step, result.signals, job.id, now, ctx);
  };
}

export const applyDns = signalsOnly("enrich_dns", "dns");
export const applySubdomains = signalsOnly("enrich_subdomains", "subdomains");
export const applyJobs = signalsOnly("enrich_jobs", "jobs");
export const applyGithub = signalsOnly("enrich_github", "github");

/** Stores http signals and queues the pages step. */
export async function applyHttp(
  tx: Tx,
  job: AppliedJob,
  now: Date,
  ctx: ApplyContext,
): Promise<void> {
  const { domain } = JOBS.enrich_http.payload.parse(job.payload);
  const result = JOBS.enrich_http.result.parse(job.result);
  const company = await companyFor(tx, domain);
  if (!company) return;
  await replaceSignals(tx, company, "http", result.signals, job.id, now, ctx);
  await continueAfterHttp(tx, company, result.finalUrl, now);
}

/** Stores pages signals, page text and the site's organization data and feed links and queues subdomains, jobs and github; then starts a run when one is due, lands the `site` tier and queues the new run's facts and posts steps, and marks the company for a merge. */
export async function applyPages(
  tx: Tx,
  job: AppliedJob,
  now: Date,
  ctx: ApplyContext,
): Promise<void> {
  const { domain } = JOBS.enrich_pages.payload.parse(job.payload);
  const result = JOBS.enrich_pages.result.parse(job.result);
  const company = await companyFor(tx, domain);
  if (!company) return;
  await replaceSignals(tx, company, "pages", result.signals, job.id, now, ctx);
  await replacePages(tx, company, result.pages, now);
  await tx
    .update(companies)
    .set({
      siteData: {
        orgData: result.orgData.slice(0, MAX_ORG_DATA),
        feeds: result.feeds.slice(0, MAX_FEEDS),
      },
    })
    .where(eq(companies.id, company.id));
  await continueAfterPages(tx, company, result.links, now);
  await followUp(tx, ctx, { domain, step: "pages" }, async (sp, spCtx) => {
    const started = await startFacts(sp, company, now);
    await landSite(sp, company, now);
    if (!started) return;
    await queueFactsSteps(sp, company, now, spCtx);
    await followUp(sp, spCtx, { domain, step: "posts" }, (posts) =>
      queuePostsSteps(posts, company, now),
    );
  });
  await requestReevaluation(tx, company.id, now, { merge: true, logger: ctx.logger });
}
