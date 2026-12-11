import { beforeEach, describe, expect, test } from "bun:test";
import type { LeadCard, LeadCardPage, LeadReadiness, LeadStatus, LeadSummary } from "@willy/shared";
import type { Db } from "../src/db/client";
import { companies, leads, readiness } from "../src/db/schema";
import { readyCards } from "../src/leads/lists";
import { buildPayload } from "../src/live/background/builds";
import { createWorkerToken } from "../src/workers/tokens";
import { testApp, workerApi } from "./helpers";
import { insertServices, score, scoreDoc, startOn } from "./readiness-fixtures";

type App = Awaited<ReturnType<typeof testApp>>["app"];

const NOW = new Date("2026-12-01T10:00:00Z");
const MODEL = "llm:ollama:qwen3:32b";
const UNKNOWN_ID = "0b5e6c1e-2a43-4c6e-9d7c-5d3f8c0e1a01";
let app: App;
let db: Db;
let userId: string;
let seq = 0;

const send = (method: string, path: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const get = async <T>(path: string) => (await send("GET", path)).json() as Promise<T>;
const domains = (page: LeadCardPage) => page.items.map((i) => i.domain);
const mins = (m: number) => new Date(NOW.getTime() - m * 60_000);

/** Follows `nextCursor` and returns the domains of each page. */
async function pages(path: string, limit: number): Promise<string[][]> {
  const out: string[][] = [];
  let cursor: string | null = null;
  const sep = path.includes("?") ? "&" : "?";
  do {
    const url: string = `${path}${sep}limit=${limit}${cursor ? `&cursor=${cursor}` : ""}`;
    const page: LeadCardPage = await get<LeadCardPage>(url);
    out.push(domains(page));
    cursor = page.nextCursor;
  } while (cursor);
  return out;
}

/** A company with a lead row, ids ascending in creation order. */
async function lead(domain: string, status: LeadStatus = "new", at = mins(30)) {
  seq += 1;
  const id = `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`;
  await db.insert(companies).values({ id, domain, name: domain });
  await db.insert(leads).values({ companyId: id, status, statusAt: at });
  return id;
}

const scored = (companyId: string, scores: Parameters<typeof score>[3], at = mins(20)) =>
  score(db, userId, companyId, scores, at);

const allRows = () => db.select().from(readiness).orderBy(readiness.id);

beforeEach(async () => {
  seq = 0;
  let user: { id: string };
  ({ app, db, user } = await testApp({ now: () => NOW }));
  userId = user.id;
  await insertServices(db, ["audit", "advice"]);
});

describe("the Ready list by score", () => {
  test("a new lead at the cutoff is listed, one below is not, and a person's ready lead is listed with no score", async () => {
    const at = await lead("at.example");
    await scored(at, { audit: 50 });
    await scored(await lead("below.example"), { audit: 49 });
    await lead("person.example", "ready");
    await lead("unscored.example");

    const page = await get<LeadCardPage>("/leads/ready");
    expect(domains(page)).toEqual(["at.example", "person.example"]);
    expect(page.items[0]?.readiness).toEqual([
      { service: { slug: "audit", name: "Service audit" }, score: 50, disqualified: false },
      { service: { slug: "advice", name: "Service advice" }, score: 0, disqualified: false },
    ]);
    expect(page.items[1]?.readiness).toEqual([]);
    expect(domains(await get<LeadCardPage>("/leads/ready?cutoff=40"))).toEqual([
      "at.example",
      "below.example",
      "person.example",
    ]);
  });

  test("a lead whose only qualifying service is disqualified or inactive is not listed", async () => {
    await scored(await lead("dq.example"), { audit: "disqualified", advice: 10 });
    await scored(await lead("gone.example"), { advice: 90 });
    await scored(await lead("kept.example"), { audit: 60 });
    expect(domains(await get<LeadCardPage>("/leads/ready"))).toEqual([
      "gone.example",
      "kept.example",
    ]);

    expect((await send("POST", "/services/advice/state", { to: "inactive" })).status).toBe(200);
    const page = await get<LeadCardPage>("/leads/ready");
    expect(domains(page)).toEqual(["kept.example"]);
    expect(page.items[0]?.readiness.map((r) => r.service.slug)).toEqual(["audit"]);
  });

  test("a disqualified entry sorts last on the card", async () => {
    await scored(await lead("dq.example"), { audit: "disqualified", advice: 70 });
    const [card] = (await get<LeadCardPage>("/leads/ready")).items;
    expect(card?.readiness).toEqual([
      { service: { slug: "advice", name: "Service advice" }, score: 70, disqualified: false },
      { service: { slug: "audit", name: "Service audit" }, score: 0, disqualified: true },
    ]);
  });

  test("the list orders by best score, then company id descending, and pages by that key without repeats or gaps", async () => {
    await scored(await lead("s70a.example"), { audit: 70 });
    await scored(await lead("s90.example"), { advice: 90, audit: 55 });
    await scored(await lead("s70b.example"), { advice: 70 });
    await lead("p1.example", "ready", mins(1));
    await scored(await lead("s50.example"), { audit: 50 });
    await scored(await lead("s70c.example"), { audit: 70 });
    await lead("p2.example", "ready", mins(90));
    await scored(await lead("p3.example", "ready"), { audit: 20 });

    expect(await pages("/leads/ready", 3)).toEqual([
      ["s90.example", "s70c.example", "s70b.example"],
      ["s70a.example", "s50.example", "p3.example"],
      ["p2.example", "p1.example"],
    ]);
  });

  test("a cutoff outside 0..100 is refused with its issue, on the list, the summary and the export", async () => {
    for (const path of ["/leads/ready", "/leads/summary", "/leads/ready/export", "/leads/older"]) {
      const res = await send("GET", `${path}?cutoff=101`);
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string; issues: { path: string[] }[] };
      expect(body.error).toBe("invalid_request");
      expect(body.issues.map((i) => i.path)).toEqual([["cutoff"]]);
    }
    expect((await send("GET", "/leads/ready?cutoff=0")).status).toBe(200);
    expect((await send("GET", "/leads/ready?cutoff=4.5")).status).toBe(400);
  });

  test("the export's Ready leads are the board's for the same cutoff", async () => {
    await scored(await lead("high.example"), { audit: 80 });
    await scored(await lead("mid.example"), { audit: 40 });
    await lead("person.example", "ready");
    const board = async (cutoff: number) =>
      domains(await get<LeadCardPage>(`/leads/ready?cutoff=${cutoff}`));
    for (const cutoff of [50, 30]) {
      const cards = await readyCards(db, { cutoff }, NOW);
      expect(cards.map((c) => c.domain)).toEqual(await board(cutoff));
    }
    expect((await board(30)).length).toBe(3);
  });

  test("editing the pipeline or deactivating another service alters no existing row and no other lead's place", async () => {
    const a = await lead("a.example");
    const pipelineId = await scored(a, { audit: 80 });
    await scored(await lead("b.example"), { advice: 60 });
    await scored(await lead("c.example"), { audit: 55 });
    const before = await allRows();

    const saved = await send("PUT", `/pipelines/${pipelineId}`, {
      name: "Scores, edited",
      doc: scoreDoc({ audit: 5 }),
    });
    expect(saved.status).toBe(200);
    expect(await allRows()).toEqual(before);
    expect(domains(await get<LeadCardPage>("/leads/ready"))).toEqual([
      "a.example",
      "b.example",
      "c.example",
    ]);

    expect((await send("POST", "/services/advice/state", { to: "inactive" })).status).toBe(200);
    expect(await allRows()).toEqual(before);
    expect(domains(await get<LeadCardPage>("/leads/ready"))).toEqual(["a.example", "c.example"]);
  });
});

