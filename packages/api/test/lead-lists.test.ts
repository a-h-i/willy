import { beforeEach, describe, expect, test } from "bun:test";
import {
  type LeadCard,
  type LeadCardPage,
  type LeadStatus,
  type LeadSummary,
  type Rule,
  type Signal,
  signalKey,
  type Verdict,
} from "@willy/shared";
import { eq, sql } from "drizzle-orm";
import type { Db } from "../src/db/client";
import {
  companies,
  companySources,
  leadEntries,
  leads,
  leadTransitionServices,
  leadTransitions,
  services,
  signalFirstSeen,
  signals,
  sources,
} from "../src/db/schema";
import { leadCards, readyCards } from "../src/leads/lists";
import { refreshLead } from "../src/leads/refresh";
import { evaluateCompany } from "../src/rules/evaluate";
import { ACTIVATED, insertFit, testApp } from "./helpers";
import { seedFit, seedService } from "./mcp-helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];

const NOW = new Date("2026-12-01T10:00:00Z");
const UNKNOWN_ID = "0b5e6c1e-2a43-4c6e-9d7c-5d3f8c0e1a01";
const DAY = 86_400_000;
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

interface LeadSpec {
  status?: LeadStatus;
  reason?: Verdict | null;
  at?: Date;
  score?: number | null;
  name?: string;
  topServiceId?: string | null;
}

/** A company with a lead row, ids ascending in creation order. */
async function lead(domain: string, spec: LeadSpec = {}) {
  seq += 1;
  const id = `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`;
  await db.insert(companies).values({ id, domain, name: spec.name ?? domain });
  await db.insert(leads).values({
    companyId: id,
    status: spec.status ?? "new",
    statusReason: spec.reason ?? null,
    statusAt: spec.at ?? NOW,
    score: spec.score ?? null,
    topServiceId: spec.topServiceId ?? null,
  });
  return id;
}

const ago = (days: number) => new Date(NOW.getTime() - days * DAY);
const mins = (m: number) => new Date(NOW.getTime() - m * 60_000);

async function service(slug: string, rules: Rule[] = []) {
  const [row] = await db
    .insert(services)
    .values({ slug, name: `Service ${slug}`, pitch: "p", ...ACTIVATED, rules, llmThreshold: 25 })
    .returning({ id: services.id });
  return row?.id as string;
}

async function pitch(companyId: string, to: LeadStatus, at: Date, names: string[] = []) {
  const [row] = await db
    .insert(leadTransitions)
    .values({ companyId, toStatus: to, actor: "user", at })
    .returning({ id: leadTransitions.id });
  for (const name of names) {
    await db.insert(leadTransitionServices).values({
      transitionId: row?.id as string,
      serviceId: crypto.randomUUID(),
      serviceName: name,
    });
  }
}

const MX_GOOGLE: Rule = {
  id: "mx-google",
  label: "Uses Google mail",
  kind: "signal",
  filter: 's.type == "mx_provider" && s.value.provider == "Google"',
  test: { op: "exists" },
  effect: { points: 30 },
};
const MX: Signal = {
  step: "dns",
  type: "mx_provider",
  value: { provider: "Google" },
  url: "https://loman.example",
  strength: "medium",
  evidence: "MX 1 aspmx.l.google.example",
  observedAt: NOW.toISOString(),
};
const MX_KEY = signalKey(MX);
const ZOHO: Signal = { ...MX, value: { provider: "Zoho" }, evidence: "MX 1 mx.zoho.example" };
const ZOHO_KEY = signalKey(ZOHO);

async function addSignal(companyId: string, signal: Signal, key: string) {
  await db.insert(signals).values({
    companyId,
    step: signal.step,
    type: signal.type,
    value: signal.value,
    url: signal.url,
    strength: signal.strength,
    evidence: signal.evidence ?? null,
    observedAt: NOW,
    key,
  });
  await db.insert(signalFirstSeen).values({ companyId, key, firstSeenAt: NOW });
}

const snapshot = (signal: Signal, key: string) => ({
  source: "signal" as const,
  key,
  type: signal.type,
  step: signal.step,
  strength: signal.strength,
  value: signal.value,
  url: signal.url,
  evidence: signal.evidence,
  observedAt: signal.observedAt,
  firstSeenAt: signal.observedAt,
});

