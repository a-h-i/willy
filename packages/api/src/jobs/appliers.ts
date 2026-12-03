import type { JobType } from "@willy/shared";
import { applyCloudRanges } from "../cloud/ranges";
import { applySourceRun } from "../companies/merge";
import { applyStep } from "../flows/steps";
import { applyEmbedTexts } from "../industry/embeds";
import { applyQualifyFit } from "../qualify/applier";
import type { ApplyContext } from "./after-commit";
import type { Tx } from "./queue";

export interface AppliedJob {
  id: string;
  type: string;
  payload: unknown;
  result: unknown;
  flowNode: string | null;
  priority: number;
  companyId: string | null;
  /** The worker session completing the job. */
  sessionId: string | null;
  /** What `prepareStep` computed from the result before the completing transaction. */
  prepared?: unknown;
}

export { type AfterCommit, type ApplyContext, runAfterCommit } from "./after-commit";

export type Applier = (tx: Tx, job: AppliedJob, now: Date, ctx: ApplyContext) => Promise<void>;

/** Side effects of a completed job, run inside the completing transaction. */
export const appliers: Record<JobType, Applier> = {
  ping: async () => {},
  embed_texts: applyEmbedTexts,
  source_run: async (tx, job, now, ctx) => {
    await applySourceRun(tx, job, now, ctx);
  },
  enrich_dns: applyStep,
  enrich_http: applyStep,
  enrich_pages: applyStep,
  enrich_subdomains: applyStep,
  enrich_jobs: applyStep,
  enrich_github: applyStep,
  qualify_fit: applyQualifyFit,
  wikidata_lookup: applyStep,
  search_tavily: applyStep,
  llm_extract: applyStep,
  feed_fetch: applyStep,
  hn_search: applyStep,
  cloud_ranges: applyCloudRanges,
};
