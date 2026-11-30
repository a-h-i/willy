import type { JobType } from "@willy/shared";
import { applySourceRun } from "../companies/merge";
import type { Tx } from "./queue";

export interface AppliedJob {
  id: string;
  type: string;
  payload: unknown;
  result: unknown;
}

export type Applier = (tx: Tx, job: AppliedJob, now: Date) => Promise<void>;

/** Side effects of a completed job, run inside the completing transaction. */
export const appliers: Record<JobType, Applier> = {
  ping: async () => {},
  source_run: async (tx, job, now) => {
    await applySourceRun(tx, job, now);
  },
  enrich_dns: async () => {},
  enrich_http: async () => {},
  enrich_pages: async () => {},
  enrich_subdomains: async () => {},
  enrich_jobs: async () => {},
  enrich_github: async () => {},
};