/** A ranked company with a stored fit citing its Google and Zoho mail signals, through the real refresh. */
async function fitted(domain: string, serviceId: string, score: number) {
  const [row] = await db.insert(companies).values({ domain, name: domain }).returning();
  const id = row?.id as string;
  await addSignal(id, MX, MX_KEY);
  await addSignal(id, ZOHO, ZOHO_KEY);
  await db.transaction((tx) => evaluateCompany(tx, id, NOW));
  await insertFit(db, {
    companyId: id,
    serviceId,
    score,
    rationale: [{ text: "Runs on Google mail", citationKeys: [MX_KEY, ZOHO_KEY] }],
    disqualifiers: [],
    citations: [snapshot(MX, MX_KEY), snapshot(ZOHO, ZOHO_KEY)],
    ruleScore: 30,
    model: "qwen3:32b",
    promptVersion: "qualify-v1",
    createdAt: NOW,
  });
  await db.transaction((tx) => refreshLead(tx, id, NOW));
  return id;
}

beforeEach(async () => {
  seq = 0;
  let user: { id: string };
  ({ app, db, user } = await testApp({ now: () => NOW }));
  userId = user.id;
});

/** An entry on the lead; `last_entry_at` follows as the write path keeps it. */
async function entry(companyId: string, text: string, at: Date) {
  await db.insert(leadEntries).values({ companyId, userId, text, createdAt: at });
  await db
    .update(leads)
    .set({
      lastEntryAt: sql`(select max(created_at) from lead_entries where company_id = ${companyId})`,
    })
    .where(eq(leads.companyId, companyId));
}

describe("ready list", () => {
  test("ready lists ready leads by score, ties by company id descending, and pages without repeats or gaps", async () => {
    await lead("a.example", { status: "ready", score: 90 });
    await lead("b.example", { status: "ready", score: 70 });
    await lead("c.example", { status: "ready", score: 70 });
    await lead("d.example", { status: "ready", score: 60 });
    await lead("e.example", { status: "ready", score: 10 });
    expect(await pages("/leads/ready", 2)).toEqual([
      ["a.example", "c.example"],
      ["b.example", "d.example"],
      ["e.example"],
    ]);
  });

  test("a ready lead without a score sorts last", async () => {
    await lead("scored.example", { status: "ready", score: 0 });
    await lead("bare.example", { status: "ready", score: null });
    expect(await pages("/leads/ready", 1)).toEqual([["scored.example"], ["bare.example"]]);
  });

  test("the service's fit score is the raw score even when a cited signal is flagged", async () => {
    const svc = await service("web", [MX_GOOGLE]);
    const id = await fitted("loman.example", svc, 100);
    const before = (await get<LeadCardPage>("/leads/ready")).items[0] as LeadCard;
    expect(before.topService).toEqual({ slug: "web", name: "Service web", fitScore: 100 });
    await send("POST", `/leads/${id}/flags`, { signalKey: ZOHO_KEY, flagged: true });
    const after = (await get<LeadCardPage>("/leads/ready")).items[0];
    expect(after?.topService?.fitScore).toBe(100);
    expect(after?.score).toBeLessThan(before.score as number);
  });

  test("a lead whose top service was deleted lists with no top service", async () => {
    await lead("orphan.example", {
      status: "ready",
      score: 50,
      topServiceId: crypto.randomUUID(),
    });
    const [card] = (await get<LeadCardPage>("/leads/ready")).items;
    expect(card).toMatchObject({ domain: "orphan.example", topService: null });
  });
});

describe("ready list service filter", () => {
  async function filtered() {
    const web = await service("web");
    const ops = await service("ops");
    const data = await service("data");
    await lead("w1.example", { status: "ready", score: 90, topServiceId: web });
    await lead("o1.example", { status: "ready", score: 80, topServiceId: ops });
    await lead("w2.example", { status: "ready", score: 70, topServiceId: web });
    await lead("d1.example", { status: "ready", score: 60, topServiceId: data });
    await lead("n1.example", { status: "ready", score: 50 });
    await lead("c1.example", { status: "contacted", topServiceId: web });
  }

  test("services keeps ready leads whose top service is one of them, paging without gaps", async () => {
    await filtered();
    expect(domains(await get<LeadCardPage>("/leads/ready?services=web,ops"))).toEqual([
      "w1.example",
      "o1.example",
      "w2.example",
    ]);
    expect(await pages("/leads/ready?services=web,ops", 2)).toEqual([
      ["w1.example", "o1.example"],
      ["w2.example"],
    ]);
  });

  test("without services every ready lead lists, and a service nobody tops lists none", async () => {
    await filtered();
    expect((await get<LeadCardPage>("/leads/ready")).items).toHaveLength(5);
    expect((await get<LeadCardPage>("/leads/ready?services=nobody")).items).toEqual([]);
  });

  test("services combines with q", async () => {
    await filtered();
    expect(domains(await get<LeadCardPage>("/leads/ready?services=web&q=w2"))).toEqual([
      "w2.example",
    ]);
  });

  test("an empty services or sources value is no filter", async () => {
    await filtered();
    expect((await get<LeadCardPage>("/leads/ready?services=&sources=")).items).toHaveLength(5);
    expect((await get<LeadSummary>("/leads/summary?services=")).ready).toBe(5);
  });

  test("more than 50 services or sources is 400", async () => {
    const slugs = Array.from({ length: 51 }, (_, i) => `svc-${i}`).join(",");
    const ids = Array.from({ length: 51 }, () => crypto.randomUUID()).join(",");
    expect((await send("GET", `/leads/ready?services=${slugs}`)).status).toBe(400);
    expect((await send("GET", `/leads/ready?sources=${ids}`)).status).toBe(400);
    const fifty = Array.from({ length: 50 }, (_, i) => `svc-${i}`).join(",");
    expect((await send("GET", `/leads/ready?services=${fifty}`)).status).toBe(200);
  });

  test("a malformed services value is 400", async () => {
    expect((await send("GET", "/leads/ready?services=Not%20A%20Slug")).status).toBe(400);
  });

  test("summary with services counts only the ready leads topped by them", async () => {
    await filtered();
    const since = encodeURIComponent(ago(1).toISOString());
    expect(await get<LeadSummary>(`/leads/summary?services=web,data&since=${since}`)).toMatchObject(
      { ready: 3, newlyReady: 3, contacted: 1 },
    );
    expect((await get<LeadSummary>("/leads/summary")).ready).toBe(5);
  });
});

