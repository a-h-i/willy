import { beforeEach, describe, expect, test } from "bun:test";
import type { EntityRef } from "@willy/shared/engine";
import { eq, sql } from "drizzle-orm";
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
      value: (value === null ? sql`'null'::jsonb` : value) as never,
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
const itemsOf = <T>(finding: Finding | undefined): T[] =>
  ((finding?.value ?? { items: [] }) as { items: T[] }).items;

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
      items: [
        { name: "Willy Loman", role: "founder", url: "https://acme.example/wikidata.leaders" },
      ],
    });
    await stepFinding("wikidata.leaders", { items: [] }, "2026-12-05T00:00:00Z");
    await stepFinding("jsonld.leaders", { items: [{ name: "Biff Loman", role: "founder" }] });
    expect((await view())["fact.leaders"]?.value).toEqual({
      items: [{ name: "Biff Loman", role: "founder", url: "https://acme.example/jsonld.leaders" }],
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

describe("fact precedence", () => {
  test("team size prefers search_read, then wikidata, then jsonld, and pages_read last", async () => {
    await stepFinding("pages_read.team_size", { count: 4 });
    expect((await view())["fact.team_size"]?.value).toEqual({ count: 4 });
    await stepFinding("jsonld.team_size", { count: 3 });
    expect((await view())["fact.team_size"]?.value).toEqual({ count: 3 });
    await stepFinding("wikidata.team_size", { count: 2 });
    expect((await view())["fact.team_size"]?.value).toEqual({ count: 2 });
    await stepFinding("search_read.team_size", { count: 1 });
    expect((await view())["fact.team_size"]?.value).toEqual({ count: 1 });
  });

  test("a null value does not win", async () => {
    await stepFinding("search_read.founded", null);
    await stepFinding("wikidata.founded", { year: 1999 });
    expect((await view())["fact.founded"]?.value).toEqual({ year: 1999 });
  });

  test("industries prefer wikidata over search_read over pages_read", async () => {
    await stepFinding("pages_read.industries", { items: ["c"] });
    await stepFinding("search_read.industries", { items: ["b"] });
    expect((await view())["fact.industries"]?.value).toEqual({ items: ["b"] });
    await stepFinding("wikidata.industries", { items: ["a"] });
    expect((await view())["fact.industries"]?.value).toEqual({ items: ["a"] });
  });
});

describe("union view policies", () => {
  const person = (name: string, role = "founder") => ({ name, role });

  test("leaders from several producers merge in tier order, deduplicated by name, each with its own url", async () => {
    const search = await stepFinding("search_read.leaders", {
      items: [person("Willy Loman"), person("Biff Loman")],
    });
    await stepFinding("wikidata.leaders", {
      items: [person("  WILLY loman "), person("Happy Loman")],
    });
    const found = (await view())["fact.leaders"];
    expect(found?.evidenceId).toBe(search);
    expect(found?.value).toEqual({
      items: [
        { ...person("Willy Loman"), url: "https://acme.example/search_read.leaders" },
        { ...person("Biff Loman"), url: "https://acme.example/search_read.leaders" },
        { ...person("Happy Loman"), url: "https://acme.example/wikidata.leaders" },
      ],
    });
  });

  test("an item keeps the url it has, and the union is cut at 5", async () => {
    await stepFinding("jsonld.leaders", {
      items: [{ ...person("A One"), url: "https://own.example/" }],
    });
    await stepFinding("pages_read.leaders", {
      items: ["B", "C", "D", "E", "F"].map((n) => person(`${n} Two`)),
    });
    const items = itemsOf<{ url: string }>((await view())["fact.leaders"]);
    expect(items).toHaveLength(5);
    expect(items[0]?.url).toBe("https://own.example/");
  });

  test("a member with no items adds nothing and none at all leaves the kind absent", async () => {
    await stepFinding("search_read.leaders", { items: [] });
    expect((await view())["fact.leaders"]).toBeUndefined();
  });

  test("a person's finding of fact.leaders wins over the union", async () => {
    await stepFinding("search_read.leaders", { items: [person("Willy Loman")] });
    expect((await userFinding("fact.leaders", { items: [person("Linda")] })).status).toBe(201);
    expect((await view())["fact.leaders"]).toMatchObject({
      value: { items: [person("Linda")] },
      sourceKind: "user",
    });
  });

  const notice = (noticeId: string, publishedAt: string, role = "buyer") => ({
    source: "ted",
    noticeId,
    role,
    publishedAt,
  });

  test("notices of several runs are both in the view, deduplicated, newest first", async () => {
    await stepFinding("tender.notices", {
      items: [notice("1", "2026-11-01"), notice("2", "2026-11-05")],
    });
    const newest = await stepFinding(
      "tender.notices",
      {
        items: [
          notice("2", "2026-11-05"),
          notice("3", "2026-12-01"),
          notice("2", "2026-11-05", "winner"),
        ],
      },
      "2026-12-02T00:00:00Z",
    );
    const found = (await view())["tender.notices"];
    expect(found?.evidenceId).toBe(newest);
    expect(
      itemsOf<{ noticeId: string; role: string }>(found).map((i) => `${i.noticeId}/${i.role}`),
    ).toEqual(["3/buyer", "2/buyer", "2/winner", "1/buyer"]);
  });

  test("a flagged row's notices are left out", async () => {
    const old = await stepFinding("tender.notices", { items: [notice("1", "2026-11-01")] });
    await stepFinding(
      "tender.notices",
      { items: [notice("2", "2026-11-05")] },
      "2026-12-02T00:00:00Z",
    );
    expect((await send("PUT", `/evidence/${old}/flag`)).status).toBe(204);
    const items = itemsOf<{ noticeId: string }>((await view())["tender.notices"]);
    expect(items.map((i) => i.noticeId)).toEqual(["2"]);
  });

  test("a row whose items are not a list contributes nothing and breaks no read", async () => {
    await stepFinding("tender.notices", { items: { a: 1 } }, "2026-12-03T00:00:00Z");
    await stepFinding("tender.notices", { items: [notice("1", "2026-11-01")] });
    const items = itemsOf<{ noticeId: string }>((await view())["tender.notices"]);
    expect(items.map((i) => i.noticeId)).toEqual(["1"]);
  });

  test("a person's tender.notices finding wins", async () => {
    await stepFinding("tender.notices", { items: [notice("1", "2026-11-01")] });
    expect((await userFinding("tender.notices", { items: [] })).status).toBe(201);
    expect((await view())["tender.notices"]).toMatchObject({ sourceKind: "user" });
  });
});
