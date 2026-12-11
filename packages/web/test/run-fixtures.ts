import type { RunDetail, RunNodeView, RunView } from "@willy/shared/engine";

export const RUN_ID = "7a1f0c52-3b8e-4d6a-9c11-5e2d4f6a8b01";
export const PIPELINE_ID = "9b2e1d63-4c9f-4e7b-8d22-6f3e5a7b9c02";
export const COMPANY_ID = "3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f";
export const OTHER_COMPANY_ID = "4d5e6f70-8b9c-4d0e-9f10-2b3c4d5e6f70";
const AT = "2026-12-02T10:00:00.000Z";

export const node = (over: Partial<RunNodeView> = {}): RunNodeView => ({
  nodeId: "fetch",
  state: "done",
  ports: ["out"],
  error: null,
  startedAt: AT,
  finishedAt: "2026-12-02T10:00:04.000Z",
  evidenceCount: 0,
  waitReason: null,
  question: null,
  ...over,
});

export const run = (over: Partial<RunView> = {}): RunView => ({
  id: RUN_ID,
  pipelineId: PIPELINE_ID,
  pipelineName: "Find fits",
  version: 3,
  trigger: "click",
  startedBy: null,
  entity: { type: "company", id: COMPANY_ID, name: "Acme Robotics" },
  state: "running",
  reason: null,
  createdAt: new Date(Date.now() - 5 * 60_000).toISOString(),
  finishedAt: null,
  nodes: [node()],
  ...over,
});

export const detailNode = (over: Partial<RunDetail["nodes"][number]> = {}) => ({
  ...node(),
  attempts: 1,
  connector: null,
  usage: null,
  admitted: null,
  decision: null,
  evidence: [],
  ...over,
});

export const runDetail = (over: Partial<RunDetail> = {}): RunDetail => ({
  ...run(),
  nodes: [detailNode()],
  ...over,
});