describe("ready cards", () => {
  async function source(name: string) {
    const [row] = await db
      .insert(sources)
      .values({ kind: "yc", name, config: {}, filters: {} } as typeof sources.$inferInsert)
      .returning({ id: sources.id });
    return row?.id as string;
  }

  /** Follows `nextCursor` and returns every card in board order. */
  async function board(path: string): Promise<LeadCard[]> {
    const out: LeadCard[] = [];
    let cursor: string | null = null;
    const sep = path.includes("?") ? "&" : "?";
    do {
      const page: LeadCardPage = await get<LeadCardPage>(
        `${path}${sep}limit=2${cursor ? `&cursor=${cursor}` : ""}`,
      );
      out.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor);
    return out;
  }

  const shown = (cards: LeadCard[]) =>
    cards.map((c) => ({
      companyId: c.companyId,
      score: c.score,
      topService: c.topService,
      breakdown: c.breakdown,
      firstSource: c.firstSource,
      otherSources: c.otherSources,
    }));

  test("readyCards equals the paged board", async () => {
    const s1 = await seedService(db, "s1");
    const s2 = await seedService(db, "s2");
    const hn = await source("HackerNews");
    const yc = await source("YC");
    const specs: [string, number | null, string, string[]][] = [
      ["Co Alpha One", 90, s1, [hn]],
      ["Beta", 80, s2, [yc]],
      ["Co Alpha Two", 80, s1, [hn, yc]],
      ["Gamma", 60, s2, [hn]],
      ["Delta", null, s1, []],
      ["Co Alpha Three", 55, s2, [yc]],
      ["Epsilon", 30, s1, [yc, hn]],
    ];
    for (const [i, [name, score, top, seen]] of specs.entries()) {
      const id = await lead(`r${i}.example`, { status: "ready", name, score, topServiceId: top });
      await db
        .update(leads)
        .set({ breakdown: [{ name: "fit", value: (score ?? 0) / 2, reason: `fit ${i}` }] })
        .where(eq(leads.companyId, id));
      await seedFit(db, id, top, (score ?? 10) - 5, []);
      for (const [j, sourceId] of seen.entries()) {
        await db.insert(companySources).values({
          companyId: id,
          sourceId,
          facts: {} as typeof companySources.$inferInsert.facts,
          sourceUrl: "https://loman.example",
          firstSeenAt: ago(9 - j),
          seenAt: NOW,
        });
      }
    }
    await lead("contacted.example", { status: "contacted", score: 99, topServiceId: s1 });
    await lead("new.example", { status: "new", score: 99, topServiceId: s1 });

    const queries: [string, { q?: string; services?: string[]; sources?: string[] }][] = [
      ["", {}],
      ["?services=s1", { services: ["s1"] }],
      [`?sources=${hn}`, { sources: [hn] }],
      ["?q=co%20alpha", { q: "co alpha" }],
    ];
    for (const [path, query] of queries) {
      const paged = await board(`/leads/ready${path}`);
      expect(paged.length).toBeGreaterThan(0);
      expect(shown(await readyCards(db, query, NOW))).toEqual(shown(paged));
    }
  });
});

