import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { EntityRef } from "@willy/shared/engine";
import { sql } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { evidence } from "../src/db/schema";
import { insertCompany } from "./engine-fixtures";
import { captureRefresh, TEST_USER, testApp } from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];

let app: App;
let db: Db;
let userId: string;
let company: EntityRef;
let refresh: ReturnType<typeof captureRefresh> | undefined;

beforeEach(async () => {
  ({
    app,
    db,
    user: { id: userId },
  } = await testApp());
  company = await insertCompany(db);
});

afterEach(() => refresh?.restore());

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

async function correct(kind: string, value: unknown) {
  const res = await send("POST", `/entities/company/${company.id}/evidence`, { kind, value });
  expect(res.status).toBe(201);
  return ((await res.json()) as { evidenceId: string }).evidenceId;
}

interface Fact {
  evidenceId: string;
  kind: string;
  value: unknown;
  source: { url?: string };
  sourceKind: string;
  by: { id: string; name: string } | null;
}
interface Row {
  kind: string;
  combined: boolean;
  current: Fact | null;
  flagged: Fact[];
}

const facts = async (): Promise<Row[]> => {
  const res = await send("GET", `/entities/company/${company.id}/facts`);
  expect(res.status).toBe(200);
  return ((await res.json()) as { facts: Row[] }).facts;
};
const flag = async (id: string) =>
  expect((await send("PUT", `/evidence/${id}/flag`)).status).toBe(204);

describe("a company's facts", () => {
  test("list the kinds a fit reads in kind order, a derived kind once with the finding that won", async () => {
    await stepFinding("jsonld.team_size", { count: 30 });
    const wikidata = await stepFinding("wikidata.team_size", { count: 40 });
    await stepFinding("site.links", { items: ["https://acme.example/jobs"] });
    await stepFinding("jobs.titles", { items: ["SRE"] });

    const rows = await facts();
    expect(rows.map((r) => r.kind)).toEqual(["fact.team_size", "jobs.titles"]);
    expect(rows[0]?.current).toMatchObject({
      evidenceId: wikidata,
      kind: "wikidata.team_size",
      value: { count: 40 },
      source: { url: "https://acme.example/wikidata.team_size" },
      sourceKind: "step",
      by: null,
    });
    expect(rows[0]?.flagged).toEqual([]);
  });

  test("show a person's correction with who entered it", async () => {
    await stepFinding("wikidata.team_size", { count: 40 });
    const corrected = await correct("fact.team_size", { count: 55 });

    const [row] = await facts();
    expect(row?.current).toMatchObject({
      evidenceId: corrected,
      kind: "fact.team_size",
      value: { count: 55 },
      source: {},
      sourceKind: "user",
      by: { id: userId, name: TEST_USER.name },
    });
  });

  test("a flagged finding gives way to the next and lists under its fact until unflagged", async () => {
    const jsonld = await stepFinding("jsonld.team_size", { count: 30 });
    const wikidata = await stepFinding("wikidata.team_size", { count: 40 });
    await flag(wikidata);

    let [row] = await facts();
    expect(row?.kind).toBe("fact.team_size");
    expect(row?.current?.evidenceId).toBe(jsonld);
    expect(row?.flagged.map((f) => [f.evidenceId, f.kind])).toEqual([
      [wikidata, "wikidata.team_size"],
    ]);

    await flag(jsonld);
    [row] = await facts();
    expect(row).toMatchObject({ kind: "fact.team_size", current: null });
    expect(row?.flagged.map((f) => f.evidenceId).sort()).toEqual([jsonld, wikidata].sort());

    expect((await send("DELETE", `/evidence/${wikidata}/flag`)).status).toBe(204);
    [row] = await facts();
    expect(row?.current?.evidenceId).toBe(wikidata);
    expect(row?.flagged.map((f) => f.evidenceId)).toEqual([jsonld]);
  });

  test("a fact none of whose producers has a value is one row with no current value, and a correction there outlasts a later producer value", async () => {
    await stepFinding("pages_read.team_size", null);
    await stepFinding("jsonld.team_size", { items: [] });

    let rows = await facts();
    expect(rows.map((r) => [r.kind, r.current])).toEqual([["fact.team_size", null]]);

    const corrected = await correct("fact.team_size", { count: 55 });
    await stepFinding("search_read.team_size", { count: 9000 }, "2026-12-09T00:00:00Z");
    rows = await facts();
    expect(rows.map((r) => [r.kind, r.current?.evidenceId])).toEqual([
      ["fact.team_size", corrected],
    ]);
  });

  test("a row whose value combines several findings says so", async () => {
    await stepFinding("wikidata.leaders", { items: [{ name: "Willy Loman" }] });
    await stepFinding("jsonld.leaders", { items: [{ name: "Biff Loman" }] });
    await stepFinding("wikidata.team_size", { count: 40 });
    await stepFinding("jobs.titles", { items: ["SRE"] });
    await stepFinding("tender.notices", {
      items: [{ source: "ted", noticeId: "1", role: "buyer", publishedAt: "2026-11-01" }],
    });

    expect((await facts()).map((r) => [r.kind, r.combined])).toEqual([
      ["fact.leaders", true],
      ["fact.team_size", false],
      ["jobs.titles", false],
      ["tender.notices", true],
    ]);
  });

  test("a flagged correction lists with who entered it", async () => {
    const corrected = await correct("fact.founded", { year: 1999 });
    await flag(corrected);
    const [row] = await facts();
    expect(row?.current).toBeNull();
    expect(row?.flagged[0]).toMatchObject({ evidenceId: corrected, by: { id: userId } });
  });

  test("keep at most 10 flagged findings of a fact, newest first, and none of a kind a fit never reads", async () => {
    const ids: string[] = [];
    for (let day = 1; day <= 12; day++) {
      const id = await stepFinding(
        "jobs.titles",
        { items: [`role ${day}`] },
        `2026-11-${String(day).padStart(2, "0")}T00:00:00Z`,
      );
      await flag(id);
      ids.push(id);
    }
    await flag(await stepFinding("site.links", { items: [] }));

    const rows = await facts();
    expect(rows.map((r) => r.kind)).toEqual(["jobs.titles"]);
    expect(rows[0]?.flagged.map((f) => f.evidenceId)).toEqual(ids.slice(2).reverse());
  });

  test("an unknown company is 404, and a company with no findings has no facts", async () => {
    expect(await facts()).toEqual([]);
    const res = await send("GET", "/entities/company/00000000-0000-4000-8000-000000000000/facts");
    expect(res.status).toBe(404);
  });
});

describe("the lead topic", () => {
  const leadTouched = () =>
    refresh?.messages.some((m) => m.subject === `refresh.lead.${company.id}`) ?? false;

  test("a person's finding and a flag or unflag of a company's finding publish the lead", async () => {
    const step = await stepFinding("jobs.titles", { items: ["SRE"] });
    refresh = captureRefresh();

    await correct("fact.founded", { year: 1999 });
    expect(leadTouched()).toBe(true);

    refresh.messages.length = 0;
    await flag(step);
    expect(leadTouched()).toBe(true);

    refresh.messages.length = 0;
    expect((await send("DELETE", `/evidence/${step}/flag`)).status).toBe(204);
    expect(leadTouched()).toBe(true);
  });

  test("a flag of unknown evidence publishes nothing", async () => {
    refresh = captureRefresh();
    const res = await send("PUT", "/evidence/00000000-0000-4000-8000-000000000000/flag");
    expect(res.status).toBe(404);
    expect(refresh.messages).toHaveLength(0);
  });
});
