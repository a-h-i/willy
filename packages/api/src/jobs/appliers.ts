import type { JobType } from "@willy/shared";
import type { Tx } from "./queue";

export interface AppliedJob {
  id: string;
  type: string;
  payload: unknown;
  result: unknown;
}

export type Applier = (tx: Tx, job: AppliedJob) => Promise<void>;

/** Side effects of a completed job, run inside the completing transaction. */
export const appliers: Record<JobType, Applier> = {
  ping: async () => {},
  echo_llm: async () => {},
};
