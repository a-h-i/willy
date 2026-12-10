import type { StepJobPayload } from "@willy/shared/engine";
import { onJobFailed } from "../jobs/queue";
import "./nodes";
import { advance } from "./run";

export { nodeTypes, registerNodeType } from "./registry";
export { advance, type EngineOptions, type StepEvent, startRun } from "./run";
export type * from "./types";
export { currentView } from "./view";

onJobFailed("step", (tx, job, now) => {
  const { runId, nodeId } = job.payload as StepJobPayload;
  return advance(tx, runId, { nodeId, failed: job.error }, { now });
});
