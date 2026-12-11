import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { EntityRef } from "@willy/shared/engine";
import { asc, eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { runNodes, runs } from "../src/db/schema";
import { startRun } from "../src/engine";
import { insertCompany, insertPipeline, portEdge, stepNode, waitNode } from "./engine-fixtures";
import { captureRefresh, testApp } from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];

let app: App;
let db: Db;
let userId: string;
let refresh: ReturnType<typeof captureRefresh>;

beforeEach(async () => {
  let user: { id: string };
  ({ app, db, user } = await testApp());
  userId = user.id;
  refresh = captureRefresh();
});

afterEach(() => refresh.restore());

const QUESTION = "Send the intro to this company?";
const approvalNode = (id: string, question = QUESTION) => ({
  id,
  type: "approval",
  config: { question },
});

/** A pipeline whose approval `ok` leads to step `go` when approved and `drop` when rejected. */
const gated = (name = "Gate") =>
  insertPipeline(
    db,
    {
      nodes: [approvalNode("ok"), stepNode("go", "send"), stepNode("drop", "archive")],
      edges: [portEdge("ok", "approved", "go"), portEdge("ok", "rejected", "drop")],
    },
    name,
  );

async function start(pipelineId: string, entity: EntityRef | null, at?: Date): Promise<string> {
  const started = await db.transaction((tx) =>
    startRun(tx, { pipelineId, entity, trigger: { kind: "click", userId } }, at ? { now: at } : {}),
  );
  if (!("runId" in started)) throw new Error("run not started");
  return started.runId;
}

