import { beforeEach, describe, expect, test } from "bun:test";
import type { EntityRef, PipelineDoc } from "@willy/shared/engine";
import { asc, eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { jobs, runNodes, runs } from "../src/db/schema";
import { startRun } from "../src/engine";
import { createWorkerToken } from "../src/workers/tokens";
import { findingResult, insertCompany, insertPipeline, stepNode } from "./engine-fixtures";
import { testApp, workerApi } from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];

let app: App;
let db: Db;
let userId: string;
let company: EntityRef;
let token: string;

beforeEach(async () => {
  ({
    app,
    db,
    user: { id: userId },
  } = await testApp());
  company = await insertCompany(db);
  token = (await createWorkerToken(db, "w")).token;
});

const branch = (id: string, condition: string) => ({ id, type: "branch", config: { condition } });
const link = (from: string, fromPort: string, to: string) => ({
  from: { node: from, port: fromPort },
  to: { node: to, port: "in" },
});

async function startOn(doc: PipelineDoc): Promise<string> {
  const pipelineId = await insertPipeline(db, doc);
  const started = await db.transaction((tx) =>
    startRun(tx, { pipelineId, entity: company, trigger: { kind: "click", userId } }),
  );
  if (!("runId" in started)) throw new Error("run not started");
  return started.runId;
}

/** Claims the next step job and completes it with a finding. */
async function completeNext(kind: string, value: unknown): Promise<string> {
  const api = workerApi(app, token, { capabilities: ["tool:t"] });
  const claimed = (await (await api.claim(5)).json()) as {
    id: string;
    payload: { nodeId: string };
    leaseToken: string;
  }[];
  const [job] = claimed;
  if (!job) throw new Error("no job claimed");
  const res = await api.complete(job.id, job.leaseToken, findingResult(kind, value));
  expect(res.status).toBe(204);
  return job.payload.nodeId;
}

const states = async (runId: string) =>
  Object.fromEntries(
    (
      await db
        .select({ nodeId: runNodes.nodeId, state: runNodes.state })
        .from(runNodes)
        .where(eq(runNodes.runId, runId))
        .orderBy(asc(runNodes.nodeId))
    ).map((r) => [r.nodeId, r.state]),
  );

describe("joins", () => {
  test("two parents of a join completing at once queue the join once", async () => {
    const runId = await startOn({
      nodes: [stepNode("a", "t"), stepNode("b", "t"), stepNode("j", "t")],
      edges: [link("a", "out", "j"), link("b", "out", "j")],
    });
    const api = workerApi(app, token, { capabilities: ["tool:t"] });
    const parents = (await (await api.claim(5)).json()) as { id: string; leaseToken: string }[];
    expect(parents).toHaveLength(2);

    const statuses = await Promise.all(
      parents.map(
        async (j) => (await api.complete(j.id, j.leaseToken, findingResult("k.x", 1))).status,
      ),
    );
    expect(statuses).toEqual([204, 204]);
    const joinJobs = (await db.select({ payload: jobs.payload }).from(jobs)).filter(
      (j) => (j.payload as { nodeId: string }).nodeId === "j",
    );
    expect(joinJobs).toHaveLength(1);
    expect(await states(runId)).toEqual({ a: "done", b: "done", j: "queued" });

    expect(await completeNext("k.y", 2)).toBe("j");
    const [run] = await db.select().from(runs).where(eq(runs.id, runId));
    expect(run?.state).toBe("done");
  });
});