describe("ready list source filter", () => {
  async function source(name: string) {
    const [row] = await db
      .insert(sources)
      .values({ kind: "yc", name, config: {}, filters: {} } as typeof sources.$inferInsert)
      .returning({ id: sources.id });
    return row?.id as string;
  }
  const seenIn = (companyId: string, sourceId: string) =>
    db.insert(companySources).values({
      companyId,
      sourceId,
      facts: {} as typeof companySources.$inferInsert.facts,
      sourceUrl: "https://loman.example",
    });

  async function sourced() {
    const er = await source("EuropeanRemote");
    const hn = await source("HackerNews");
    const yc = await source("YC");
    const web = await service("web");
    const a = await lead("a.example", { status: "ready", score: 90, topServiceId: web });
    const b = await lead("b.example", { status: "ready", score: 80 });
    const c = await lead("c.example", { status: "ready", score: 70, topServiceId: web });
    const d = await lead("d.example", { status: "ready", score: 60 });
    await lead("e.example", { status: "ready", score: 50 });
    await seenIn(a, er);
    await seenIn(b, hn);
    await seenIn(b, er);
    await seenIn(c, hn);
    await seenIn(d, yc);
    return { er, hn, yc };
  }

  test("sources keeps ready leads seen in any of them once, paging without gaps", async () => {
    const { er, hn } = await sourced();
    const path = `/leads/ready?sources=${er},${hn}`;
    expect(domains(await get<LeadCardPage>(path))).toEqual(["a.example", "b.example", "c.example"]);
    expect(await pages(path, 2)).toEqual([["a.example", "b.example"], ["c.example"]]);
  });

  test("sources combines with services and q", async () => {
    const { er, hn } = await sourced();
    expect(domains(await get<LeadCardPage>(`/leads/ready?sources=${hn}&services=web`))).toEqual([
      "c.example",
    ]);
    expect(domains(await get<LeadCardPage>(`/leads/ready?sources=${er}&q=b.example`))).toEqual([
      "b.example",
    ]);
  });

  test("a sources value that is not a list of ids is 400", async () => {
    expect((await send("GET", "/leads/ready?sources=nope")).status).toBe(400);
  });

  test("summary with sources counts only the ready leads seen in them", async () => {
    const { yc } = await sourced();
    expect(await get<LeadSummary>(`/leads/summary?sources=${yc}`)).toMatchObject({ ready: 1 });
    expect((await get<LeadSummary>("/leads/summary")).ready).toBe(5);
  });
});

describe("found in", () => {
  async function source(name: string) {
    const [row] = await db
      .insert(sources)
      .values({ kind: "yc", name, config: {}, filters: {} } as typeof sources.$inferInsert)
      .returning({ id: sources.id });
    return row?.id as string;
  }
  const seenIn = (companyId: string, sourceId: string, firstSeenAt: Date) =>
    db.insert(companySources).values({
      companyId,
      sourceId,
      facts: {} as typeof companySources.$inferInsert.facts,
      sourceUrl: "https://loman.example",
      firstSeenAt,
      seenAt: NOW,
    });
  const found = async (path: string) =>
    Object.fromEntries(
      (await get<LeadCardPage>(path)).items.map((i) => [i.domain, [i.firstSource, i.otherSources]]),
    );

  test("every list names the earliest source and counts the others", async () => {
    const er = await source("EuropeanRemote");
    const hn = await source("HackerNews");
    const yc = await source("YC");
    const ready = await lead("ready.example", { status: "ready" });
    const contacted = await lead("contacted.example", { status: "contacted" });
    const talking = await lead("talking.example", { status: "talking" });
    const closed = await lead("closed.example", { status: "won" });
    await lead("none.example", { status: "ready" });
    for (const id of [ready, contacted, talking, closed]) {
      await seenIn(id, hn, ago(5));
      await seenIn(id, er, ago(9));
      await seenIn(id, yc, ago(2));
    }
    const expected = ["EuropeanRemote", 2];
    expect((await found("/leads/ready"))["ready.example"]).toEqual(expected);
    expect((await found("/leads/contacted"))["contacted.example"]).toEqual(expected);
    expect((await found("/leads/in-talks"))["talking.example"]).toEqual(expected);
    expect((await found("/leads/older"))["closed.example"]).toEqual(expected);
    expect((await found("/leads/ready"))["none.example"]).toEqual([null, 0]);
  });

  test("a tie on first sighting goes to the source name", async () => {
    const zeta = await source("Zeta");
    const alpha = await source("Alpha");
    const id = await lead("tie.example", { status: "ready" });
    await seenIn(id, zeta, ago(3));
    await seenIn(id, alpha, ago(3));
    expect((await found("/leads/ready"))["tie.example"]).toEqual(["Alpha", 1]);
  });
});

