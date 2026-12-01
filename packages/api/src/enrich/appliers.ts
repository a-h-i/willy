import { type EnrichStep, JOBS, type PageKind, type Signal, signalKey } from "@willy/shared";
import { and, eq } from "drizzle-orm";
import {
  companies,
  companyPages,
  enrichSteps,
  leads,
  signalFirstSeen,
  signals,
} from "../db/schema";
import type { AppliedJob, ApplyContext } from "../jobs/appliers";
import type { Tx } from "../jobs/queue";
import { evaluateCompany } from "../rules/evaluate";
import { continueAfterHttp, continueAfterPages } from "./chain";

type Company = typeof companies.$inferSelect;

async function companyFor(tx: Tx, domain: string): Promise<Company | undefined> {
  const [row] = await tx.select().from(companies).where(eq(companies.domain, domain));
  return row;
}

/** Replaces the company's signals for one step with the result's signals of that step, one per key, records first-seen for keys never seen before and re-evaluates the company's rules, leaving a failed evaluation to the rules sweep. */
async function replaceSignals(
  tx: Tx,
  company: Company,
  step: EnrichStep,
  results: Signal[],
  job: AppliedJob,
  now: Date,
  { logger }: ApplyContext,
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
    jobId: job.id,
  }));
  if (rows.length > 0) {
    await tx.insert(signals).values(rows);
    await tx
      .insert(signalFirstSeen)
      .values(rows.map((r) => ({ companyId: r.companyId, key: r.key, firstSeenAt: r.observedAt })))
      .onConflictDoNothing();
  }
  await tx
    .insert(enrichSteps)
    .values({ companyId: company.id, step, completedAt: now })
    .onConflictDoUpdate({
      target: [enrichSteps.companyId, enrichSteps.step],
      set: { completedAt: now },
    });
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

async function replacePages(
  tx: Tx,
  company: Company,
  pages: { url: string; kind: PageKind; text: string }[],
  now: Date,
): Promise<void> {
  await tx.delete(companyPages).where(eq(companyPages.companyId, company.id));
  if (pages.length === 0) return;
  await tx
    .insert(companyPages)
    .values(pages.map((p) => ({ companyId: company.id, ...p, fetchedAt: now })))
    .onConflictDoNothing({ target: [companyPages.companyId, companyPages.url] });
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
    await replaceSignals(tx, company, step, result.signals, job, now, ctx);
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
  await replaceSignals(tx, company, "http", result.signals, job, now, ctx);
  await continueAfterHttp(tx, company, result.finalUrl, now);
}

/** Stores pages signals and page text, then queues subdomains, jobs and github. */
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
  await replaceSignals(tx, company, "pages", result.signals, job, now, ctx);
  await replacePages(tx, company, result.pages, now);
  await continueAfterPages(tx, company, result.links, now);
}
