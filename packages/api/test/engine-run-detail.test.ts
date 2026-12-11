import { beforeEach, describe, expect, test } from "bun:test";
import type { EntityRef } from "@willy/shared/engine";
import type { Db } from "../src/db/client";
import { evidence, jobs } from "../src/db/schema";
import { startRun } from "../src/engine";
import { createWorkerToken } from "../src/workers/tokens";
import { edge, findingResult, insertCompany, insertPipeline, stepNode } from "./engine-fixtures";
import { testApp, workerApi } from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];

let app: App;
let db: Db;
let company: EntityRef;
let pipelineId: string;
let token: string;
let userId: string;

beforeEach(async () => {
  let user: { id: string };
  ({ app, db, user } = await testApp());
  userId = user.id;
  company = await insertCompany(db, "acme.example");
  pipelineId = await insertPipeline(db, { nodes: [stepNode("a", "alpha")], edges: [] });
  token = (await createWorkerToken(db, "w")).token;
});

interface Detail {
  id: string;
  nodes: {
    nodeId: string;
    state: string;
    attempts: number | null;
    connector: string | null;
    usage: { inputTokens?: number; seconds?: number } | null;
    admitted: { created: number; blocklisted: number; known: number } | null;
    evidenceCount: number;
    evidence: {
      kind: string;
      value: unknown;
      entity: { id: string; name: string };
      source: { url: string };
    }[];
  }[];
}

const startOn = async (entity: EntityRef) => {
  const res = await app.request(`/pipelines/${pipelineId}/runs`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ entity }),
  });
  return ((await res.json()) as { runId: string }).runId;
};

const detail = async (runId: string): Promise<Detail> => {
  const res = await app.request(`/runs/${runId}`);
  expect(res.status).toBe(200);
  return (await res.json()) as Detail;
};

const node = (d: Detail, id: string) => {
  const found = d.nodes.find((n) => n.nodeId === id);
  if (!found) throw new Error(`no node ${id}`);
  return found;
};

describe("one run", () => {
  test("a node whose job a worker holds reads running", async () => {
    const runId = await startOn(company);
    expect(node(await detail(runId), "a").state).toBe("queued");
    const api = workerApi(app, token, { capabilities: ["tool:alpha"] });
    expect((await (await api.claim(1)).json()) as unknown[]).toHaveLength(1);
    expect(node(await detail(runId), "a").state).toBe("running");
  });

  test("reads a completed step's evidence, attempts and usage", async () => {
    const runId = await startOn(company);
    const api = workerApi(app, token, { capabilities: ["tool:alpha"] });
    const [job] = (await (await api.claim(1)).json()) as { id: string; leaseToken: string }[];
    if (!job) throw new Error("no job");
    const seenAt = "2026-12-01T00:00:00Z";
    await api.complete(job.id, job.leaseToken, {
      findings: [
        { kind: "a.two", value: 2, source: { url: "https://acme.example/2" }, seenAt },
        { kind: "a.one", value: { x: 1 }, source: { url: "https://acme.example/1" }, seenAt },
      ],
      usage: { inputTokens: 10, seconds: 1.5 },
    });
    const a = node(await detail(runId), "a");
    expect(a).toMatchObject({
      attempts: 1,
      usage: { inputTokens: 10, seconds: 1.5 },
      admitted: null,
      evidenceCount: 2,
    });
    expect(a.evidence.map((e) => e.kind)).toEqual(["a.one", "a.two"]);
    expect(a.evidence[0]).toMatchObject({
      entity: { type: "company", id: company.id, name: "acme.example" },
      source: { url: "https://acme.example/1" },
      value: { x: 1 },
    });
  });

  test("a step finding with a null value is stored and the node is done", async () => {
    const runId = await startOn(company);
    const api = workerApi(app, token, { capabilities: ["tool:alpha"] });
    const [job] = (await (await api.claim(1)).json()) as { id: string; leaseToken: string }[];
    if (!job) throw new Error("no job");
    const res = await api.complete(job.id, job.leaseToken, findingResult("a.none", null));
    expect(res.status).toBe(204);
    const a = node(await detail(runId), "a");
    expect(a.state).toBe("done");
    expect(a.evidence.map((e) => [e.kind, e.value])).toEqual([["a.none", null]]);
  });

  test("reads the connector an any-of job's lease chose", async () => {
    const runId = await startOn(company);
    expect(node(await detail(runId), "a")).toMatchObject({ attempts: 0, connector: null });
    await db.update(jobs).set({ requires: [], requiresAny: ["llm:x:m", "llm:y:m"] });
    const api = workerApi(app, token, { capabilities: ["llm:y:m"] });
    expect((await (await api.claim(1)).json()) as unknown[]).toHaveLength(1);
    expect(node(await detail(runId), "a").connector).toBe("llm:y:m");
  });

  test("reads a source node's admitted counts and the companies it created", async () => {
    const manual = await insertPipeline(db, {
      nodes: [
        { id: "click", type: "click", config: {} },
        { id: "m", type: "manual", config: {} },
      ],
      edges: [edge("click", "m")],
    });
    const started = await db.transaction((tx) =>
      startRun(tx, {
        pipelineId: manual,
        entity: null,
        trigger: {
          kind: "click",
          userId,
          input: { rows: [{ domain: "new-one.example" }, { domain: "new-two.example" }] },
        },
      }),
    );
    if (!("runId" in started)) throw new Error("not started");
    const m = node(await detail(started.runId), "m");
    expect(m.admitted).toEqual({ created: 2, blocklisted: 0, known: 0 });
    expect(m.evidence.map((e) => e.entity.name).sort()).toEqual([
      "new-one.example",
      "new-two.example",
    ]);
  });

  test("counts the findings it shows: a finding about another entity type is in neither", async () => {
    const runId = await startOn(company);
    const finding = (entityType: "company" | "contact", kind: string) => ({
      entityType,
      entityId: company.id,
      kind,
      value: 1,
      sourceUrl: "https://acme.example/",
      seenAt: new Date("2026-12-01T00:00:00Z"),
      sourceKind: "step" as const,
      runId,
      nodeId: "a",
    });
    await db.insert(evidence).values([finding("company", "a.fact"), finding("contact", "a.role")]);
    const a = node(await detail(runId), "a");
    expect(a.evidence.map((e) => e.kind)).toEqual(["a.fact"]);
    expect(a.evidenceCount).toBe(1);
  });

  test("cuts a node's evidence at 50 and counts all of it", async () => {
    const runId = await startOn(company);
    await db.insert(evidence).values(
      Array.from({ length: 55 }, (_, i) => ({
        entityType: "company" as const,
        entityId: company.id,
        kind: `k.${String(i).padStart(2, "0")}`,
        value: i,
        sourceUrl: "https://acme.example/",
        seenAt: new Date("2026-12-01T00:00:00Z"),
        sourceKind: "step" as const,
        runId,
        nodeId: "a",
      })),
    );
    const a = node(await detail(runId), "a");
    expect(a.evidenceCount).toBe(55);
    expect(a.evidence).toHaveLength(50);
    expect(a.evidence[0]?.kind).toBe("k.00");
    expect(a.evidence[49]?.kind).toBe("k.49");
  });

  test("is 404 for an unknown run", async () => {
    const res = await app.request("/runs/00000000-0000-4000-8000-000000000000");
    expect(res.status).toBe(404);
  });
});
