import {
  type EnrichNode,
  type EnrichStep,
  JOBS,
  type PageKind,
  type Signal,
  type SiteMeta,
} from "@willy/shared";
import { isNonCompanySite, siteOf } from "@willy/shared/site";
import { and, asc, eq, inArray, or, sql } from "drizzle-orm";
import { companies, companyAddresses, companyPages, flowResults } from "../db/schema";
import type { AppliedJob } from "../jobs/appliers";
import type { Tx } from "../jobs/queue";
import { touch } from "../live/touch";
import { enqueueStep } from "./enqueue";
import { acceptSite, queueFactsSteps, queueLatePagesStep, siteKeywords, startFacts } from "./facts";
import { followUp } from "./follow-up";
import { queuePostsSteps } from "./posts";
import { putResult } from "./results";
import { stampStep, writeSignals } from "./signals";
import type { StepNode } from "./steps";

const MAX_ORG_DATA = 10;
const MAX_FEEDS = 10;

/** Queues the company's first enrich steps, dns and http, and marks enrichment as requested. */
export async function startEnrich(
  tx: Tx,
  company: { id: string; domain: string },
  now: Date,
  priority = 0,
): Promise<void> {
  const { domain } = company;
  await enqueueStep(tx, company, "enrich_dns", "enrich_dns", { domain }, now, { priority });
  await enqueueStep(tx, company, "enrich_http", "enrich_http", { domain }, now, { priority });
  await tx.update(companies).set({ enrichRequestedAt: now }).where(eq(companies.id, company.id));
}

/** Writes the step's signals and stamps it. */
async function storeSignals(
  tx: Tx,
  companyId: string,
  step: EnrichStep,
  list: Signal[],
  job: AppliedJob,
  now: Date,
): Promise<void> {
  await writeSignals(tx, companyId, step, list, job.id);
  await stampStep(tx, companyId, step, now);
}