const decide = (runId: string, nodeId: string, body: unknown) =>
  app.request(`/runs/${runId}/nodes/${nodeId}/decision`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const list = async () => {
  const res = await app.request("/approvals");
  expect(res.status).toBe(200);
  return (await res.json()) as {
    items: Record<string, unknown>[];
    total: number;
  };
};

const nodesOf = (runId: string) =>
  db
    .select({ nodeId: runNodes.nodeId, state: runNodes.state, ports: runNodes.ports })
    .from(runNodes)
    .where(eq(runNodes.runId, runId))
    .orderBy(asc(runNodes.nodeId));

describe("GET /approvals", () => {
  test("lists held approvals oldest first with question, pipeline, company and held since", async () => {
    const pipelineId = await gated("Outreach gate");
    const acme = await insertCompany(db, "acme.example");
    const beta = await insertCompany(db, "beta.example");
    const later = await start(pipelineId, beta, new Date("2026-12-02T10:00:00Z"));
    const earlier = await start(pipelineId, acme, new Date("2026-12-01T10:00:00Z"));
    const other = await insertPipeline(db, { nodes: [waitNode("w")], edges: [] });
    await start(other, acme);

    expect(await list()).toEqual({
      items: [
        {
          runId: earlier,
          nodeId: "ok",
          question: QUESTION,
          pipelineId,
          pipelineName: "Outreach gate",
          version: 1,
          entity: { type: "company", id: acme.id, name: "acme.example" },
          heldSince: "2026-12-01T10:00:00.000Z",
        },
        expect.objectContaining({ runId: later, heldSince: "2026-12-02T10:00:00.000Z" }),
      ],
      total: 2,
    });
  });

  test("returns at most 100 with the total of all pending", async () => {
    const pipelineId = await insertPipeline(db, { nodes: [approvalNode("ok")], edges: [] });
    for (let i = 0; i < 101; i++) {
      await start(pipelineId, await insertCompany(db, `c${i}.example`));
    }
    const { items, total } = await list();
    expect(items).toHaveLength(100);
    expect(total).toBe(101);
  });

  test("runId and nodeId filter the list to that run's held approvals, past the oldest 100 too", async () => {
    const pipelineId = await insertPipeline(db, {
      nodes: [approvalNode("ok"), approvalNode("also", "And this?")],
      edges: [],
    });
    for (let i = 0; i < 100; i++) {
      await start(pipelineId, await insertCompany(db, `c${i}.example`), new Date(2026, 0, 1, 0, i));
    }
    const newest = await start(pipelineId, await insertCompany(db, "new.example"));
    const filtered = async (query: string) => {
      const res = await app.request(`/approvals?${query}`);
      expect(res.status).toBe(200);
      return (await res.json()) as { items: { runId: string; nodeId: string }[]; total: number };
    };

    const byRun = await filtered(`runId=${newest}`);
    expect(byRun.total).toBe(2);
    expect(byRun.items.map((i) => [i.runId, i.nodeId]).sort()).toEqual([
      [newest, "also"],
      [newest, "ok"],
    ]);
    expect(await filtered(`runId=${newest}&nodeId=ok`)).toMatchObject({
      items: [{ runId: newest, nodeId: "ok" }],
      total: 1,
    });
    expect((await app.request("/approvals?runId=nope")).status).toBe(400);
    expect((await app.request(`/approvals?nodeId=ok`)).status).toBe(400);
  });

  test("leaves out decided and stopped approvals", async () => {
    const pipelineId = await gated();
    const decided = await start(pipelineId, await insertCompany(db, "a.example"));
    const stopped = await start(pipelineId, await insertCompany(db, "b.example"));
    expect((await decide(decided, "ok", { decision: "approve" })).status).toBe(200);
    expect((await app.request(`/runs/${stopped}/stop`, { method: "POST" })).status).toBe(204);
    expect(await list()).toEqual({ items: [], total: 0 });
  });
});

describe("POST /runs/{id}/nodes/{nodeId}/decision", () => {
  test("approve takes approved, records who decided and publishes pipelines", async () => {
    const runId = await start(await gated(), await insertCompany(db));
    refresh.messages.length = 0;
    const res = await decide(runId, "ok", { decision: "approve" });
    expect(res.status).toBe(200);
    const outcome = {
      decision: "approve",
      note: null,
      by: userId,
      at: expect.any(String),
      via: "dashboard",
    };
    expect(await res.json()).toEqual(outcome);
    expect(await nodesOf(runId)).toMatchObject([
      { nodeId: "drop", state: "skipped" },
      { nodeId: "go", state: "queued" },
      { nodeId: "ok", state: "done", ports: ["approved"] },
    ]);
    const [held] = await db
      .select({ outcome: runNodes.outcome })
      .from(runNodes)
      .where(eq(runNodes.nodeId, "ok"));
    expect(held?.outcome).toEqual(outcome);
    expect(refresh.messages.map((m) => m.subject)).toContain("refresh.pipelines");
  });

  test("reject with a note takes rejected and the run goes on", async () => {
    const runId = await start(await gated(), await insertCompany(db));
    const res = await decide(runId, "ok", { decision: "reject", note: " not this quarter " });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ decision: "reject", note: "not this quarter" });
    expect(await nodesOf(runId)).toMatchObject([
      { nodeId: "drop", state: "queued" },
      { nodeId: "go", state: "skipped" },
      { nodeId: "ok", state: "done", ports: ["rejected"] },
    ]);
    const [run] = await db.select({ state: runs.state }).from(runs).where(eq(runs.id, runId));
    expect(run?.state).toBe("running");
  });

  test("the run's decided node shows the decision, its note, who decided by name, when and where", async () => {
    const runId = await start(await gated(), await insertCompany(db));
    await decide(runId, "ok", { decision: "reject", note: "not this quarter" });
    const res = await app.request(`/runs/${runId}`);
    const nodes = ((await res.json()) as { nodes: { nodeId: string; decision: unknown }[] }).nodes;

    expect(nodes.find((n) => n.nodeId === "ok")?.decision).toEqual({
      decision: "reject",
      note: "not this quarter",
      by: "Linda Loman",
      at: expect.any(String),
      via: "dashboard",
    });
    expect(nodes.find((n) => n.nodeId === "go")?.decision).toBeNull();
  });

  test("the run shows the held node's question until it is decided", async () => {
    const runId = await start(await gated(), await insertCompany(db));
    const read = async () =>
      (
        (await (await app.request(`/runs/${runId}`)).json()) as {
          nodes: { nodeId: string; question: string | null }[];
        }
      ).nodes.find((n) => n.nodeId === "ok");
    expect(await read()).toMatchObject({ question: QUESTION });
    await decide(runId, "ok", { decision: "approve" });
    expect(await read()).toMatchObject({ question: null });
  });

  test("an unknown run, an unknown node and a node that is not an approval are 404", async () => {
    const runId = await start(await gated(), await insertCompany(db));
    expect((await decide(crypto.randomUUID(), "ok", { decision: "approve" })).status).toBe(404);
    expect((await decide(runId, "nope", { decision: "approve" })).status).toBe(404);
    const waiting = await start(
      await insertPipeline(db, { nodes: [waitNode("w")], edges: [] }),
      null,
    );
    const res = await decide(waiting, "w", { decision: "approve" });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
    expect(await nodesOf(waiting)).toMatchObject([{ nodeId: "w", state: "held" }]);
  });

  test("a second decision and a decision after a stop are 409 not_waiting", async () => {
    const pipelineId = await gated();
    const decided = await start(pipelineId, await insertCompany(db, "a.example"));
    expect((await decide(decided, "ok", { decision: "approve" })).status).toBe(200);
    const again = await decide(decided, "ok", { decision: "reject" });
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: "not_waiting" });
    const stopped = await start(pipelineId, await insertCompany(db, "b.example"));
    expect((await app.request(`/runs/${stopped}/stop`, { method: "POST" })).status).toBe(204);
    expect((await decide(stopped, "ok", { decision: "approve" })).status).toBe(409);
  });

  test("an unknown decision and a note over 1000 characters are refused", async () => {
    const runId = await start(await gated(), await insertCompany(db));
    const unknown = await decide(runId, "ok", { decision: "maybe" });
    expect(unknown.status).toBe(400);
    expect(await unknown.json()).toMatchObject({
      error: "invalid_request",
      issues: [expect.objectContaining({ path: ["decision"] })],
    });
    const long = await decide(runId, "ok", { decision: "reject", note: "x".repeat(1001) });
    expect(long.status).toBe(400);
    expect(await nodesOf(runId)).toMatchObject([
      { nodeId: "drop", state: "pending" },
      { nodeId: "go", state: "pending" },
      { nodeId: "ok", state: "held" },
    ]);
  });
});

describe("an approval node in a pipeline save", () => {
  test("needs a question of 1 to 500 characters", async () => {
    const save = (question: string) =>
      app.request("/pipelines", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "Gate",
          doc: { nodes: [approvalNode("ok", question)], edges: [] },
        }),
      });
    expect((await save("")).status).toBe(400);
    expect((await save("x".repeat(501))).status).toBe(400);
    expect((await save(QUESTION)).status).toBe(201);
  });
});