describe("the summary and Older by score", () => {
  test("ready counts leads Ready by score; fitting and the Older fitting filter leave them out", async () => {
    await scored(await lead("high.example"), { audit: 80 });
    await scored(await lead("low.example"), { audit: 20 });
    await lead("none.example");
    await lead("person.example", "ready");

    expect(await get<LeadSummary>("/leads/summary")).toMatchObject({ ready: 2, fitting: 2 });
    expect(await get<LeadSummary>("/leads/summary?cutoff=10")).toMatchObject({
      ready: 3,
      fitting: 1,
    });
    expect(domains(await get<LeadCardPage>("/leads/older?include=fitting"))).toEqual([
      "none.example",
      "low.example",
    ]);
    expect(domains(await get<LeadCardPage>("/leads/older?include=fitting&cutoff=10"))).toEqual([
      "none.example",
    ]);
    expect((await get<LeadSummary>("/leads/summary?q=example")).hidden).toBe(2);
  });

  test("newlyReady counts a first score at the cutoff after since, and a refit does not recount", async () => {
    const since = mins(10);
    const refit = await lead("refit.example");
    await scored(refit, { audit: 60 }, mins(15));
    await scored(refit, { audit: 70 }, mins(5));
    await scored(await lead("fresh.example"), { audit: 60 }, mins(5));
    const rose = await lead("rose.example");
    await scored(rose, { audit: 30 }, mins(15));
    await scored(rose, { audit: 60 }, mins(5));
    await lead("moved.example", "ready", mins(5));
    await lead("moved-before.example", "ready", mins(15));

    const summary = await get<LeadSummary>(
      `/leads/summary?since=${encodeURIComponent(since.toISOString())}`,
    );
    expect(summary).toMatchObject({ ready: 5, newlyReady: 3 });
  });
});

