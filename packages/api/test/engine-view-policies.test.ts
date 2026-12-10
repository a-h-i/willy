import { beforeEach, describe, expect, test } from "bun:test";
import type { EntityRef } from "@willy/shared/engine";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { evidence, runNodes } from "../src/db/schema";
import { startRun } from "../src/engine";
import { insertCompany, insertPipeline, stepNode } from "./engine-fixtures";
import { testApp } from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];

let app: App;
let db: Db;
let userId: string;
let company: EntityRef;

beforeEach(async () => {
  ({
    app,
    db,
    user: { id: userId },
  } = await testApp());
  company = await insertCompany(db);
});

const send = (method: string, path: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

async function stepFinding(kind: string, value: unknown, seenAt = "2026-12-01T00:00:00Z") {
  const [row] = await db
    .insert(evidence)
    .values({
      entityType: company.type,
      entityId: company.id,
      kind,
      value: value as never,
      sourceUrl: `https://acme.example/${kind}`,
      seenAt: new Date(seenAt),
      sourceKind: "step",
    })
    .returning({ id: evidence.id });
  if (!row) throw new Error("no row");
  return row.id;
}

const userFinding = (kind: string, value: unknown) =>
  send("POST", `/entities/company/${company.id}/evidence`, {
    kind,
    value,
    source: { url: "https://acme.example/about" },
  });

interface Finding {
  evidenceId: string;
  value: unknown;
  sourceKind: string;
}
const view = async (): Promise<Record<string, Finding>> => {
  const res = await send("GET", `/entities/company/${company.id}/view`);
  expect(res.status).toBe(200);
  return ((await res.json()) as { findings: Record<string, Finding> }).findings;
};

describe("first-of view policies", () => {
  test("the first kind wins when both have findings", async () => {
    const wikidata = await stepFinding("wikidata.team_size", { count: 50 });
    await stepFinding("jsonld.team_size", { count: 40 });
    expect((await view())["fact.team_size"]).toMatchObject({
      evidenceId: wikidata,
      value: { count: 50 },
    });
  });

  test("the second kind is used when the first is absent", async () => {
    await stepFinding("jsonld.team_size", { count: 40 });
    expect((await view())["fact.team_size"]).toMatchObject({ value: { count: 40 } });
  });

  test("the second kind is used when the first is flagged", async () => {
    const wikidata = await stepFinding("wikidata.team_size", { count: 50 });
    await stepFinding("jsonld.team_size", { count: 40 });
    expect((await send("PUT", `/evidence/${wikidata}/flag`)).status).toBe(204);
    expect((await view())["fact.team_size"]?.value).toEqual({ count: 40 });
  });

  test("a person's finding of the derived kind beats every member", async () => {
    await stepFinding("jsonld.team_size", { count: 40 });
    expect((await userFinding("fact.team_size", { count: 7 })).status).toBe(201);
    expect((await view())["fact.team_size"]).toMatchObject({
      value: { count: 7 },
      sourceKind: "user",
    });
  });

  test("a person's finding of a member kind beats that member's step finding", async () => {
    await stepFinding("jsonld.team_size", { count: 40 }, "2026-12-09T00:00:00Z");
    await userFinding("jsonld.team_size", { count: 12 });
    expect((await view())["fact.team_size"]).toMatchObject({
      value: { count: 12 },
      sourceKind: "user",
    });
  });

  test("a kind with no member finding is absent", async () => {
    await stepFinding("wikidata.founded", { year: 2001 });
    const findings = await view();
    expect(findings["fact.team_size"]).toBeUndefined();
    expect(findings["fact.founded"]?.value).toEqual({ year: 2001 });
  });

  test("a newer finding of the same member kind replaces the older", async () => {
    await stepFinding("jsonld.team_size", { count: 10 }, "2026-11-01T00:00:00Z");
    await stepFinding("jsonld.team_size", { count: 20 }, "2026-12-01T00:00:00Z");
    expect((await view())["fact.team_size"]?.value).toEqual({ count: 20 });
  });

  test("an empty list does not win the precedence", async () => {
    await stepFinding("jsonld.leaders", { items: [] });
    await stepFinding("wikidata.leaders", { items: [{ name: "Willy Loman", role: "founder" }] });
    expect((await view())["fact.leaders"]?.value).toEqual({
      items: [{ name: "Willy Loman", role: "founder" }],
    });
    await stepFinding("wikidata.leaders", { items: [] }, "2026-12-05T00:00:00Z");
    await stepFinding("jsonld.leaders", { items: [{ name: "Biff Loman", role: "founder" }] });
    expect((await view())["fact.leaders"]?.value).toEqual({
      items: [{ name: "Biff Loman", role: "founder" }],
    });
  });

  test("a branch reads the derived kind", async () => {
    await stepFinding("wikidata.team_size", 50);
    const pipelineId = await insertPipeline(db, {
      nodes: [
        { id: "br", type: "branch", config: { condition: 'view["fact.team_size"] == 50' } },
        stepNode("yes", "t"),
        stepNode("no", "t"),
      ],
      edges: [
        { from: { node: "br", port: "true" }, to: { node: "yes", port: "in" } },
        { from: { node: "br", port: "false" }, to: { node: "no", port: "in" } },
      ],
    });
    const started = await db.transaction((tx) =>
      startRun(tx, { pipelineId, entity: company, trigger: { kind: "click", userId } }),
    );
    if (!("runId" in started)) throw new Error("run not started");
    const rows = await db.select().from(runNodes).where(eq(runNodes.runId, started.runId));
    expect(Object.fromEntries(rows.map((r) => [r.nodeId, r.state]))).toMatchObject({
      yes: "queued",
      no: "skipped",
    });
  });
});
