import { beforeEach, describe, expect, test } from "bun:test";
import type { EntityRef } from "@willy/shared/engine";
import type { Db } from "../src/db/client";
import { evidence } from "../src/db/schema";
import { createWorkerToken } from "../src/workers/tokens";
import { insertCompany, insertPipeline, stepNode } from "./engine-fixtures";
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

const add = (body: unknown) => send("POST", `/entities/company/${company.id}/evidence`, body);

describe("a person's finding", () => {
  test("with a null value is refused under value and nothing is stored", async () => {
    const res = await add({
      kind: "fact.team_size",
      value: null,
      source: { url: "https://a.example/" },
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { issues: { path: string[] }[] };
    expect(body.issues.map((i) => i.path.join("."))).toEqual(["value"]);
    expect(await db.select().from(evidence)).toHaveLength(0);
  });

  test("may carry no source, or a quote alone, and reads back without a URL", async () => {
    expect((await add({ kind: "fact.team_size", value: { count: 40 } })).status).toBe(201);
    const quoted = await add({
      kind: "fact.founded",
      value: { year: 1999 },
      source: { quote: "said on a call" },
    });
    expect(quoted.status).toBe(201);
    const res = await send("GET", `/entities/company/${company.id}/view`);
    const { findings } = (await res.json()) as {
      findings: Record<string, { source: unknown; sourceKind: string }>;
    };
    expect(findings["fact.team_size"]).toMatchObject({ source: {}, sourceKind: "user" });
    expect(findings["fact.founded"]?.source).toEqual({ quote: "said on a call" });
  });

  test("with a URL that is not http(s) is still refused under source.url", async () => {
    const res = await add({ kind: "a.b", value: 1, source: { url: "ftp://a.example/" } });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { issues: { path: string[] }[] };
    expect(body.issues.map((i) => i.path.join("."))).toEqual(["source.url"]);
  });

  test("of a leaders kind without a URL adds no url to its leaders", async () => {
    expect(
      (await add({ kind: "wikidata.leaders", value: { items: [{ name: "Willy Loman" }] } })).status,
    ).toBe(201);
    const res = await send("GET", `/entities/company/${company.id}/view`);
    const { findings } = (await res.json()) as { findings: Record<string, { value: unknown }> };
    expect(findings["fact.leaders"]?.value).toEqual({ items: [{ name: "Willy Loman" }] });
  });

  test("keeps a zero, an empty string and false", async () => {
    for (const value of [0, "", false]) {
      expect(
        (await add({ kind: "a.b", value, source: { url: "https://a.example/" } })).status,
      ).toBe(201);
    }
  });
});

describe("a step's finding", () => {
  test("without a URL is refused and nothing is stored", async () => {
    const pipelineId = await insertPipeline(db, { nodes: [stepNode("a", "alpha")], edges: [] });
    expect((await send("POST", `/pipelines/${pipelineId}/runs`, { entity: company })).status).toBe(
      201,
    );
    const token = (await createWorkerToken(db, "w")).token;
    const api = workerApi(app, token, { capabilities: ["tool:alpha"] });
    const [job] = (await (await api.claim(1)).json()) as { id: string; leaseToken: string }[];
    if (!job) throw new Error("no job");
    const res = await api.complete(job.id, job.leaseToken, {
      findings: [{ kind: "a.k", value: 1, source: {}, seenAt: "2026-12-01T00:00:00Z" }],
    });
    expect(res.status).toBe(422);
    expect(await db.select().from(evidence)).toHaveLength(0);
  });
});