describe("branch", () => {
  test("a condition over the view takes the true port and skips the false path", async () => {
    const runId = await startOn({
      nodes: [
        stepNode("a", "t"),
        branch("br", 'view["company.size"] > 10'),
        stepNode("yes", "t"),
        stepNode("no", "t"),
      ],
      edges: [
        { from: { node: "a", port: "out" }, to: { node: "br", port: "in" } },
        link("br", "true", "yes"),
        link("br", "false", "no"),
      ],
    });
    expect(await completeNext("company.size", 40)).toBe("a");
    expect(await states(runId)).toEqual({ a: "done", br: "done", no: "skipped", yes: "queued" });
  });

  test("a condition over results reads the upstream node's ports and findings", async () => {
    const runId = await startOn({
      nodes: [
        stepNode("a", "t"),
        branch("br", 'results["a"].findings[0].value == "Acme"'),
        stepNode("yes", "t"),
        stepNode("no", "t"),
      ],
      edges: [
        { from: { node: "a", port: "out" }, to: { node: "br", port: "in" } },
        link("br", "true", "yes"),
        link("br", "false", "no"),
      ],
    });
    await completeNext("company.name", "Acme");
    expect(await states(runId)).toMatchObject({ yes: "queued", no: "skipped" });
  });

  test("a condition over results reads seenAt in the view's ISO form", async () => {
    const runId = await startOn({
      nodes: [
        stepNode("a", "t"),
        branch("br", 'results["a"].findings[0].seenAt == "2026-12-01T00:00:00.000Z"'),
        stepNode("yes", "t"),
        stepNode("no", "t"),
      ],
      edges: [
        { from: { node: "a", port: "out" }, to: { node: "br", port: "in" } },
        link("br", "true", "yes"),
        link("br", "false", "no"),
      ],
    });
    await completeNext("company.name", "Acme");
    expect(await states(runId)).toMatchObject({ yes: "queued", no: "skipped" });
  });

  test("a condition compares the view's seenAt with now", async () => {
    const runId = await startOn({
      nodes: [
        stepNode("a", "t"),
        branch("br", 'now - seenAt["company.size"] > duration("24h") && "company.size" in seenAt'),
        stepNode("yes", "t"),
        stepNode("no", "t"),
      ],
      edges: [
        { from: { node: "a", port: "out" }, to: { node: "br", port: "in" } },
        link("br", "true", "yes"),
        link("br", "false", "no"),
      ],
    });
    await completeNext("company.size", 40);
    expect(await states(runId)).toMatchObject({ yes: "queued", no: "skipped" });
  });

  test("a join waits for the path still in flight, and proceeds once it settles", async () => {
    const runId = await startOn({
      nodes: [
        stepNode("a", "t"),
        branch("br", "false"),
        stepNode("b", "t"),
        stepNode("c", "t"),
        stepNode("j", "t"),
      ],
      edges: [
        { from: { node: "a", port: "out" }, to: { node: "br", port: "in" } },
        link("br", "true", "b"),
        link("br", "false", "c"),
        { from: { node: "b", port: "out" }, to: { node: "j", port: "in" } },
        { from: { node: "c", port: "out" }, to: { node: "j", port: "in" } },
      ],
    });
    await completeNext("company.size", 40);
    expect(await states(runId)).toMatchObject({ b: "skipped", c: "queued", j: "pending" });
    expect(await completeNext("company.name", "Acme")).toBe("c");
    expect(await states(runId)).toMatchObject({ c: "done", j: "queued" });
    expect(await completeNext("company.url", "x")).toBe("j");
    const [run] = await db.select().from(runs).where(eq(runs.id, runId));
    expect(run?.state).toBe("done");
  });

  test("a condition that fails at runtime stops the run at the branch", async () => {
    const runId = await startOn({
      nodes: [stepNode("a", "t"), branch("br", 'view["missing"] > 1'), stepNode("yes", "t")],
      edges: [
        { from: { node: "a", port: "out" }, to: { node: "br", port: "in" } },
        link("br", "true", "yes"),
      ],
    });
    await completeNext("company.size", 40);
    const [run] = await db.select().from(runs).where(eq(runs.id, runId));
    expect(run?.state).toBe("stopped");
    expect(run?.reason).toStartWith("br: ");
    expect(await states(runId)).toMatchObject({ br: "failed", yes: "skipped" });
  });
});
