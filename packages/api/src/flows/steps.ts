import {
  acceptExtract,
  ENRICH_NODES,
  FACTS_TIERS,
  FindingSchema,
  type FlowNode,
  JOBS,
  POSTS_NODES,
  truncate,
} from "@willy/shared";
import { and, asc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { carriedPriority } from "../companies/first-pass";
import { companies, companyPages } from "../db/schema";
import type { AppliedJob, Applier, ApplyContext } from "../jobs/appliers";
import { type DbOrTx, type StepJob, stripNul, type Tx } from "../jobs/queue";
import { requestReevaluation } from "../reevaluation/mark";
import { ENRICH_STEP_NODES } from "./enrich";
import {
  acceptWikidata,
  landSearch,
  missingKinds,
  queueSearchReaders,
  wikidataKeywords,
} from "./facts";
import { followUp } from "./follow-up";
import { putResult } from "./results";

interface StepCompany {
  id: string;
  domain: string;
  name: string;
}

export interface StepNode {
  /** The step's own write: its accepted result. */
  store(tx: Tx, company: StepCompany, job: AppliedJob, now: Date, ctx: ApplyContext): Promise<void>;
  /** What the landing queues, inside a savepoint. */
  next?(sp: Tx, company: StepCompany, job: AppliedJob, now: Date, ctx: ApplyContext): Promise<void>;
}

/** Facts nodes answered by a model, whose findings `prepareStep` accepts before the completion. */
export const MODEL_NODES: ReadonlySet<string> = new Set<FlowNode>([
  "pages",
  "search-local",
  "search-remote",
]);

/** Nodes whose landing the pass merges into the company's facts, posts or cloud signals; the crawl's lands the `site` tier, dns's the addresses. */
const MERGED_NODES: ReadonlySet<FlowNode> = new Set<FlowNode>([
  ...FACTS_TIERS,
  ...POSTS_NODES,
  "enrich_pages",
  "enrich_dns",
]);

/** Nodes whose landing is new evidence about the company. */
const EVIDENCE_NODES: ReadonlySet<FlowNode> = new Set<FlowNode>(ENRICH_NODES);

const PreparedFindingsSchema = z.array(FindingSchema);
const MAX_FINDINGS = 20;
const MAX_POST_ITEMS = 30;

/** A facts node answered by a model: stores the findings `prepareStep` accepted under its own name. */
function modelNode(node: FlowNode): StepNode {
  return {
    async store(tx, company, job, now) {
      const parsed = PreparedFindingsSchema.safeParse(job.prepared);
      const findings = parsed.success ? parsed.data.slice(0, MAX_FINDINGS) : [];
      await putResult(tx, company.id, node, { findings }, job.id, now);
    },
  };
}

const NODES: Partial<Record<FlowNode, StepNode>> = {
  ...ENRICH_STEP_NODES,
  wikidata: {
    async store(tx, company, job, now) {
      const result = JOBS.wikidata_lookup.result.parse(job.result);
      const findings = acceptWikidata(result).map((f) => ({ ...f, jobId: job.id }));
      const keywords = wikidataKeywords(result);
      await putResult(tx, company.id, "wikidata", { findings, keywords }, job.id, now);
    },
  },
  search: {
    async store(tx, company, job, now, ctx) {
      const { results } = JOBS.search_tavily.result.parse(job.result);
      const pages = await landSearch(tx, company, "company", results, job.id, now, ctx);
      await putResult(tx, company.id, "search", { pages }, job.id, now);
    },
    async next(sp, company, job, now, ctx) {
      await queueSearchReaders(sp, company, now, ctx, job.priority);
    },
  },
  feeds: {
    async store(tx, company, job, now) {
      const { items } = JOBS.feed_fetch.result.parse(job.result);
      await putResult(
        tx,
        company.id,
        "feeds",
        { items: items.slice(0, MAX_POST_ITEMS) },
        job.id,
        now,
      );
    },
  },
  hn: {
    async store(tx, company, job, now) {
      const { stories } = JOBS.hn_search.result.parse(job.result);
      await putResult(tx, company.id, "hn", { items: stories }, job.id, now);
    },
  },
  search_posts: {
    async store(tx, company, job, now, ctx) {
      const { results } = JOBS.search_tavily.result.parse(job.result);
      await landSearch(tx, company, "posts", results, job.id, now, ctx);
      const pages = await tx
        .select({
          url: companyPages.url,
          title: companyPages.title,
          snippet: companyPages.snippet,
          publishedAt: companyPages.publishedAt,
        })
        .from(companyPages)
        .where(and(eq(companyPages.companyId, company.id), eq(companyPages.purpose, "posts")))
        .orderBy(sql`${companyPages.score} DESC NULLS LAST`, asc(companyPages.url))
        .limit(MAX_POST_ITEMS);
      const items = pages.map((p) => ({
        url: p.url,
        title: truncate(p.title ?? "", 300),
        text: truncate(p.snippet ?? "", 500),
        ...(p.publishedAt ? { publishedAt: p.publishedAt.toISOString() } : {}),
        platform: "search" as const,
        companyFeed: false,
      }));
      await putResult(tx, company.id, "search_posts", { items }, job.id, now);
    },
  },
  pages: modelNode("pages"),
  "search-local": modelNode("search-local"),
  "search-remote": modelNode("search-remote"),
};

/** Accepts a model step's findings before its completion opens a transaction, from the job row read unlocked: checks each quote against the documents it was sent; undefined for any other job or a result that does not parse. */
export function prepareStep(
  job: { id: string; type: string; flowNode: string | null; payload: unknown },
  result: unknown,
): unknown {
  if (job.type !== "llm_extract" || !MODEL_NODES.has(job.flowNode ?? "")) return undefined;
  const parsed = JOBS.llm_extract.result.safeParse(stripNul(result));
  const payload = JOBS.llm_extract.payload.safeParse(job.payload);
  if (!parsed.success || !payload.success) return undefined;
  return acceptExtract(parsed.data.output, payload.data.documents, job.id);
}

/** True for a company's facts model step, the only step `stepNeeded` can end. */
export function stepChecked(job: StepJob): job is StepJob & { companyId: string } {
  return job.companyId !== null && MODEL_NODES.has(job.flowNode ?? "");
}

/** False for a facts model step whose company's current run has every core kind. */
export async function stepNeeded(db: DbOrTx, job: StepJob): Promise<boolean> {
  if (!stepChecked(job)) return true;
  return (await missingKinds(db, job.companyId)).length > 0;
}

/** Lands a completed step without locking its company: the node's own write, its follow-up in a savepoint at the priority the step carries, then the company's re-evaluation mark, with evidence after an enrich node and asking for a merge after a facts or posts node, the crawl or dns. */
export const applyStep: Applier = async (tx, job, now, ctx) => {
  if (job.flowNode === null || job.companyId === null) return;
  const nodeName = job.flowNode as FlowNode;
  const node = NODES[nodeName];
  if (!node) return;
  const [row] = await tx
    .select({
      id: companies.id,
      domain: companies.domain,
      name: companies.name,
      firstPassAt: companies.firstPassAt,
    })
    .from(companies)
    .where(eq(companies.id, job.companyId));
  if (!row) return;
  const { firstPassAt, ...company } = row;
  await node.store(tx, company, job, now, ctx);
  ctx.logger.debug({ domain: company.domain, node: nodeName, jobId: job.id }, "step landed");
  const next = node.next;
  if (next) {
    await followUp(tx, ctx, { domain: company.domain, step: nodeName }, (sp, spCtx) =>
      next(
        sp,
        company,
        { ...job, priority: carriedPriority(job.priority, firstPassAt) },
        now,
        spCtx,
      ),
    );
  }
  await requestReevaluation(tx, company.id, now, {
    evidence: EVIDENCE_NODES.has(nodeName),
    merge: MERGED_NODES.has(nodeName),
    logger: ctx.logger,
  });
};