describe("contacted and in talks", () => {
  test("contacted lists the newest status change first", async () => {
    await lead("old.example", { status: "contacted", at: ago(5) });
    await lead("new.example", { status: "contacted", at: ago(1) });
    await lead("ready.example", { status: "ready", at: ago(0) });
    expect(domains(await get<LeadCardPage>("/leads/contacted"))).toEqual([
      "new.example",
      "old.example",
    ]);
  });

  test("in talks lists talking before replied, each newest first, across pages", async () => {
    await lead("t1.example", { status: "talking", at: mins(30) });
    await lead("t2.example", { status: "talking", at: mins(20) });
    await lead("t3.example", { status: "talking", at: mins(10) });
    await lead("r1.example", { status: "replied", at: mins(1) });
    await lead("r2.example", { status: "replied", at: mins(2) });
    expect(await pages("/leads/in-talks", 2)).toEqual([
      ["t3.example", "t2.example"],
      ["t1.example", "r1.example"],
      ["r2.example"],
    ]);
  });

  test("a status change between two page requests neither repeats nor skips the untouched leads", async () => {
    for (let i = 1; i <= 5; i++) await lead(`c${i}.example`, { status: "contacted", at: mins(i) });
    const first = await get<LeadCardPage>("/leads/contacted?limit=2");
    expect(domains(first)).toEqual(["c1.example", "c2.example"]);
    await db
      .update(leads)
      .set({ status: "won", statusAt: NOW })
      .where(eq(leads.companyId, first.items[0]?.companyId as string));
    await db
      .update(leads)
      .set({ status: "lost", statusAt: NOW })
      .where(eq(leads.statusAt, mins(4)));
    const rest = await get<LeadCardPage>(`/leads/contacted?limit=2&cursor=${first.nextCursor}`);
    expect(domains(rest)).toEqual(["c3.example", "c5.example"]);
    expect(rest.nextCursor).toBeNull();
  });

  test("pitched names the services of the latest contacted move", async () => {
    const id = await lead("loman.example", { status: "contacted" });
    await pitch(id, "contacted", ago(3), ["Old pitch"]);
    await pitch(id, "contacted", ago(1), ["Web", "Audit"]);
    await pitch(id, "replied", ago(0));
    const [card] = (await get<LeadCardPage>("/leads/contacted")).items;
    expect(card?.pitched).toEqual(["Audit", "Web"]);
    await lead("none.example", { status: "ready" });
    expect((await get<LeadCardPage>("/leads/ready")).items[0]?.pitched).toEqual([]);
  });
});

describe("older", () => {
  test("older holds won, lost and cold by closing time; rejections and disqualified leads appear only when included, do not contact with disqualified", async () => {
    await lead("won.example", { status: "won", at: ago(1) });
    await lead("lost.example", { status: "lost", at: ago(2) });
    await lead("cold.example", { status: "cold", at: ago(3) });
    await lead("below.example", { status: "new", reason: "below_cutoff", at: ago(4) });
    await lead("dq.example", { status: "disqualified", at: ago(5) });
    await lead("dnc.example", { status: "do_not_contact", at: ago(6) });
    await lead("open.example", { status: "ready", at: ago(0) });
    const list = async (q = "") => domains(await get<LeadCardPage>(`/leads/older${q}`));
    expect(await list()).toEqual(["won.example", "lost.example", "cold.example"]);
    expect(await list("?include=rejections")).toEqual([
      "won.example",
      "lost.example",
      "cold.example",
      "below.example",
    ]);
    expect(await list("?include=disqualified")).toEqual([
      "won.example",
      "lost.example",
      "cold.example",
      "dq.example",
      "dnc.example",
    ]);
  });

  test("the fitting include adds new leads without a verdict to older", async () => {
    await lead("fit.example", { status: "new", at: ago(1) });
    await lead("below.example", { status: "new", reason: "below_cutoff", at: ago(2) });
    expect(domains(await get<LeadCardPage>("/leads/older"))).toEqual([]);
    expect(domains(await get<LeadCardPage>("/leads/older?include=fitting"))).toEqual([
      "fit.example",
    ]);
  });

  test("a cursor with the right kind and length but a non-date and non-uuid is 400", async () => {
    const forged = Buffer.from(JSON.stringify({ k: "leads.older", v: ["nope", "nope"] })).toString(
      "base64url",
    );
    const res = await send("GET", `/leads/older?cursor=${forged}`);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid_request" });
  });

  test("a cursor from contacted is rejected by older with 400", async () => {
    await lead("a.example", { status: "contacted", at: ago(1) });
    await lead("b.example", { status: "contacted", at: ago(2) });
    const { nextCursor } = await get<LeadCardPage>("/leads/contacted?limit=1");
    expect((await send("GET", `/leads/older?cursor=${nextCursor}`)).status).toBe(400);
  });
});

