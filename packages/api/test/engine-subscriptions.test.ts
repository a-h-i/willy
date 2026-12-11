import { beforeEach, describe, expect, test } from "bun:test";
import type { EntityRef } from "@willy/shared/engine";
import type { Db } from "../src/db/client";
import { createWorkerToken } from "../src/workers/tokens";
import { edge, findingResult, insertCompany, stepNode } from "./engine-fixtures";
import { testApp, workerApi } from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];

let app: App;
let db: Db;
let company: EntityRef;
let api: ReturnType<typeof workerApi>;

beforeEach(async () => {
  ({ app, db } = await testApp());
  company = await insertCompany(db);
  const { token } = await createWorkerToken(db, "w");
  api = workerApi(app, token, { capabilities: ["tool:alpha", "tool:beta"] });
});

const send = (method: string, path: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const missing = "00000000-0000-4000-8000-000000000000";
const click = { id: "click", type: "click", config: {} };
const output = (id = "out") => ({ id, type: "output", config: {} });
const subscribe = (outputs: { pipelineId: string; nodeId: string }[], id = "sub") => ({
  id,
  type: "subscribe",
  config: { outputs },
});

/** `click → a (alpha) → out`, emitting each entity its step finishes. */
const emitter = {
  nodes: [click, stepNode("a", "alpha"), output()],
  edges: [edge("click", "a"), edge("a", "out")],
};

/** `sub → b (beta)`, subscribed to these outputs. */
const subscriber = (outputs: { pipelineId: string; nodeId: string }[]) => ({
  nodes: [subscribe(outputs), stepNode("b", "beta")],
  edges: [edge("sub", "b")],
});

async function create(doc: unknown, name = "P"): Promise<string> {
  const res = await send("POST", "/pipelines", { name, doc });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

const issues = async (res: Response) => {
  expect(res.status).toBe(400);
  const body = (await res.json()) as {
    error: string;
    issues: { path: (string | number)[]; message: string }[];
  };
  expect(body.error).toBe("invalid_request");
  return body.issues.map((i) => i.path.join("."));
};

interface Claimed {
  id: string;
  leaseToken: string;
  payload: { runId: string; nodeId: string };
}

async function claim(): Promise<Claimed[]> {
  const res = await api.claim(5);
  expect(res.status).toBe(200);
  return (await res.json()) as Claimed[];
}

/** Clicks the pipeline (on the company unless told otherwise) and completes its first step with no findings. */
async function runThrough(pipelineId: string, body: { entity?: EntityRef } = { entity: company }) {
  expect((await send("POST", `/pipelines/${pipelineId}/runs`, body)).status).toBe(201);
  const [job] = await claim();
  if (!job) throw new Error("no job");
  const done = await api.complete(job.id, job.leaseToken, { findings: [] });
  expect(done.status).toBe(204);
}

const runsOf = async (pipelineId: string) => {
  const res = await send("GET", `/entities/company/${company.id}/runs`);
  const runs = (await res.json()) as { pipelineId: string; state: string; reason: string | null }[];
  return runs.filter((r) => r.pipelineId === pipelineId).map((r) => r.state);
};

describe("output and subscriptions", () => {
  test("an output starts each subscriber's run on its entity, skipping one already running", async () => {
    const a = await create(emitter, "A");
    const b = await create(subscriber([{ pipelineId: a, nodeId: "out" }]), "B");

    await runThrough(a);
    expect(await runsOf(b)).toEqual(["queued"]);
    const queued = await claim();
    expect(queued.map((j) => j.payload.nodeId)).toEqual(["b"]);

    await runThrough(a);
    expect(await runsOf(a)).toEqual(["done", "done"]);
    expect(await runsOf(b)).toEqual(["running"]);
  });

  test("a subscribed run names the pipeline that started it", async () => {
    const a = await create(emitter, "Enrich and facts");
    const b = await create(subscriber([{ pipelineId: a, nodeId: "out" }]), "B");
    await runThrough(a);
    const res = await send("GET", `/entities/company/${company.id}/runs`);
    const runs = (await res.json()) as {
      pipelineId: string;
      startedBy: { pipelineId: string; name: string } | null;
    }[];
    expect(runs.find((r) => r.pipelineId === b)?.startedBy).toEqual({
      pipelineId: a,
      name: "Enrich and facts",
    });
    expect(runs.find((r) => r.pipelineId === a)?.startedBy).toBeNull();
  });

  test("after a save drops the subscription, the output starts nothing", async () => {
    const a = await create(emitter, "A");
    const b = await create(subscriber([{ pipelineId: a, nodeId: "out" }]), "B");
    const unsubscribed = { nodes: [click, stepNode("b", "beta")], edges: [edge("click", "b")] };
    expect((await send("PUT", `/pipelines/${b}`, { name: "B", doc: unsubscribed })).status).toBe(
      200,
    );

    await runThrough(a);
    expect(await runsOf(b)).toEqual([]);
  });

  test("a run on an older version delivers to the subscriptions saved now", async () => {
    const a = await create(emitter, "A");
    expect((await send("POST", `/pipelines/${a}/runs`, { entity: company })).status).toBe(201);
    expect((await send("PUT", `/pipelines/${a}`, { name: "A 2", doc: emitter })).status).toBe(200);
    const b = await create(subscriber([{ pipelineId: a, nodeId: "out" }]), "B");

    const [job] = await claim();
    if (!job) throw new Error("no job");
    expect((await api.complete(job.id, job.leaseToken, { findings: [] })).status).toBe(204);
    expect(await runsOf(b)).toEqual(["queued"]);
  });

  test("an output in a run without an entity stops the run", async () => {
    const a = await create(emitter, "A");
    await runThrough(a, {});
    const res = await send("GET", `/pipelines/${a}/counts`);
    const { nodes } = (await res.json()) as {
      nodes: { nodeId: string; counts: { failed: number } }[];
    };
    expect(nodes.find((n) => n.nodeId === "out")?.counts.failed).toBe(1);
  });
});

describe("results in a run without an entity", () => {
  test("a finding with no entity to land on is an invalid result and the run keeps waiting on its step", async () => {
    const a = await create(emitter, "A");
    expect((await send("POST", `/pipelines/${a}/runs`, {})).status).toBe(201);
    const [job] = await claim();
    if (!job) throw new Error("no job");

    const res = await api.complete(job.id, job.leaseToken, findingResult("company.name", "Acme"));
    expect(res.status).toBe(422);
    const { nodes } = (await (await send("GET", `/pipelines/${a}/counts`)).json()) as {
      nodes: { nodeId: string; counts: { queued: number } }[];
    };
    expect(nodes.find((n) => n.nodeId === "a")?.counts.queued).toBe(1);
  });
});

describe("subscription rules", () => {
  test("a subscription to an unknown pipeline, an unknown node or a node that does not emit is refused", async () => {
    const a = await create(emitter, "A");
    const doc = subscriber([
      { pipelineId: missing, nodeId: "out" },
      { pipelineId: a, nodeId: "nope" },
      { pipelineId: a, nodeId: "a" },
      { pipelineId: a, nodeId: "out" },
    ]);
    expect(await issues(await send("POST", "/pipelines", { name: "B", doc }))).toEqual([
      "doc.nodes.0.config.outputs.0",
      "doc.nodes.0.config.outputs.1",
      "doc.nodes.0.config.outputs.2",
    ]);
  });

  test("a pipeline subscribing to its own output is refused", async () => {
    const a = await create(emitter, "A");
    const doc = {
      nodes: [...emitter.nodes, subscribe([{ pipelineId: a, nodeId: "out" }])],
      edges: [...emitter.edges, edge("sub", "a")],
    };
    expect(await issues(await send("PUT", `/pipelines/${a}`, { name: "A", doc }))).toEqual([
      "doc.nodes.3.config.outputs.0",
    ]);
  });

  test("a save that keeps a subscribed node's id on a type that does not emit is refused", async () => {
    const a = await create(emitter, "A");
    await create(subscriber([{ pipelineId: a, nodeId: "out" }]), "Bookings");
    const res = await send("PUT", `/pipelines/${a}`, {
      name: "A",
      doc: {
        nodes: [
          click,
          stepNode("a", "alpha"),
          { id: "out", type: "broadcast", config: { subject: "done" } },
        ],
        edges: emitter.edges,
      },
    });
    expect(await issues(res)).toEqual(["doc"]);
  });

  test("a save that removes a node another pipeline subscribes to is refused, naming that pipeline", async () => {
    const a = await create(
      {
        nodes: [...emitter.nodes, output("spare")],
        edges: [...emitter.edges, edge("a", "spare")],
      },
      "A",
    );
    await create(subscriber([{ pipelineId: a, nodeId: "out" }]), "Bookings");
    const res = await send("PUT", `/pipelines/${a}`, {
      name: "A",
      doc: { nodes: [click, stepNode("a", "alpha")], edges: [edge("click", "a")] },
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "invalid_request",
      issues: [
        {
          code: "custom",
          path: ["doc"],
          message: "Bookings subscribes to node out; remove that subscription first",
        },
      ],
    });
    const read = (await (await send("GET", `/pipelines/${a}`)).json()) as { version: number };
    expect(read.version).toBe(1);

    expect((await send("PUT", `/pipelines/${a}`, { name: "A", doc: emitter })).status).toBe(200);
  });

  test("two saves at once, each subscribing to the other, answer without error and store no cycle", async () => {
    for (let round = 0; round < 5; round++) {
      const a = await create(emitter, "A");
      const b = await create(emitter, "B");
      const subscribing = (to: string) => ({
        nodes: [...emitter.nodes, subscribe([{ pipelineId: to, nodeId: "out" }])],
        edges: [...emitter.edges, edge("sub", "a")],
      });
      const statuses = await Promise.all([
        send("PUT", `/pipelines/${a}`, { name: "A", doc: subscribing(b) }),
        send("PUT", `/pipelines/${b}`, { name: "B", doc: subscribing(a) }),
      ]).then((all) => all.map((r) => r.status).sort());
      expect(statuses).toEqual([200, 400]);
    }
  });

  test("creating a subscriber to a node while a save drops that node never lets both pass", async () => {
    const moved = {
      nodes: [click, stepNode("a", "alpha"), output("moved")],
      edges: [edge("click", "a"), edge("a", "moved")],
    };
    for (let round = 0; round < 10; round++) {
      const a = await create(emitter, "A");
      const statuses = await Promise.all([
        send("POST", "/pipelines", {
          name: "B",
          doc: subscriber([{ pipelineId: a, nodeId: "out" }]),
        }),
        send("PUT", `/pipelines/${a}`, { name: "A", doc: moved }),
      ]).then((all) => all.map((r) => r.status));
      expect(statuses).not.toEqual([201, 200]);
    }
  });

  test("a save that closes a cycle through another pipeline is refused", async () => {
    const a = await create(emitter, "A");
    const b = await create(
      {
        nodes: [
          subscribe([{ pipelineId: a, nodeId: "out" }]),
          stepNode("b", "beta"),
          output("done"),
        ],
        edges: [edge("sub", "b"), edge("b", "done")],
      },
      "B",
    );
    const doc = {
      nodes: [...emitter.nodes, subscribe([{ pipelineId: b, nodeId: "done" }], "from_b")],
      edges: [...emitter.edges, edge("from_b", "a")],
    };
    expect(await issues(await send("PUT", `/pipelines/${a}`, { name: "A", doc }))).toEqual([
      "doc.nodes.3.config.outputs.0",
    ]);
    expect(await runsOf(b)).toEqual([]);
  });

  test("a save that closes a cycle through two other pipelines is refused", async () => {
    const relay = (from: string, name: string) =>
      create(
        {
          nodes: [
            subscribe([{ pipelineId: from, nodeId: "done" }]),
            stepNode("b", "beta"),
            output("done"),
          ],
          edges: [edge("sub", "b"), edge("b", "done")],
        },
        name,
      );
    const a = await create(
      {
        nodes: [click, stepNode("a", "alpha"), output("done")],
        edges: [edge("click", "a"), edge("a", "done")],
      },
      "A",
    );
    const b = await relay(a, "B");
    const c = await relay(b, "C");
    const doc = {
      nodes: [
        click,
        stepNode("a", "alpha"),
        output("done"),
        subscribe([{ pipelineId: c, nodeId: "done" }], "from_c"),
      ],
      edges: [edge("click", "a"), edge("a", "done"), edge("from_c", "a")],
    };
    expect(await issues(await send("PUT", `/pipelines/${a}`, { name: "A", doc }))).toEqual([
      "doc.nodes.3.config.outputs.0",
    ]);
  });
});
