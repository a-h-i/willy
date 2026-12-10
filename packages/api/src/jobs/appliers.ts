import type { JobType } from "@willy/shared";
import type { ApplyContext } from "./after-commit";
import type { CompletedJob, Tx } from "./queue";

export { type AfterCommit, type ApplyContext, runAfterCommit } from "./after-commit";

export type Applier = (tx: Tx, job: CompletedJob, now: Date, ctx: ApplyContext) => Promise<void>;

/** Side effects of a completed job, run inside the completing transaction. */
export const appliers: Record<JobType, Applier> = {
  ping: async () => {},
  step: async () => {},
};
