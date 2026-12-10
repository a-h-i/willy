import type { StepJobPayload } from "@willy/shared/engine";
import { onJobFailed } from "../jobs/queue";
import "./nodes";
import { advance, requeued } from "./run";

export { nodeTypes, registerNodeType } from "./registry";
export { advance, type EngineOptions, type StepEvent, startRun } from "./run";
export type * from "./types";
export { currentView } from "./view";

onJobFailed("step", (tx, job, now) => {
  const { runId, nodeId } = job.payload as StepJobPayload;
  if (!job.failed) return requeued(tx, runId, job.id, { now });
  return advance(tx, runId, { nodeId, failed: job.error }, { now });
});
