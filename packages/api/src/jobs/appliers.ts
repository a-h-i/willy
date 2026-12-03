import type { JobType } from "@willy/shared";
import type { Logger } from "@willy/shared/log";
import { applySourceRun } from "../companies/merge";
import {
  applyDns,
  applyGithub,
  applyHttp,
  applyJobs,
  applyPages,
  applySubdomains,
} from "../enrich/appliers";
import { applyStep } from "../flows/steps";
import type { IssueRecorder } from "../issues/record";
import { applyQualifyFit } from "../qualify/applier";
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

export type AfterCommit = () => void | Promise<void>;

export interface ApplyContext {
  logger: Logger;
  issues: IssueRecorder;
  /** Runs `fn` once the completing transaction has committed; never when it rolls back. */
  afterCommit(fn: AfterCommit): void;
}

/** Runs the functions an applier registered, in order, logging any that throws. */
export async function runAfterCommit(fns: AfterCommit[], logger: Logger): Promise<void> {
  for (const fn of fns) {
    try {
      await fn();
    } catch (err) {
      logger.error({ err }, "after-commit work failed");
    }
  }
}

export type Applier = (tx: Tx, job: AppliedJob, now: Date, ctx: ApplyContext) => Promise<void>;

/** Side effects of a completed job, run inside the completing transaction. */
export const appliers: Record<JobType, Applier> = {
  ping: async () => {},
  source_run: async (tx, job, now) => {
    await applySourceRun(tx, job, now);
  },
  enrich_dns: applyDns,
  enrich_http: applyHttp,
  enrich_pages: applyPages,
  enrich_subdomains: applySubdomains,
  enrich_jobs: applyJobs,
  enrich_github: applyGithub,
  qualify_fit: applyQualifyFit,
  wikidata_lookup: applyStep,
  search_tavily: applyStep,
  llm_extract: applyStep,
  feed_fetch: applyStep,
  hn_search: applyStep,
};