describe("when a lead became Ready", () => {
  test("a card carries the moment newlyReady counts: the move to ready, or the first score at the cutoff", async () => {
    const rose = await lead("rose.example", "new", mins(60));
    await scored(rose, { audit: 30 }, mins(40));
    await scored(rose, { audit: 60 }, mins(15));
    await scored(rose, { audit: 70 }, mins(5));
    await lead("moved.example", "ready", mins(25));
    const found = await lead("found.example", "new", mins(90));
    await scored(found, { audit: 80 }, mins(2));

    const { items } = await get<LeadCardPage>("/leads/ready");
    const at = (domain: string) => items.find((i) => i.domain === domain)?.readyAt;
    expect(at("rose.example")).toBe(mins(15).toISOString());
    expect(at("moved.example")).toBe(mins(25).toISOString());
    expect(at("found.example")).toBe(mins(2).toISOString());
    expect(
      (await get<LeadSummary>(`/leads/summary?since=${encodeURIComponent(mins(20).toISOString())}`))
        .newlyReady,
    ).toBe(2);
  });
});

describe("the lead's readiness", () => {
  test("returns the latest row per active service with its detail and the cited evidence, a flagged finding marked", async () => {
    const companyId = await lead("acme.example");
    const evidence = async (kind: string, value: unknown, quote?: string) => {
      const res = await send("POST", `/entities/company/${companyId}/evidence`, {
        kind,
        value,
        source: { url: `https://acme.example/${kind}`, ...(quote ? { quote } : {}) },
      });
      expect(res.status).toBe(201);
      return ((await res.json()) as { evidenceId: string }).evidenceId;
    };
    const team = await evidence("wikidata.team_size", { count: 40 }, "40 people");
    const post = await evidence("research.brief", { title: "Hiring SREs", markdown: "x" });
    const ref = (id: string) => id.replaceAll("-", "").slice(0, 12);

    const nodes = [
      { id: "fit_audit", type: "fit", config: { service: "audit", connectors: [MODEL] } },
      { id: "rank", type: "rank", config: {} },
      { id: "ready", type: "readiness", config: { services: "all" } },
    ];
    const created = await send("POST", "/pipelines", {
      name: "Fit and readiness",
      doc: {
        nodes,
        edges: [
          { from: { node: "fit_audit", port: "out" }, to: { node: "rank", port: "in" } },
          { from: { node: "rank", port: "out" }, to: { node: "ready", port: "in" } },
        ],
      },
    });
    expect(created.status).toBe(201);
    const pipelineId = ((await created.json()) as { id: string }).id;
    const value = {
      service: "audit",
      url: "https://acme.example",
      rationale: [{ text: "A team of 40 hiring SREs", citations: [ref(team), ref(post)] }],
      disqualifiers: [],
      score: 80,
    };
    const api = workerApi(app, (await createWorkerToken(db, "w")).token, {
      capabilities: [MODEL],
    });
    await startOn(db, userId, pipelineId, companyId, NOW);
    const [job] = (await (await api.claim(1)).json()) as { id: string; leaseToken: string }[];
    const done = await api.complete(job?.id ?? "", job?.leaseToken ?? "", {
      findings: [
        {
          kind: "fit",
          value,
          source: { url: "https://acme.example" },
          seenAt: NOW.toISOString(),
        },
      ],
    });
    expect(done.status).toBe(204);
    expect((await send("PUT", `/evidence/${post}/flag`)).status).toBe(204);

    const res = await send("GET", `/leads/${companyId}/readiness`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as LeadReadiness;
    expect(body.services.map((s) => [s.service.slug, s.score, s.disqualified])).toEqual([
      ["audit", 80, false],
      ["advice", 0, false],
    ]);
    const [audit] = body.services;
    expect(audit?.service).toEqual({ slug: "audit", name: "Service audit" });
    expect(audit?.createdAt).toBe(NOW.toISOString());
    expect(audit?.detail).toMatchObject({
      pipeline: { id: pipelineId, name: "Fit and readiness", version: 1 },
      fitScore: 80,
      fit: value,
    });
    expect(audit?.evidence).toEqual([
      {
        id: team,
        ref: ref(team),
        kind: "wikidata.team_size",
        url: "https://acme.example/wikidata.team_size",
        title: null,
        quote: "40 people",
        flagged: false,
      },
      {
        id: post,
        ref: ref(post),
        kind: "research.brief",
        url: "https://acme.example/research.brief",
        title: "Hiring SREs",
        quote: null,
        flagged: true,
      },
    ]);
  });

  test("an unknown company is 404 and a lead without rows has none", async () => {
    expect((await send("GET", `/leads/${UNKNOWN_ID}/readiness`)).status).toBe(404);
    const companyId = await lead("plain.example");
    expect(await get<LeadReadiness>(`/leads/${companyId}/readiness`)).toEqual({ services: [] });
  });
});

describe("the live card", () => {
  test("the leads payload's cards carry their readiness", async () => {
    const companyId = await lead("live.example");
    await scored(companyId, { advice: 75 });
    const [result] = await buildPayload(
      db,
      { subject: "leads", itemIds: [companyId] },
      { now: () => NOW },
    );
    const body = JSON.parse(result?.body as string) as { data: { cards: LeadCard[] } };
    expect(body.data.cards[0]?.readiness).toEqual([
      { service: { slug: "advice", name: "Service advice" }, score: 75, disqualified: false },
      { service: { slug: "audit", name: "Service audit" }, score: 0, disqualified: false },
    ]);
  });
});
