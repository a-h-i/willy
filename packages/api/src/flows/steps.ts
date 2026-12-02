import { type Capability, type FlowNode, JOBS, type JobType } from "@willy/shared";
import { eq } from "drizzle-orm";
import { companies } from "../db/schema";
import type { AppliedJob, Applier, ApplyContext } from "../jobs/appliers";
import { enqueueOnce, type Tx } from "../jobs/queue";
import { acceptWikidata, landSearch, mergeFacts } from "./facts";
import { followUp } from "./follow-up";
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
    async next() {},
  },
};

/** Queues a flow node's step for the company unless one is active, at priority 0, without waiting on an active one. */
export function enqueueStep(
  tx: Tx,
  company: { id: string; domain: string },
  node: FlowNode,
  type: JobType,
  payload: unknown,
  now: Date,
  requires?: Capability[],
): Promise<boolean> {
  return enqueueOnce(tx, type, payload, {
    now,
    idempotencyKey: `flow:${node}:${company.domain}`,
    priority: 0,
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
