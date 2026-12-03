import {
  acceptExtract,
  type Capability,
  FindingSchema,
  type FlowNode,
  JOBS,
  type JobType,
  truncate,
} from "@willy/shared";
import { and, asc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client";
import { companies, companyPages, jobs } from "../db/schema";
import { evaluateOrDefer, stampStep } from "../enrich/appliers";
import type { AppliedJob, Applier, ApplyContext } from "../jobs/appliers";
import { type DbOrTx, enqueueOnce, type StepJob, stripNul, type Tx } from "../jobs/queue";
import { acceptWikidata, landSearch, mergeFacts, missingKinds, queueSearchReaders } from "./facts";
import { followUp } from "./follow-up";
import { mergePosts } from "./posts";
import { putResult } from "./results";

interface StepCompany {
  id: string;
  domain: string;
  name: string;
}

interface StepNode {
  /** The step's own write: its accepted result. */
  store(tx: Tx, company: StepCompany, job: AppliedJob, now: Date, ctx: ApplyContext): Promise<void>;
  /** What the landing triggers, inside a savepoint. */
  next(sp: Tx, company: StepCompany, job: AppliedJob, now: Date, ctx: ApplyContext): Promise<void>;
}

/** Facts nodes answered by a model, whose findings `prepareStep` accepts before the completion. */
const MODEL_NODES: ReadonlySet<string> = new Set<FlowNode>([
  "pages",
  "search-local",
  "search-gemini",
]);

const PreparedFindingsSchema = z.array(FindingSchema);
const MAX_FINDINGS = 20;
const MAX_POST_ITEMS = 30;

/** A facts node answered by a model: stores the findings `prepareStep` accepted under its own name, then re-merges. */
function modelNode(node: FlowNode): StepNode {
  return {
    async store(tx, company, job, now) {
      const parsed = PreparedFindingsSchema.safeParse(job.prepared);
      const findings = parsed.success ? parsed.data.slice(0, MAX_FINDINGS) : [];
      await putResult(tx, company.id, node, { findings }, job.id, now);
    },
    async next(sp, company, _job, now, ctx) {
      await mergeFacts(sp, company, now, ctx);
    },
  };
}

const NODES: Partial<Record<FlowNode, StepNode>> = {
  wikidata: {
    async store(tx, company, job, now) {
      const result = JOBS.wikidata_lookup.result.parse(job.result);
      const findings = acceptWikidata(result).map((f) => ({ ...f, jobId: job.id }));
      await putResult(tx, company.id, "wikidata", { findings }, job.id, now);
    },
    async next(sp, company, _job, now, ctx) {
      await mergeFacts(sp, company, now, ctx);
    },
  },
  search: {
    async store(tx, company, job, now, ctx) {
      const { results } = JOBS.search_tavily.result.parse(job.result);
      const pages = await landSearch(tx, company, "company", results, job.id, now, ctx);
      await putResult(tx, company.id, "search", { pages }, job.id, now);
    },
    async next(sp, company, _job, now, ctx) {
      await queueSearchReaders(sp, company, now, ctx);
    },
  },
  feeds: {
    async store(tx, company, job, now, ctx) {
      const { items } = JOBS.feed_fetch.result.parse(job.result);
      await putResult(
        tx,
        company.id,
        "feeds",
        { items: items.slice(0, MAX_POST_ITEMS) },
        job.id,
        now,
      );
      if (await stampStep(tx, company.id, "posts", now))
        await evaluateOrDefer(tx, company, now, ctx);
    },
    async next(sp, company, _job, now, ctx) {
      await mergePosts(sp, company, now, ctx);
    },
  },
  hn: {
    async store(tx, company, job, now, ctx) {
      const { stories } = JOBS.hn_search.result.parse(job.result);
      await putResult(tx, company.id, "hn", { items: stories }, job.id, now);
      if (await stampStep(tx, company.id, "posts", now))
        await evaluateOrDefer(tx, company, now, ctx);
    },
    async next(sp, company, _job, now, ctx) {
      await mergePosts(sp, company, now, ctx);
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
      if (await stampStep(tx, company.id, "posts", now))
        await evaluateOrDefer(tx, company, now, ctx);
    },
    async next(sp, company, _job, now, ctx) {
      await mergePosts(sp, company, now, ctx);
    },
  },
  pages: modelNode("pages"),
  "search-local": modelNode("search-local"),
  "search-gemini": modelNode("search-gemini"),
};

/** Accepts a model step's findings before its completion opens a transaction: reads the job unlocked and checks each quote against the documents it was sent; undefined for any other job or a result that does not parse. */
export async function prepareStep(db: Db, jobId: string, result: unknown): Promise<unknown> {
  const [job] = await db
    .select({ type: jobs.type, flowNode: jobs.flowNode, payload: jobs.payload })
    .from(jobs)
    .where(eq(jobs.id, jobId));
  if (job?.type !== "llm_extract" || !MODEL_NODES.has(job.flowNode ?? "")) return undefined;
  const parsed = JOBS.llm_extract.result.safeParse(stripNul(result));
  const payload = JOBS.llm_extract.payload.safeParse(job.payload);
  if (!parsed.success || !payload.success) return undefined;
  return acceptExtract(parsed.data.output, payload.data.documents, jobId);
}

/** False for a facts model step whose company's current run has every core kind. */
export async function stepNeeded(db: DbOrTx, job: StepJob): Promise<boolean> {
  if (job.companyId === null || !MODEL_NODES.has(job.flowNode ?? "")) return true;
  return (await missingKinds(db, job.companyId)).length > 0;
}

/** Queues a flow node's step for the company unless one is active, at `priority` (0 by default), without waiting on an active one. */
export function enqueueStep(
  tx: Tx,
  company: { id: string; domain: string },
  node: FlowNode,
  type: JobType,
  payload: unknown,
  now: Date,
  { requires, priority = 0 }: { requires?: Capability[]; priority?: number } = {},
): Promise<boolean> {
  return enqueueOnce(tx, type, payload, {
    now,
    idempotencyKey: `flow:${node}:${company.domain}`,
    priority,
    requires,
    flow: { node, companyId: company.id },
  });
}

/** Lands a completed step under its company's row lock: the node's own write, then its follow-up in a savepoint. */
export const applyStep: Applier = async (tx, job, now, ctx) => {
  if (job.flowNode === null || job.companyId === null) return;
  const node = NODES[job.flowNode as FlowNode];
  if (!node) return;
  const [company] = await tx
    .select({ id: companies.id, domain: companies.domain, name: companies.name })
    .from(companies)
    .where(eq(companies.id, job.companyId))
    .for("update");
  if (!company) return;
  await node.store(tx, company, job, now, ctx);
  ctx.logger.debug({ domain: company.domain, node: job.flowNode, jobId: job.id }, "step landed");
  await followUp(tx, ctx, { domain: company.domain, step: job.flowNode }, (sp) =>
    node.next(sp, company, job, now, ctx),
  );
};
