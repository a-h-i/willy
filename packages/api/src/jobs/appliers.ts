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
import { applyQualifyFit } from "../qualify/applier";
import type { Tx } from "./queue";

export interface AppliedJob {
  id: string;
  type: string;
  payload: unknown;
  result: unknown;
}

export interface ApplyContext {
  logger: Logger;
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
};