describe("paging corners", () => {
  test("ready pages through several leads without a score", async () => {
    await lead("s.example", { status: "ready", score: 5 });
    for (const d of ["n1", "n2", "n3"]) await lead(`${d}.example`, { status: "ready" });
    expect(await pages("/leads/ready", 2)).toEqual([
      ["s.example", "n3.example"],
      ["n2.example", "n1.example"],
    ]);
  });

  test("older pages through mixed statuses with every toggle on", async () => {
    await lead("won.example", { status: "won", at: ago(1) });
    await lead("dq.example", { status: "disqualified", at: ago(2) });
    await lead("below.example", { status: "new", reason: "below_cutoff", at: ago(2) });
    await lead("fit.example", { status: "new", at: ago(2) });
    await lead("lost.example", { status: "lost", at: ago(3) });
    expect(await pages("/leads/older?include=rejections,disqualified,fitting", 2)).toEqual([
      ["won.example", "fit.example"],
      ["below.example", "dq.example"],
      ["lost.example"],
    ]);
  });
});

describe("search on every list", () => {
  test("q narrows contacted, in talks and older", async () => {
    await lead("acme-c.example", { status: "contacted" });
    await lead("other-c.example", { status: "contacted" });
    await lead("acme-t.example", { status: "talking" });
    await lead("other-t.example", { status: "replied" });
    await lead("acme-w.example", { status: "won" });
    await lead("acme-below.example", { status: "new", reason: "below_cutoff" });
    await lead("other-w.example", { status: "won" });
    const search = async (path: string) => domains(await get<LeadCardPage>(path));
    expect(await search("/leads/contacted?q=ACME")).toEqual(["acme-c.example"]);
    expect(await search("/leads/in-talks?q=acme")).toEqual(["acme-t.example"]);
    expect(await search("/leads/older?q=acme&include=rejections")).toEqual([
      "acme-below.example",
      "acme-w.example",
    ]);
  });
});

describe("search", () => {
  test("q matches name or domain whatever the case and treats % and _ literally", async () => {
    await lead("100%_real.example", { status: "ready", score: 1, name: "Literal" });
    await lead("100xyreal.example", { status: "ready", score: 2, name: "Wildcard" });
    await lead("other.example", { status: "ready", score: 3, name: "Loman Brothers" });
    const search = async (q: string) =>
      domains(await get<LeadCardPage>(`/leads/ready?q=${encodeURIComponent(q)}`));
    expect(await search("100%_REAL")).toEqual(["100%_real.example"]);
    expect(await search("loman bro")).toEqual(["other.example"]);
    expect(await search("OTHER.example")).toEqual(["other.example"]);
  });
});

describe("probably cold", () => {
  test("probablyCold is true for a contacted lead unchanged for 22 days, false at 20 days, and false for a won lead", async () => {
    await lead("stale.example", { status: "contacted", at: ago(22) });
    await lead("fresh.example", { status: "contacted", at: ago(20) });
    await lead("won.example", { status: "won", at: ago(22) });
    const contacted = await get<LeadCardPage>("/leads/contacted");
    expect(contacted.items.map((i) => [i.domain, i.probablyCold])).toEqual([
      ["fresh.example", false],
      ["stale.example", true],
    ]);
    const older = await get<LeadCardPage>("/leads/older");
    expect(older.items[0]?.probablyCold).toBe(false);
  });

  test("setting probablyColdDays to 10 flags a lead unchanged for 11 days", async () => {
    await lead("loman.example", { status: "contacted", at: ago(11) });
    expect((await get<LeadCardPage>("/leads/contacted")).items[0]?.probablyCold).toBe(false);
    expect((await send("PUT", "/settings/leads", { probablyColdDays: 10 })).status).toBe(200);
    expect((await get<LeadCardPage>("/leads/contacted")).items[0]?.probablyCold).toBe(true);
  });
});

