import { beforeEach, describe, expect, test } from "bun:test";
import type { EntityRef } from "@willy/shared/engine";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { pipelineVersions, runs } from "../src/db/schema";
import { createWorkerToken } from "../src/workers/tokens";
import { edge, findingResult, insertCompany, stepNode } from "./engine-fixtures";
import { testApp, workerApi } from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];

let app: App;
let db: Db;
let company: EntityRef;

beforeEach(async () => {
  ({ app, db } = await testApp());
  company = await insertCompany(db);
});

const send = (method: string, path: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const oneStep = { nodes: [stepNode("a", "alpha")], edges: [] };
const missing = "00000000-0000-4000-8000-000000000000";

async function create(name = "Enrich", doc: unknown = oneStep) {
  const res = await send("POST", "/pipelines", { name, doc });
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; version: number };
}

const issuePaths = async (res: Response) => {
  const body = (await res.json()) as { error: string; issues: { path: (string | number)[] }[] };
  expect(body.error).toBe("invalid_request");
  return body.issues.map((i) => i.path.join("."));
};

describe("pipelines", () => {
  test("a pipeline is created at version 1, listed, read and saved as a new version", async () => {
    const { id, version } = await create();
    expect(version).toBe(1);

    const twoSteps = {
      nodes: [stepNode("a", "alpha"), stepNode("b", "beta")],
      edges: [edge("a", "b")],
    };
    const saved = await send("PUT", `/pipelines/${id}`, { name: "Enrich 2", doc: twoSteps });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ id, name: "Enrich 2", version: 2, doc: twoSteps });

    const read = await (await send("GET", `/pipelines/${id}`)).json();
    expect(read).toMatchObject({ id, name: "Enrich 2", version: 2, doc: twoSteps });
    expect((read as { versions: { version: number }[] }).versions.map((v) => v.version)).toEqual([
      2, 1,
    ]);

    const list = await (await send("GET", "/pipelines")).json();
    expect(list).toMatchObject([{ id, name: "Enrich 2", version: 2 }]);
  });

  test("the list is ordered by name, whatever was saved last", async () => {
    const b = await create("beta");
    await create("Alpha");
    await create("charlie");
    await send("PUT", `/pipelines/${b.id}`, { name: "beta", doc: oneStep });

    const list = (await (await send("GET", "/pipelines")).json()) as { name: string }[];
    expect(list.map((p) => p.name)).toEqual(["Alpha", "beta", "charlie"]);
  });

  test("any version's graph is read by its number; an unknown version or pipeline is 404", async () => {
    const { id } = await create();
    const twoSteps = {
      nodes: [stepNode("a", "alpha"), stepNode("b", "beta")],
      edges: [edge("a", "b")],
    };
    expect((await send("PUT", `/pipelines/${id}`, { name: "Enrich", doc: twoSteps })).status).toBe(
      200,
    );

    const first = await send("GET", `/pipelines/${id}/versions/1`);
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ version: 1, doc: oneStep });
    expect(await (await send("GET", `/pipelines/${id}/versions/2`)).json()).toMatchObject({
      version: 2,
      doc: twoSteps,
    });
    expect((await send("GET", `/pipelines/${id}/versions/9`)).status).toBe(404);
    expect((await send("GET", `/pipelines/${id}/versions/2147483648`)).status).toBe(400);
    expect((await send("GET", `/pipelines/${missing}/versions/1`)).status).toBe(404);
  });

  test("a save based on an older version is 409 changed_since and saves nothing", async () => {
    const { id } = await create();
    const twoSteps = {
      nodes: [stepNode("a", "alpha"), stepNode("b", "beta")],
      edges: [edge("a", "b")],
    };
    const second = await send("PUT", `/pipelines/${id}`, {
      name: "Enrich",
      doc: twoSteps,
      basedOn: 1,
    });
    expect(second.status).toBe(200);
    const { versions } = (await second.json()) as {
      versions: { version: number; createdAt: string }[];
    };

    const stale = await send("PUT", `/pipelines/${id}`, {
      name: "Stale",
      doc: oneStep,
      basedOn: 1,
    });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({
      error: "changed_since",
      at: versions[0]?.createdAt,
      by: null,
      via: null,
      version: 2,
    });
    expect(await (await send("GET", `/pipelines/${id}`)).json()).toMatchObject({
      name: "Enrich",
      version: 2,
    });

    const current = await send("PUT", `/pipelines/${id}`, {
      name: "Enrich",
      doc: oneStep,
      basedOn: 2,
    });
    expect(current.status).toBe(200);
    expect(await current.json()).toMatchObject({ version: 3 });
  });

  test("an unknown pipeline is 404 on read, save and run", async () => {
    expect((await send("GET", `/pipelines/${missing}`)).status).toBe(404);
    const body = { name: "x", doc: oneStep };
    expect((await send("PUT", `/pipelines/${missing}`, body)).status).toBe(404);
    expect((await send("POST", `/pipelines/${missing}/runs`, { entity: company })).status).toBe(
      404,
    );
  });

  test("a save is refused with issues under doc for a cycle, an unknown type, a missing port and a non-bool condition", async () => {
    const cycle = {
      nodes: [stepNode("a", "alpha"), stepNode("b", "beta")],
      edges: [edge("a", "b"), edge("b", "a")],
    };
    const res = await send("POST", "/pipelines", { name: "x", doc: cycle });
    expect(res.status).toBe(400);
    expect(await issuePaths(res)).toEqual(["doc.edges.1"]);

    const unknown = { nodes: [{ id: "a", type: "nope", config: {} }], edges: [] };
    const res2 = await send("POST", "/pipelines", { name: "x", doc: unknown });
    expect(await issuePaths(res2)).toEqual(["doc.nodes.0.type"]);

    const badPort = {
      nodes: [stepNode("a", "alpha"), stepNode("b", "beta")],
      edges: [{ from: { node: "a", port: "nope" }, to: { node: "b", port: "in" } }],
    };
    const res3 = await send("POST", "/pipelines", { name: "x", doc: badPort });
    expect(await issuePaths(res3)).toEqual(["doc.edges.0.from.port"]);

    const nonBool = {
      nodes: [{ id: "br", type: "branch", config: { condition: "1 + 1" } }],
      edges: [],
    };
    const res4 = await send("POST", "/pipelines", { name: "x", doc: nonBool });
    expect(await issuePaths(res4)).toEqual(["doc.nodes.0.config.condition"]);

    const guarded = {
      nodes: [{ id: "br", type: "branch", config: { condition: "has(view.x) && view.x == 1" } }],
      edges: [],
    };
    expect((await send("POST", "/pipelines", { name: "x", doc: guarded })).status).toBe(201);

    const { id } = await create();
    const res5 = await send("PUT", `/pipelines/${id}`, { name: "x", doc: cycle });
    expect(await issuePaths(res5)).toEqual(["doc.edges.1"]);
  });

  test("a save stores the doc as the shared schema parses it, unknown keys stripped", async () => {
    const dirty = { ...oneStep, extra: 1, nodes: [{ ...stepNode("a", "alpha"), junk: true }] };
    const { id } = await create("Dirty", dirty);
    const read = (await (await send("GET", `/pipelines/${id}`)).json()) as { doc: unknown };
    expect(read.doc).toEqual(oneStep);
  });

  test("a condition with matches() is refused, a comprehension saves, one inside another is refused", async () => {
    const withCondition = (condition: string) => ({
      name: "x",
      doc: { nodes: [{ id: "br", type: "branch", config: { condition } }], edges: [] },
    });
    const regex = await send("POST", "/pipelines", withCondition('view["x"].matches("^a+$")'));
    expect(regex.status).toBe(400);
    expect(await issuePaths(regex)).toEqual(["doc.nodes.0.config.condition"]);
    const globalForm = await send("POST", "/pipelines", withCondition('matches("a", "^a+$")'));
    expect(await issuePaths(globalForm)).toEqual(["doc.nodes.0.config.condition"]);

    const single = await send(
      "POST",
      "/pipelines",
      withCondition(
        'view.contacts.exists(c, c.role == "cto") && view.tags.filter(t, t != "").size() > 0',
      ),
    );
    expect(single.status).toBe(201);

    const nested = await send(
      "POST",
      "/pipelines",
      withCondition('view.contacts.exists(c, c.roles.exists(r, r == "cto"))'),
    );
    expect(nested.status).toBe(400);
    expect(await issuePaths(nested)).toEqual(["doc.nodes.0.config.condition"]);
  });

  test("a run finishes on the version it started on and the next run takes the new one", async () => {
    const { id } = await create();
    const started = await send("POST", `/pipelines/${id}/runs`, { entity: company });
    expect(started.status).toBe(201);
    const { runId } = (await started.json()) as { runId: string };
    expect((await send("POST", `/pipelines/${id}/runs`, { entity: company })).status).toBe(409);

    const twoSteps = {
      nodes: [stepNode("a", "alpha"), stepNode("b", "beta")],
      edges: [edge("a", "b")],
    };
    expect((await send("PUT", `/pipelines/${id}`, { name: "Enrich", doc: twoSteps })).status).toBe(
      200,
    );

    const token = (await createWorkerToken(db, "w")).token;
    const api = workerApi(app, token, { capabilities: ["tool:alpha", "tool:beta"] });
    const [job] = (await (await api.claim(5)).json()) as { id: string; leaseToken: string }[];
    if (!job) throw new Error("no job");
    expect((await api.complete(job.id, job.leaseToken, findingResult("a.b", 1))).status).toBe(204);

    const [run] = await db.select().from(runs).where(eq(runs.id, runId));
    expect(run?.state).toBe("done");
    const [v1] = await db
      .select()
      .from(pipelineVersions)
      .where(eq(pipelineVersions.id, run?.versionId ?? ""));
    expect(v1?.version).toBe(1);

    const next = await send("POST", `/pipelines/${id}/runs`, { entity: company });
    const { runId: nextId } = (await next.json()) as { runId: string };
    const [nextRun] = await db.select().from(runs).where(eq(runs.id, nextId));
    const [v2] = await db
      .select()
      .from(pipelineVersions)
      .where(eq(pipelineVersions.id, nextRun?.versionId ?? ""));
    expect(v2?.version).toBe(2);
  });

  test("a run needs a known company; other entity types are refused", async () => {
    const { id } = await create();
    const ghost = { type: "company", id: missing };
    expect((await send("POST", `/pipelines/${id}/runs`, { entity: ghost })).status).toBe(404);
    const res = await send("POST", `/pipelines/${id}/runs`, {
      entity: { type: "contact", id: company.id },
    });
    expect(res.status).toBe(400);
    expect(await issuePaths(res)).toEqual(["entity.type"]);
  });
});
