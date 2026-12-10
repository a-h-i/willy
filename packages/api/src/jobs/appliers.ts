import type { JobType } from "@willy/shared";
import type { StepJobPayload, StepResult } from "@willy/shared/engine";
import { advance } from "../engine/run";
import type { ApplyContext } from "./after-commit";
import { type CompletedJob, InvalidResultError, type Tx } from "./queue";

export { type AfterCommit, type ApplyContext, runAfterCommit } from "./after-commit";

export type Applier = (tx: Tx, job: CompletedJob, now: Date, ctx: ApplyContext) => Promise<void>;

/** Side effects of a completed job, run inside the completing transaction. */
export const appliers: Record<JobType, Applier> = {
  ping: async () => {},
  step: async (tx, job, now, { logger }) => {
    const { runId, nodeId } = job.payload as StepJobPayload;
    const result = job.result as StepResult;
    if (result.findings.some((f) => f.subject !== undefined)) {
      throw new InvalidResultError("subject not supported yet");
    }
    await advance(tx, runId, { nodeId, result }, { now, logger });
  },
};