describe("summary", () => {
  async function board() {
    await lead("r1.example", { status: "ready", at: ago(0) });
    await lead("r2.example", { status: "ready", at: ago(3) });
    await lead("c1.example", { status: "contacted" });
    await lead("t1.example", { status: "talking" });
    await lead("p1.example", { status: "replied" });
    await lead("w1.example", { status: "won" });
    await lead("l1.example", { status: "lost" });
    await lead("n1.example", { status: "new" });
    await lead("b1.example", { status: "new", reason: "below_cutoff" });
    await lead("b2.example", { status: "new", reason: "below_cutoff" });
    await lead("m1.example", { status: "new", reason: "llm_disqualified" });
    await lead("s1.example", { status: "new", reason: "no_service_passes" });
    await lead("d1.example", { status: "disqualified" });
    await lead("d2.example", { status: "do_not_contact" });
  }

  test("summary counts each column, rejections by verdict, fitting leads, and newlyReady since a time", async () => {
    await board();
    const since = encodeURIComponent(ago(1).toISOString());
    expect(await get<LeadSummary>(`/leads/summary?since=${since}`)).toEqual({
      asOf: NOW.toISOString(),
      ready: 2,
      newlyReady: 1,
      contacted: 1,
      inTalks: 2,
      older: 2,
      fitting: 1,
      rejections: { below_cutoff: 2, llm_disqualified: 1, no_service_passes: 1 },
      disqualified: 2,
      hidden: 0,
    });
    expect((await get<LeadSummary>("/leads/summary")).newlyReady).toBe(0);
  });

  test("summary with q counts only matching leads", async () => {
    await board();
    expect(await get<LeadSummary>("/leads/summary?q=r1.example")).toMatchObject({
      ready: 1,
      contacted: 0,
      older: 0,
      hidden: 0,
    });
  });

  test("summary with q counts the hidden matches: a do-not-contact, a disqualified and a still-fitting lead", async () => {
    await lead("acme-dnc.example", { status: "do_not_contact" });
    await lead("acme-dq.example", { status: "disqualified" });
    await lead("acme-new.example", { status: "new" });
    await lead("acme-below.example", { status: "new", reason: "below_cutoff" });
    await lead("acme-ready.example", { status: "ready" });
    await lead("zeta.example", { status: "disqualified" });
    expect((await get<LeadSummary>("/leads/summary?q=acme")).hidden).toBe(4);
    expect((await get<LeadSummary>("/leads/summary")).hidden).toBe(0);
  });
});

describe("summary since", () => {
  test("a since the database cannot hold is 400", async () => {
    const res = await send("GET", "/leads/summary?since=0000-01-01T00:00:00Z");
    expect(res.status).toBe(400);
  });
});

describe("lead settings", () => {
  test("PUT /settings/leads rejects 0 and 366", async () => {
    expect((await send("PUT", "/settings/leads", { probablyColdDays: 0 })).status).toBe(400);
    expect((await send("PUT", "/settings/leads", { probablyColdDays: 366 })).status).toBe(400);
    expect(await get("/settings/leads")).toEqual({
      probablyColdDays: 21,
      postSearch: false,
      postRetentionDays: 365,
    });
  });
});