/** A node whose landing stores its signals and queues nothing. */
function signalsNode(
  type: "enrich_subdomains" | "enrich_jobs" | "enrich_github" | "enrich_status",
  step: EnrichStep,
): StepNode {
  return {
    async store(tx, company, job, now) {
      const { signals } = JOBS[type].result.parse(job.result);
      await storeSignals(tx, company.id, step, signals, job, now);
    },
  };
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Replaces the company's addresses, locking the rows it deletes in (host, ip) order and inserting the new ones sorted by host, then ip text. */
async function replaceAddresses(
  tx: Tx,
  companyId: string,
  addresses: { host: string; ip: string }[],
  now: Date,
): Promise<void> {
  const locked = await tx
    .select({ host: companyAddresses.host })
    .from(companyAddresses)
    .where(eq(companyAddresses.companyId, companyId))
    .orderBy(asc(companyAddresses.host), asc(companyAddresses.ip))
    .for("update");
  if (locked.length > 0) {
    await tx.delete(companyAddresses).where(eq(companyAddresses.companyId, companyId));
  }
  const rows = addresses
    .map((a) => ({ companyId, ...a, observedAt: now }))
    .sort((a, b) => (a.host === b.host ? compare(a.ip, b.ip) : compare(a.host, b.host)));
  if (rows.length > 0) await tx.insert(companyAddresses).values(rows).onConflictDoNothing();
}

/** Replaces the company's site pages, first of each URL, locking in URL order the rows it deletes or takes over; a site page takes over a search page at its URL. */
async function replaceSitePages(
  tx: Tx,
  companyId: string,
  pages: { url: string; kind: PageKind; text: string }[],
  now: Date,
): Promise<void> {
  const byUrl = new Map(pages.map((p) => [p.url, p] as const).reverse());
  const rows = [...byUrl.values()]
    .map((p) => ({ companyId, ...p, fetchedAt: now }))
    .sort((a, b) => (a.url < b.url ? -1 : a.url > b.url ? 1 : 0));
  const site = eq(companyPages.source, "site");
  const met =
    rows.length === 0
      ? site
      : or(
          site,
          inArray(
            companyPages.url,
            rows.map((r) => r.url),
          ),
        );
  const locked = await tx
    .select({ url: companyPages.url })
    .from(companyPages)
    .where(and(eq(companyPages.companyId, companyId), met))
    .orderBy(asc(companyPages.url))
    .for("update");
  if (locked.length > 0) {
    await tx.delete(companyPages).where(
      and(
        eq(companyPages.companyId, companyId),
        inArray(
          companyPages.url,
          locked.map((p) => p.url),
        ),
      ),
    );
  }
  if (rows.length === 0) return;
  await tx
    .insert(companyPages)
    .values(rows)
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

/** The site's name from the home page: its organization's name, else its Open Graph site name. */
export function crawlName(meta: SiteMeta): string | undefined {
  return (meta.orgName ?? meta.siteName)?.trim() || undefined;
}

/** Renames a company still named by its domain to its site's name from the crawl, touching its card and lead; true when it changed the row. The caller holds the company lock. */
export async function renameFromSite(tx: Tx, companyId: string): Promise<boolean> {
  const siteName = sql<string>`${flowResults.data}->>'name'`;
  const renamed = await tx
    .update(companies)
    .set({ name: siteName })
    .from(flowResults)
    .where(
      and(
        eq(companies.id, companyId),
        eq(companies.name, companies.domain),
        eq(flowResults.companyId, companies.id),
        eq(flowResults.node, "site"),
        sql`${siteName} IS NOT NULL`,
        sql`${siteName} <> ${companies.domain}`,
      ),
    )
    .returning({ id: companies.id });
  if (renamed.length === 0) return false;
  touch(tx, { kind: "card", companyId });
  touch(tx, { kind: "lead", companyId });
  return true;
}

/** The enrich flow's nodes, named after their job types. */
export const ENRICH_STEP_NODES: Record<EnrichNode, StepNode> = {
  enrich_dns: {
    async store(tx, company, job, now) {
      const { signals, addresses } = JOBS.enrich_dns.result.parse(job.result);
      await storeSignals(tx, company.id, "dns", signals, job, now);
      await replaceAddresses(tx, company.id, addresses, now);
    },
  },
  enrich_http: {
    async store(tx, company, job, now) {
      const { signals } = JOBS.enrich_http.result.parse(job.result);
      await storeSignals(tx, company.id, "http", signals, job, now);
    },
    async next(sp, company, job, now) {
      const { finalUrl } = JOBS.enrich_http.result.parse(job.result);
      if (finalUrl === null) return;
      if (siteOf(finalUrl) !== company.domain && isNonCompanySite(finalUrl)) return;
      const payload = { domain: company.domain, baseUrl: finalUrl };
      await enqueueStep(sp, company, "enrich_pages", "enrich_pages", payload, now, {
        priority: job.priority,
      });
    },
  },
  enrich_pages: {
    async store(tx, company, job, now) {
      const result = JOBS.enrich_pages.result.parse(job.result);
      await storeSignals(tx, company.id, "pages", result.signals, job, now);
      await replaceSitePages(tx, company.id, result.pages, now);
      const orgData = result.orgData.slice(0, MAX_ORG_DATA);
      const findings = acceptSite(orgData);
      const feeds = result.feeds.slice(0, MAX_FEEDS);
      const keywords = siteKeywords(orgData, result.siteMeta);
      const name = crawlName(result.siteMeta);
      await putResult(tx, company.id, "site", { findings, feeds, keywords, name }, null, now);
    },
    async next(sp, stored, job, now, ctx) {
      const { links, siteMeta } = JOBS.enrich_pages.result.parse(job.result);
      const siteName = stored.name === stored.domain ? crawlName(siteMeta) : undefined;
      const company = siteName ? { ...stored, name: siteName } : stored;
      const { domain, name } = company;
      const opts = { priority: job.priority };
      await enqueueStep(
        sp,
        company,
        "enrich_subdomains",
        "enrich_subdomains",
        { domain },
        now,
        opts,
      );
      const jobs = { domain, name, careersLinks: links.careers };
      await enqueueStep(sp, company, "enrich_jobs", "enrich_jobs", jobs, now, opts);
      const github = { domain, name, githubLinks: links.github };
      await enqueueStep(sp, company, "enrich_github", "enrich_github", github, now, opts);
      const status = { domain, name, statusLinks: links.status };
      await enqueueStep(sp, company, "enrich_status", "enrich_status", status, now, opts);
      await followUp(sp, ctx, { domain, step: "pages" }, async (facts, factsCtx) => {
        if (!(await startFacts(facts, company, now))) {
          await queueLatePagesStep(facts, company, now, factsCtx, job.priority);
          return;
        }
        await queueFactsSteps(facts, company, now, factsCtx, job.priority);
        await followUp(facts, factsCtx, { domain, step: "posts" }, (posts) =>
          queuePostsSteps(posts, company, now, job.priority),
        );
      });
    },
  },
  enrich_subdomains: signalsNode("enrich_subdomains", "subdomains"),
  enrich_jobs: signalsNode("enrich_jobs", "jobs"),
  enrich_github: signalsNode("enrich_github", "github"),
  enrich_status: signalsNode("enrich_status", "status"),
};
