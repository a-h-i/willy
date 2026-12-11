import { beforeEach, describe, expect, test } from "bun:test";
import type { EntityRef } from "@willy/shared/engine";
import type { Db } from "../src/db/client";
import { startRun } from "../src/engine";
import { createWorkerToken } from "../src/workers/tokens";
import { insertCompany, stepNode } from "./engine-fixtures";
import { testApp, workerApi } from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];

let app: App;
let db: Db;
let company: EntityRef;
let token: string;

beforeEach(async () => {
  ({ app, db } = await testApp());
  company = await insertCompany(db);
  token = (await createWorkerToken(db, "w")).token;
});

const post = (path: string, body: unknown) =>
  app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const out = (from: string, to: string) => ({
  from: { node: from, port: "out" },
  to: { node: to, port: "in" },
});
const click = { id: "click", type: "click", config: {} };
const cron = { id: "daily", type: "cron", config: { everyMinutes: 1440, enabled: true } };

async function create(doc: unknown): Promise<string> {
  const res = await post("/pipelines", { name: "Triggered", doc });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

interface Claimed {
  id: string;
  payload: { runId: string; nodeId: string };
}

const claimAll = async (capabilities: `tool:${string}`[]) => {
  const res = await workerApi(app, token, { capabilities }).claim(5);
  expect(res.status).toBe(200);
  return (await res.json()) as Claimed[];
};

describe("trigger nodes", () => {
  test("a click runs only the click path, skipping the cron path", async () => {
    const id = await create({
      nodes: [click, cron, stepNode("a", "alpha"), stepNode("b", "beta")],
      edges: [out("click", "a"), out("daily", "b")],
    });

    const started = await post(`/pipelines/${id}/runs`, { entity: company });
    expect(started.status).toBe(201);

    const claimed = await claimAll(["tool:alpha", "tool:beta"]);
    expect(claimed.map((j) => j.payload.nodeId)).toEqual(["a"]);
    const res = await app.request(`/entities/company/${company.id}/runs`);
    const [run] = (await res.json()) as { nodes: { nodeId: string; state: string }[] }[];
    const states = Object.fromEntries((run?.nodes ?? []).map((n) => [n.nodeId, n.state]));
    expect(states).toEqual({ click: "done", daily: "skipped", a: "running", b: "skipped" });
  });

  test("a click on a pipeline with triggers but no click trigger is 409 no_click_trigger", async () => {
    const id = await create({ nodes: [cron, stepNode("b", "beta")], edges: [out("daily", "b")] });

    const res = await post(`/pipelines/${id}/runs`, { entity: company });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "no_click_trigger" });
    expect(await claimAll(["tool:beta"])).toEqual([]);
  });

  test("a click with no entity starts a run without one, and a second click is 409 active_run", async () => {
    const id = await create({ nodes: [click, stepNode("a", "alpha")], edges: [out("click", "a")] });

    const first = await post(`/pipelines/${id}/runs`, {});
    expect(first.status).toBe(201);
    const { runId } = (await first.json()) as { runId: string };
    const second = await post(`/pipelines/${id}/runs`, {});
    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({ error: "active_run" });

    const claimed = await claimAll(["tool:alpha"]);
    expect(claimed.map((j) => j.payload)).toMatchObject([{ runId, nodeId: "a" }]);
  });

  test("a cron or subscription start on a graph without trigger nodes is skipped as no_trigger", async () => {
    const id = await create({ nodes: [stepNode("a", "alpha")], edges: [] });
    const from = { pipelineId: id, nodeId: "out", runId: crypto.randomUUID() };
    for (const trigger of [
      { kind: "cron" as const, nodeId: "daily" },
      { kind: "subscribe" as const, nodeId: "sub", from },
    ]) {
      const started = await db.transaction((tx) =>
        startRun(tx, { pipelineId: id, entity: company, trigger }),
      );
      expect(started).toEqual({ skipped: "no_trigger" });
    }
    expect(await claimAll(["tool:alpha"])).toEqual([]);
  });

  test("with trigger nodes, a node no edge reaches is refused at create and save", async () => {
    const loose = { nodes: [click, stepNode("a", "alpha")], edges: [] };
    const created = await post("/pipelines", { name: "x", doc: loose });
    expect(created.status).toBe(400);
    const paths = async (res: Response) =>
      ((await res.json()) as { issues: { path: (string | number)[] }[] }).issues.map((i) =>
        i.path.join("."),
      );
    expect(await paths(created)).toEqual(["doc.nodes.1"]);

    const id = await create({ nodes: [click, stepNode("a", "alpha")], edges: [out("click", "a")] });
    const saved = await app.request(`/pipelines/${id}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "x", doc: loose }),
    });
    expect(saved.status).toBe(400);
    expect(await paths(saved)).toEqual(["doc.nodes.1"]);
  });

  test("a cron config outside its interval bounds is refused with issues under its node", async () => {
    const bad = { ...cron, config: { everyMinutes: 4, enabled: true } };
    const res = await post("/pipelines", { name: "x", doc: { nodes: [bad], edges: [] } });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { issues: { path: (string | number)[] }[] };
    expect(body.issues.map((i) => i.path.join("."))).toEqual(["doc.nodes.0.config.everyMinutes"]);
  });
});
