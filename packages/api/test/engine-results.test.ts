import { beforeEach, describe, expect, test } from "bun:test";
import type { EntityRef, JsonValue } from "@willy/shared/engine";
import { asc, eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../src/db/client";
import { evidence, jobs, runNodes, runs } from "../src/db/schema";
import { type NodeResult, registerNodeType, startRun } from "../src/engine";
import { createWorkerToken } from "../src/workers/tokens";
import { edge, findingResult, insertCompany, insertPipeline, stepNode } from "./engine-fixtures";
import { testApp, workerApi } from "./helpers";

const seen = new Map<string, Record<string, NodeResult>>();

registerNodeType(
  {
    type: "test.outcome",
    label: "Test outcome",
    configSchema: z.object({ outcome: z.json().optional() }),
    inPorts: ["in"],
    outPorts: () => ["out"],
    execution: "inline",
  },
  async ({ node }) => ({
    ports: ["out"],
    ...(node.config.outcome === undefined ? {} : { outcome: node.config.outcome as JsonValue }),
  }),
);

registerNodeType(
  {
    type: "test.capture",
    label: "Test capture",
    configSchema: z.object({}),
    inPorts: ["in"],
    outPorts: () => ["out"],
    execution: "inline",
  },
  async ({ run, results }) => {
    seen.set(run.id, await results());
    return { ports: ["out"] };
  },
);

registerNodeType(
  {
    type: "test.decline",
    label: "Test decline",
    configSchema: z.object({}),
    inPorts: ["in"],
    outPorts: () => ["out"],
    execution: "step",
  },
  async () => null,
);

type App = Awaited<ReturnType<typeof testApp>>["app"];

let app: App;
let db: Db;
let userId: string;
let company: EntityRef;
let token: string;

beforeEach(async () => {
  let user: { id: string };
  ({ app, db, user } = await testApp());
  userId = user.id;
  company = await insertCompany(db);
  token = (await createWorkerToken(db, "w")).token;
});

async function start(doc: Parameters<typeof insertPipeline>[1]): Promise<string> {
  const pipelineId = await insertPipeline(db, doc);
  const started = await db.transaction((tx) =>
    startRun(tx, { pipelineId, entity: company, trigger: { kind: "click", userId } }),
  );
  if (!("runId" in started)) throw new Error("run not started");
  return started.runId;
}

const outcomeNode = (id: string, outcome?: JsonValue) => ({
  id,
  type: "test.outcome",
  config: (outcome === undefined ? {} : { outcome }) as JsonValue,
});

describe("a node's results", () => {
  test("carry each upstream node's type, outcome and stored findings with their evidence ids", async () => {
    const runId = await start({
      nodes: [
        stepNode("s", "alpha"),
        outcomeNode("o", { matched: true, points: 5 }),
        outcomeNode("plain"),
        { id: "c", type: "test.capture", config: {} },
      ],
      edges: [edge("s", "o"), edge("o", "plain"), edge("plain", "c")],
    });
    const api = workerApi(app, token, { capabilities: ["tool:alpha"] });
    const [job] = (await (await api.claim(1)).json()) as { id: string; leaseToken: string }[];
    if (!job) throw new Error("no job");
    const done = await api.complete(job.id, job.leaseToken, findingResult("company.name", "Acme"));
    expect(done.status).toBe(204);

    const [stored] = await db.select({ id: evidence.id }).from(evidence);
    const results = seen.get(runId);
    expect(results).toEqual({
      s: {
        type: "test.step",
        ports: ["out"],
        outcome: null,
        findings: [
          {
            evidenceId: stored?.id ?? "",
            kind: "company.name",
            value: "Acme",
            source: { url: "https://acme.example/" },
            seenAt: "2026-12-01T00:00:00.000Z",
          },
        ],
      },
      o: {
        type: "test.outcome",
        ports: ["out"],
        outcome: { matched: true, points: 5 },
        findings: [],
      },
      plain: { type: "test.outcome", ports: ["out"], outcome: null, findings: [] },
    });
    const nodes = await db
      .select({ nodeId: runNodes.nodeId, outcome: runNodes.outcome })
      .from(runNodes)
      .where(eq(runNodes.runId, runId))
      .orderBy(asc(runNodes.nodeId));
    expect(nodes).toContainEqual({ nodeId: "o", outcome: { matched: true, points: 5 } });
  });

  test("reach CEL as results[id].outcome", async () => {
    const runId = await start({
      nodes: [
        outcomeNode("o", { points: 7 }),
        { id: "b", type: "branch", config: { condition: 'results["o"].outcome.points == 7' } },
        { id: "c", type: "test.capture", config: {} },
      ],
      edges: [edge("o", "b"), { from: { node: "b", port: "true" }, to: { node: "c", port: "in" } }],
    });
    const [run] = await db.select({ state: runs.state }).from(runs).where(eq(runs.id, runId));
    expect(run?.state).toBe("done");
    expect(seen.has(runId)).toBe(true);
  });
});

describe("a step builder that returns null", () => {
  test("settles its node done with its out ports and no job, and the nodes downstream run", async () => {
    const runId = await start({
      nodes: [
        { id: "d", type: "test.decline", config: {} },
        { id: "c", type: "test.capture", config: {} },
      ],
      edges: [edge("d", "c")],
    });
    const [run] = await db.select({ state: runs.state }).from(runs).where(eq(runs.id, runId));
    expect(run?.state).toBe("done");
    const nodes = await db
      .select({
        nodeId: runNodes.nodeId,
        state: runNodes.state,
        ports: runNodes.ports,
        jobId: runNodes.jobId,
        outcome: runNodes.outcome,
      })
      .from(runNodes)
      .where(eq(runNodes.runId, runId))
      .orderBy(asc(runNodes.nodeId));
    expect(nodes).toEqual([
      { nodeId: "c", state: "done", ports: ["out"], jobId: null, outcome: null },
      { nodeId: "d", state: "done", ports: ["out"], jobId: null, outcome: { declined: true } },
    ]);
    expect(await db.select().from(jobs)).toEqual([]);
    expect(seen.get(runId)).toEqual({
      d: { type: "test.decline", ports: ["out"], outcome: { declined: true }, findings: [] },
    });
  });

  test("the pipeline's counts read the declined node as skipped, the run state stays done", async () => {
    const runId = await start({
      nodes: [
        { id: "d", type: "test.decline", config: {} },
        { id: "c", type: "test.capture", config: {} },
      ],
      edges: [edge("d", "c")],
    });
    const [run] = await db
      .select({ pipelineId: runs.pipelineId })
      .from(runs)
      .where(eq(runs.id, runId));
    const counts = (await (await app.request(`/pipelines/${run?.pipelineId}/counts`)).json()) as {
      nodes: { nodeId: string; counts: { done: number; skipped: number } }[];
    };
    expect(counts.nodes.map((n) => [n.nodeId, n.counts.done, n.counts.skipped])).toEqual([
      ["d", 0, 1],
      ["c", 1, 0],
    ]);
    const skipped = await app.request(
      `/pipelines/${run?.pipelineId}/runs?node=d&nodeState=skipped`,
    );
    const items = (
      (await skipped.json()) as { items: { nodes: { nodeId: string; state: string }[] }[] }
    ).items;
    expect(items).toHaveLength(1);
    expect(items[0]?.nodes.map((n) => [n.nodeId, n.state])).toEqual([
      ["d", "skipped"],
      ["c", "done"],
    ]);
  });
});