describe("entries on the board", () => {
  test("a card carries the newest entry's text, author and time, and null without entries", async () => {
    const a = await lead("a.example", { status: "contacted" });
    await lead("b.example", { status: "contacted", at: ago(1) });
    await entry(a, "Called Howard.", mins(60));
    await entry(a, "x".repeat(300), mins(30));
    const [first, second] = (await get<LeadCardPage>("/leads/contacted")).items;
    expect(first?.latestEntry).toEqual({
      text: "x".repeat(280),
      author: { id: userId, name: "Linda Loman" },
      at: mins(30).toISOString(),
    });
    expect(second?.latestEntry).toBeNull();
  });

  test("an entry of files only is skipped for the latest entry", async () => {
    const a = await lead("a.example", { status: "contacted" });
    await entry(a, "Called Howard.", mins(60));
    await entry(a, "", mins(30));
    const item = (await get<LeadCardPage>("/leads/contacted")).items[0];
    expect(item?.latestEntry?.text).toBe("Called Howard.");
  });

  test("a lead contacted 30 days ago with an entry yesterday is not probably cold; without it, it is", async () => {
    const warm = await lead("warm.example", { status: "contacted", at: ago(30) });
    await lead("cold.example", { status: "contacted", at: ago(30) });
    await entry(warm, "Spoke to Willy's office.", ago(1));
    const items = (await get<LeadCardPage>("/leads/contacted")).items;
    expect(Object.fromEntries(items.map((i) => [i.domain, i.probablyCold]))).toEqual({
      "warm.example": false,
      "cold.example": true,
    });
  });

  test("in talks: talking before replied, then the lead with the newest entry first", async () => {
    const t1 = await lead("t1.example", { status: "talking", at: mins(30) });
    await lead("t2.example", { status: "talking", at: mins(20) });
    const r1 = await lead("r1.example", { status: "replied", at: mins(40) });
    await lead("r2.example", { status: "replied", at: mins(10) });
    await entry(t1, "Follow-up booked.", mins(5));
    await entry(r1, "Reminded him.", mins(1));
    expect(domains(await get<LeadCardPage>("/leads/in-talks"))).toEqual([
      "t1.example",
      "t2.example",
      "r1.example",
      "r2.example",
    ]);
  });

  test("paging in-talks by last activity visits every lead once", async () => {
    const ids: string[] = [];
    for (let i = 1; i <= 7; i++) {
      ids.push(await lead(`l${i}.example`, { status: i % 2 ? "talking" : "replied", at: mins(i) }));
    }
    await entry(ids[0] as string, "a", mins(0));
    await entry(ids[3] as string, "b", mins(2));
    await entry(ids[4] as string, "c", mins(1));
    const order = ["l1", "l5", "l3", "l7", "l4", "l2", "l6"].map((d) => `${d}.example`);
    for (const limit of [1, 2, 3]) {
      expect((await pages("/leads/in-talks", limit)).flat()).toEqual(order);
    }
  });

  test("search finds a lead by a word in an entry, in the lists and in the summary counts", async () => {
    const a = await lead("a.example", { status: "contacted" });
    await lead("b.example", { status: "contacted" });
    await entry(a, "Mentioned the Hartford account.", mins(5));
    expect(domains(await get<LeadCardPage>("/leads/contacted?q=hartford"))).toEqual(["a.example"]);
    expect((await get<LeadSummary>("/leads/summary?q=hartford")).contacted).toBe(1);
  });

  test("a search for % matches only entries containing a percent sign", async () => {
    const a = await lead("a.example", { status: "contacted" });
    const b = await lead("b.example", { status: "contacted" });
    await entry(a, "Discount of 15% agreed.", mins(5));
    await entry(b, "No discount.", mins(5));
    expect(domains(await get<LeadCardPage>("/leads/contacted?q=%25"))).toEqual(["a.example"]);
  });

  test("a search for _ and \\ matches only entries containing them literally", async () => {
    const a = await lead("a.example", { status: "contacted" });
    const b = await lead("b.example", { status: "contacted" });
    const c = await lead("c.example", { status: "contacted" });
    await entry(a, "Sent plan_b to Howard.", mins(5));
    await entry(b, "Sent planXb to Howard.", mins(5));
    await entry(c, "Saved to C:\\deals.", mins(5));
    const search = async (q: string) =>
      domains(await get<LeadCardPage>(`/leads/contacted?q=${encodeURIComponent(q)}`));
    expect(await search("plan_b")).toEqual(["a.example"]);
    expect(await search("C:\\d")).toEqual(["c.example"]);
  });

  test("a deleted entry no longer matches a search and the lead is cold again", async () => {
    const a = await lead("a.example", { status: "contacted", at: ago(30) });
    await entry(a, "Mentioned the Hartford account.", ago(1));
    const [row] = await db.select({ id: leadEntries.id }).from(leadEntries);
    const res = await send("DELETE", `/leads/${a}/entries/${row?.id}`);
    expect(res.status).toBe(204);
    expect(domains(await get<LeadCardPage>("/leads/contacted?q=hartford"))).toEqual([]);
    expect((await get<LeadCardPage>("/leads/contacted")).items[0]?.probablyCold).toBe(true);
  });
});

describe("cards by id", () => {
  test("leadCards returns cards of any status by id in the given order", async () => {
    const won = await lead("won.example", { status: "won" });
    const ready = await lead("ready.example", { status: "ready", score: 50 });
    const dq = await lead("dq.example", { status: "disqualified" });
    const cards = await db.transaction((tx) => leadCards(tx, [dq, won, UNKNOWN_ID, ready], NOW));
    expect(cards.map((c) => c.domain)).toEqual(["dq.example", "won.example", "ready.example"]);
    expect(cards.map((c) => c.status)).toEqual(["disqualified", "won", "ready"]);
  });

  test("leadCards returns a contacted lead's card by id", async () => {
    const id = await lead("sent.example", { status: "contacted", score: 61 });
    await pitch(id, "contacted", mins(5), ["Service web"]);
    const [card] = await leadCards(db, [id], NOW);
    expect(card).toMatchObject({
      companyId: id,
      domain: "sent.example",
      status: "contacted",
      score: 61,
      pitched: ["Service web"],
    });
  });

  test("a card's lastActivityAt is its latest entry when that is newer than its status change", async () => {
    const id = await lead("loman.example", { status: "talking", at: mins(30) });
    expect((await get<LeadCardPage>("/leads/in-talks")).items[0]?.lastActivityAt).toBe(
      mins(30).toISOString(),
    );
    await entry(id, "Called Howard.", mins(5));
    const [card] = await leadCards(db, [id], NOW);
    expect(card?.statusAt).toBe(mins(30).toISOString());
    expect(card?.lastActivityAt).toBe(mins(5).toISOString());
  });
});
