import type { StepJobPayload } from "@willy/shared/engine";
import { errorMessage } from "@willy/shared/log";
import { KeepWritesError, onJobFailed } from "../jobs/queue";
import "./nodes";
import { advance, forceStop, requeued } from "./run";

export { nodeTypes, registerNodeType } from "./registry";
export { advance, type EngineOptions, type StepEvent, startRun } from "./run";
export type * from "./types";
export { currentView } from "./view";

onJobFailed("step", async (tx, job, now) => {
  const { runId, nodeId } = job.payload as StepJobPayload;
  if (!job.failed) return requeued(tx, runId, job.id, { now });
  try {
    await tx.transaction((sp) => advance(sp, runId, { nodeId, failed: job.error }, { now }));
  } catch (err) {
    await forceStop(tx, runId, nodeId, errorMessage(err), { now });
    throw new KeepWritesError(errorMessage(err));
  }
});
