import { beforeEach, describe, expect, test } from "bun:test";
import type { CompanyList } from "@willy/shared";
import { DEFAULT_FILTERS } from "@willy/shared";
import { eq, sql } from "drizzle-orm";
import { companyDetail } from "../src/companies/detail";
import type { Db } from "../src/db/client";
import { companies, companyPages, companySources, jobs, signals, sources } from "../src/db/schema";
import { encodeCursor } from "../src/pagination";
import { testApp } from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];

const NOW = new Date("2026-12-01T10:00:00.000Z");
let app: App;
let db: Db;

const get = async <T>(path: string) => (await app.request(path)).json() as Promise<T>;

async function addCompany(domain: string, name: string, lastSeenAt: Date) {
  const [row] = await db
    .insert(companies)
    .values({ domain, name, firstSeenAt: lastSeenAt, lastSeenAt })
    .returning();
  if (!row) throw new Error("insert failed");
  return row;
}

async function addSource(name: string) {
  const [row] = await db
    .insert(sources)
    .values({ kind: "yc", name, config: {}, filters: DEFAULT_FILTERS })
    .returning();
  if (!row) throw new Error("insert failed");
  return row;
}

const signal = (
  companyId: string,
  step: "dns" | "http" | "github",
  type: "mx_provider" | "cdn",
) => ({
  companyId,
  step,
  type,
  value: type === "cdn" ? { provider: "Cloudflare" } : { provider: "Google" },
  url: "https://example.com",
  strength: "weak" as const,
  observedAt: NOW,
});

beforeEach(async () => {
  ({ app, db } = await testApp({ now: () => NOW }));
});

describe("company routes", () => {
  test("companies list filters by signal type and paginates", async () => {
    const day = (n: number) => new Date(NOW.getTime() - n * 86_400_000);
    const a = await addCompany("a.com", "Alpha", day(1));
    const b = await addCompany("b.com", "Beta_100%", day(2));
    const c = await addCompany("c.com", "Gamma", day(3));
    const src = await addSource("YC");
    await db
      .insert(companySources)
      .values({ companyId: a.id, sourceId: src.id, facts: {}, sourceUrl: "u" });
    await db
      .insert(signals)
      .values([
        signal(a.id, "dns", "mx_provider"),
        signal(a.id, "http", "cdn"),
        signal(c.id, "http", "cdn"),
      ]);

    const first = await get<CompanyList>("/companies?limit=2");
    expect(first.items.map((i) => i.domain)).toEqual(["a.com", "b.com"]);
    expect(first.items[0]).toMatchObject({ sources: ["YC"], signalCount: 2, lastEnrichedAt: null });
    expect(first.nextCursor).not.toBeNull();
    const second = await get<CompanyList>(`/companies?limit=2&cursor=${first.nextCursor}`);
    expect(second.items.map((i) => i.domain)).toEqual(["c.com"]);
    expect(second.nextCursor).toBeNull();

    const byType = await get<CompanyList>("/companies?signalType=cdn");
    expect(byType.items.map((i) => i.domain)).toEqual(["a.com", "c.com"]);
    const bySource = await get<CompanyList>(`/companies?source=${src.id}`);
    expect(bySource.items.map((i) => i.id)).toEqual([a.id]);
    expect((await get<CompanyList>("/companies?q=BETA")).items.map((i) => i.id)).toEqual([b.id]);
    expect((await get<CompanyList>("/companies?q=_100%25")).items).toHaveLength(1);
    expect((await get<CompanyList>("/companies?q=%25")).items).toHaveLength(1);
    expect((await app.request("/companies?cursor=nope")).status).toBe(400);
    expect((await get<CompanyList>("/companies?q=")).items).toHaveLength(3);
    expect((await get<CompanyList>("/companies?q=%20")).items).toHaveLength(3);
  });

  test("a cursor with a date Postgres cannot hold is 400", async () => {
    const id = "6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f";
    for (const at of ["0000-01-01T00:00:00.000Z", "2026-02-31T00:00:00.000Z"]) {
      const res = await app.request(`/companies?cursor=${encodeCursor("companies", [at, id])}`);
      expect(res.status).toBe(400);
    }
  });

  test("a bad cursor is 400 invalid_request with path cursor", async () => {
    const res = await app.request("/companies?cursor=nonsense");
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "invalid_request",
      issues: [{ path: ["cursor"], message: "bad cursor" }],
    });
  });

  test("paging /companies with limit 2 visits every company once, in order", async () => {
    const shared = new Date(NOW.getTime() - 86_400_000);
    await addCompany("loman.example", "Loman Brothers", NOW);
    await addCompany("charley.example", "Charley & Sons", shared);
    await addCompany("biff.example", "Biff Supplies", shared);
    await addCompany("happy.example", "Happy Trading", new Date(shared.getTime() - 1000));
    await addCompany("linda.example", "Linda Works", new Date(shared.getTime() - 2000));
    const expected = await db
      .select({ domain: companies.domain })
      .from(companies)
      .orderBy(sql`last_seen_at desc, id desc`);
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: CompanyList = await get(`/companies?limit=2${cursor ? `&cursor=${cursor}` : ""}`);
      seen.push(...page.items.map((i) => i.domain));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toEqual(expected.map((r) => r.domain));
    expect(seen).toHaveLength(5);
  });

  test("pagination does not skip or repeat rows with microsecond ties", async () => {
    for (const [domain, micros] of [
      ["x.com", "123456"],
      ["y.com", "123789"],
      ["z.com", "123100"],
    ]) {
      await db.execute(
        sql`INSERT INTO companies (domain, name, last_seen_at) VALUES (${domain}, ${domain}, ${`2026-11-01T10:00:00.${micros}Z`}::timestamptz)`,
      );
    }
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: CompanyList = await get(`/companies?limit=1${cursor ? `&cursor=${cursor}` : ""}`);
      seen.push(...page.items.map((i) => i.domain));
      cursor = page.nextCursor;
    } while (cursor);
    expect([...seen].sort()).toEqual(["x.com", "y.com", "z.com"]);
  });

  test("q matches % and _ literally", async () => {
    await addCompany("p.com", "100%_sure", NOW);
    await addCompany("q.com", "1000sure", NOW);
    expect((await get<CompanyList>("/companies?q=_100%25")).items).toHaveLength(0);
    expect((await get<CompanyList>("/companies?q=100%25_")).items.map((i) => i.domain)).toEqual([
      "p.com",
    ]);
  });

  test("companyDetail lists the sources first seen first", async () => {
    const co = await addCompany("b.com", "Beta", NOW);
    const late = await addSource("Alpha");
    const early = await addSource("Zeta");
    for (const [src, at] of [
      [late, new Date(NOW.getTime() - 1000)],
      [early, new Date(NOW.getTime() - 5000)],
    ] as const) {
      await db.insert(companySources).values({
        companyId: co.id,
        sourceId: src.id,
        facts: {},
        sourceUrl: "https://yc/b",
        firstSeenAt: at,
      });
    }
    const detail = await companyDetail(db, co.id);
    expect(detail?.sources.map((s) => s.name)).toEqual(["Zeta", "Alpha"]);
  });

  test("companyDetail groups signals by step", async () => {
    const co = await addCompany("a.com", "Alpha", NOW);
    const src = await addSource("YC");
    await db.insert(companySources).values({
      companyId: co.id,
      sourceId: src.id,
      facts: { batch: "W26" },
      sourceUrl: "https://yc/a",
    });
    await db
      .insert(signals)
      .values([
        signal(co.id, "github", "cdn"),
        signal(co.id, "http", "cdn"),
        signal(co.id, "dns", "mx_provider"),
      ]);
    await db.insert(companyPages).values({
      companyId: co.id,
      url: "https://a.com/",
      kind: "home",
      text: "hello",
      fetchedAt: NOW,
    });
    const detail = await companyDetail(db, co.id);
    if (!detail) throw new Error("expected the company");
    expect(detail.signals.map((g) => g.step)).toEqual(["dns", "http", "github"]);
    expect(detail.signals[0]?.signals[0]).toMatchObject({
      type: "mx_provider",
      step: "dns",
      strength: "weak",
    });
    expect(detail.sources).toEqual([
      { name: "YC", sourceUrl: "https://yc/a", facts: { batch: "W26" } },
    ]);
    expect(detail.pages).toEqual([
      { url: "https://a.com/", kind: "home", fetchedAt: NOW.toISOString(), chars: 5 },
    ]);
    expect(await companyDetail(db, "0197a0b2-0000-7000-8000-000000000000")).toBeUndefined();
  });

  test("the company view marks search pages", async () => {
    const co = await addCompany("a.com", "Alpha", NOW);
    await db.insert(companyPages).values([
      {
        companyId: co.id,
        url: "https://directory.example/alpha",
        kind: "search",
        source: "search",
        purpose: "company",
        title: "Alpha on the directory",
        snippet: "Alpha has 12 staff.",
        text: "Alpha, 12 staff",
        score: 0.4,
        fetchedAt: NOW,
      },
      { companyId: co.id, url: "https://a.com/", kind: "home", text: "hello", fetchedAt: NOW },
    ]);

    const detail = await companyDetail(db, co.id);

    expect(detail?.pages).toEqual([
      { url: "https://a.com/", kind: "home", fetchedAt: NOW.toISOString(), chars: 5 },
      {
        url: "https://directory.example/alpha",
        kind: "search",
        fetchedAt: NOW.toISOString(),
        chars: 15,
      },
    ]);
  });

  test("re-enrich queues dns and http as the company's enrich steps", async () => {
    const co = await addCompany("a.com", "Alpha", NOW);
    const res = await app.request(`/companies/${co.id}/enrich`, { method: "POST" });
    expect(res.status).toBe(202);
    const queued = await db
      .select({
        type: jobs.type,
        node: jobs.flowNode,
        companyId: jobs.companyId,
        key: jobs.idempotencyKey,
      })
      .from(jobs)
      .orderBy(jobs.type);
    expect(queued).toEqual([
      { type: "enrich_dns", node: "enrich_dns", companyId: co.id, key: "flow:enrich_dns:a.com" },
      { type: "enrich_http", node: "enrich_http", companyId: co.id, key: "flow:enrich_http:a.com" },
    ]);
    const [row] = await db.select().from(companies).where(eq(companies.id, co.id));
    expect(row?.enrichRequestedAt?.toISOString()).toBe(NOW.toISOString());
    expect(
      (
        await app.request("/companies/0197a0b2-0000-7000-8000-000000000000/enrich", {
          method: "POST",
        })
      ).status,
    ).toBe(404);
  });
});
