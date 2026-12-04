import { beforeEach, describe, expect, test } from "bun:test";
import { DossierSchema, type Rule, type Service, type Signal, signalKey } from "@willy/shared";
import type { Db } from "../src/db/client";
import {
  companies,
  companyPages,
  companySources,
  services,
  signalFirstSeen,
  signalFlags,
  signals,
  sources,
} from "../src/db/schema";
import { buildDossier } from "../src/qualify/dossier";
import { evaluateCompany } from "../src/rules/evaluate";
import { ACTIVATED_AT, resetDb, testDb } from "./helpers";
import { tagCompany } from "./industry-fixtures";

let db: Db;
const t = new Date("2026-12-01T10:00:00Z");

const SOC2_POSTS: Rule = {
  id: "soc2-posts",
  label: "Hiring for SOC 2",
  kind: "signal",
  filter: 's.type == "job_post" && s.value.keywords.exists(k, k == "SOC 2")',
  test: { op: "exists" },
  effect: { points: 30 },
};

function service(rules: Rule[]): Service {
  return {
    slug: "compliance",
    name: "Compliance",
    pitch: "",
    priceNotes: "",
    targetSignals: [],
    disqualifiers: [],
    priorityWeight: 1,
    active: true,
    rules,
    llmThreshold: 25,
  };
}

async function createService(rules: Rule[] = []) {
  const [row] = await db
    .insert(services)
    .values({ ...service(rules), activatedAt: ACTIVATED_AT })
    .returning({ id: services.id });
  if (!row) throw new Error("service not created");
  return row.id;
}

async function createCompany() {
  const [row] = await db
    .insert(companies)
    .values({ domain: "wagner.example", name: "Wagner Company" })
    .returning();
  if (!row) throw new Error("company not created");
  return row.id;
}

function minutesBefore(minutes: number) {
  return new Date(t.getTime() - minutes * 60_000).toISOString();
}

function jobPost(i: number, keywords: string[] = []): Signal {
  return {
    step: "jobs",
    type: "job_post",
    value: { board: "greenhouse", title: `Salesman ${i}`, keywords },
    url: `https://boards.example/wagner/${i}`,
    strength: "medium",
    observedAt: minutesBefore(i),
  };
}

function txtVendor(i: number): Signal {
  return {
    step: "dns",
    type: "txt_vendor",
    value: { vendor: `vendor-${i}` },
    url: "https://wagner.example",
    strength: "weak",
    observedAt: minutesBefore(i),
  };
}

async function storeSignals(companyId: string, list: Signal[]) {
  const rows = list.map((s) => ({
    companyId,
    step: s.step,
    type: s.type,
    value: s.value,
    url: s.url,
    strength: s.strength,
    observedAt: new Date(s.observedAt),
    key: signalKey(s),
  }));
  for (let i = 0; i < rows.length; i += 200) {
    const chunk = rows.slice(i, i + 200);
    await db.insert(signals).values(chunk);
    await db
      .insert(signalFirstSeen)
      .values(chunk.map((r) => ({ companyId, key: r.key, firstSeenAt: r.observedAt })))
      .onConflictDoNothing();
  }
}

function searchPage(companyId: string, url: string, score: number) {
  return {
    companyId,
    url,
    kind: "search" as const,
    source: "search" as const,
    purpose: "company" as const,
    title: "Wagner Company profile",
    snippet: "Wagner Company has 120 employees.",
    text: "t".repeat(5000),
    score,
    fetchedAt: t,
  };
}

async function dossierOf(companyId: string, serviceId: string) {
  await db.transaction((tx) => evaluateCompany(tx, companyId, t));
  return db.transaction((tx) => buildDossier(tx, companyId, serviceId));
}

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
});

describe("buildDossier", () => {
  test("dossier stays within caps for a huge company", async () => {
    const serviceId = await createService();
    const companyId = await createCompany();
    await storeSignals(companyId, [
      ...Array.from({ length: 600 }, (_, i) => jobPost(i)),
      ...Array.from({ length: 20 }, (_, i) => txtVendor(i)),
    ]);
    const kinds = ["home", "about", "security", "trust", "subprocessors", "careers", "team"];
    await db.insert(companyPages).values(
      Array.from({ length: 10 }, (_, i) => ({
        companyId,
        url: `https://wagner.example/page-${i}`,
        kind: (kinds[i] ?? "status") as "home",
        text: "x".repeat(50_000),
        fetchedAt: t,
      })),
    );

    const dossier = await dossierOf(companyId, serviceId);

    expect(DossierSchema.safeParse(dossier).success).toBe(true);
    expect(dossier.signals.length).toBeLessThanOrEqual(150);
    expect(dossier.signals.filter((s) => s.type === "job_post").length).toBeLessThanOrEqual(30);
    expect(dossier.signals.filter((s) => s.type === "txt_vendor")).toHaveLength(20);
    expect(dossier.pages.length).toBeLessThanOrEqual(8);
    for (const page of dossier.pages) expect(page.excerpt.length).toBeLessThanOrEqual(1500);
    expect(dossier.pages.reduce((n, p) => n + p.excerpt.length, 0)).toBeLessThanOrEqual(8000);
  });

  test("rule-matched signals are always in the dossier", async () => {
    const serviceId = await createService([SOC2_POSTS]);
    const companyId = await createCompany();
    const matched = Array.from({ length: 40 }, (_, i) => jobPost(1000 + i, ["SOC 2"]));
    await storeSignals(companyId, [
      ...Array.from({ length: 600 }, (_, i) => jobPost(i)),
      ...matched,
    ]);

    const dossier = await dossierOf(companyId, serviceId);

    const keys = new Set(dossier.signals.map((s) => s.key));
    for (const s of matched) expect(keys.has(signalKey(s))).toBe(true);
    expect(dossier.signals.slice(0, 40).map((s) => s.ref)).toEqual(
      Array.from({ length: 40 }, (_, i) => `s${i + 1}`),
    );
    expect(new Set(dossier.signals.slice(0, 40).map((s) => s.key))).toEqual(
      new Set(matched.map(signalKey)),
    );
    expect(dossier.ruleMatches).toEqual([
      {
        label: "Hiring for SOC 2",
        points: 30,
        signalRefs: Array.from({ length: 40 }, (_, i) => `s${i + 1}`),
      },
    ]);
  });

  test("a matched rank rule is left out of the dossier while a points rule stays", async () => {
    const rank: Rule = {
      ...SOC2_POSTS,
      id: "slow",
      label: "Slow buyer",
      effect: { rank: 0.8 },
    };
    const serviceId = await createService([SOC2_POSTS, rank]);
    const companyId = await createCompany();
    await storeSignals(companyId, [jobPost(1, ["SOC 2"])]);

    const dossier = await dossierOf(companyId, serviceId);

    expect(dossier.ruleMatches.map((m) => m.label)).toEqual(["Hiring for SOC 2"]);
  });

  test("a rule matching 600 signals still yields a dossier within the schema", async () => {
    const serviceId = await createService([SOC2_POSTS]);
    const companyId = await createCompany();
    await storeSignals(companyId, [
      ...Array.from({ length: 600 }, (_, i) => jobPost(i, ["SOC 2"])),
      ...Array.from({ length: 20 }, (_, i) => txtVendor(i)),
    ]);

    const dossier = await dossierOf(companyId, serviceId);

    expect(DossierSchema.safeParse(dossier).success).toBe(true);
    expect(dossier.signals.filter((s) => s.type === "txt_vendor")).toHaveLength(20);
    const refs = new Set(dossier.signals.map((s) => s.ref));
    const [match] = dossier.ruleMatches;
    expect(match?.signalRefs.length).toBeGreaterThan(0);
    for (const ref of match?.signalRefs ?? []) expect(refs.has(ref)).toBe(true);
  });

  test("dossier leaves out flagged signals", async () => {
    const serviceId = await createService();
    const companyId = await createCompany();
    await storeSignals(companyId, [txtVendor(1), txtVendor(2)]);
    await db
      .insert(signalFlags)
      .values({ companyId, signalKey: signalKey(txtVendor(1)), signalType: "txt_vendor" });

    const dossier = await dossierOf(companyId, serviceId);

    expect(dossier.signals.map((s) => s.key)).toEqual([signalKey(txtVendor(2))]);
  });

  test("a key present in two steps appears once in the dossier", async () => {
    const serviceId = await createService();
    const companyId = await createCompany();
    const fromHttp: Signal = {
      step: "http",
      type: "tech",
      value: { name: "Rails" },
      url: "https://wagner.example",
      strength: "medium",
      observedAt: minutesBefore(5),
    };
    await storeSignals(companyId, [fromHttp, { ...fromHttp, step: "pages" }]);

    const dossier = await dossierOf(companyId, serviceId);

    expect(dossier.signals.map((s) => s.key)).toEqual([signalKey(fromHttp)]);
  });

  test("the company facts are the merged facts and fact signals carry s refs", async () => {
    const serviceId = await createService();
    const companyId = await createCompany();
    const [source] = await db
      .insert(sources)
      .values({
        kind: "yc",
        name: "yc",
        config: {},
        filters: {
          maxTeamSize: null,
          regionsInclude: [],
          regionsExclude: [],
          maxAgeDays: null,
          excludeStatuses: [],
        },
      })
      .returning({ id: sources.id });
    if (!source) throw new Error("source not created");
    await db.insert(companySources).values({
      companyId,
      sourceId: source.id,
      facts: { teamSize: 12 },
      sourceUrl: "https://yc.example/wagner",
    });
    const size: Signal = {
      step: "facts",
      type: "team_size",
      value: { count: 2000, provider: "wikidata", sources: ["https://wikidata.example/Q1"] },
      url: "https://wikidata.example/Q1",
      strength: "medium",
      observedAt: minutesBefore(1),
    };
    await storeSignals(companyId, [size]);

    const dossier = await dossierOf(companyId, serviceId);

    expect(dossier.company.facts.teamSize).toBe(2000);
    expect(dossier.company.sourceFacts).toEqual([{ source: "yc", facts: { teamSize: 12 } }]);
    expect(dossier.signals.map((s) => [s.ref, s.type])).toEqual([["s1", "team_size"]]);
  });

  test("pages carry refs p1…", async () => {
    const serviceId = await createService();
    const companyId = await createCompany();
    await db.insert(companyPages).values([
      { companyId, url: "https://wagner.example/security", kind: "security", text: "SOC 2" },
      { companyId, url: "https://wagner.example/", kind: "home", text: "Welcome" },
    ]);

    const dossier = await dossierOf(companyId, serviceId);

    expect(dossier.pages.map((p) => [p.ref, p.kind, p.excerpt])).toEqual([
      ["p1", "home", "Welcome"],
      ["p2", "security", "SOC 2"],
    ]);
  });

  test("sitemap pages come after every other kind", async () => {
    const serviceId = await createService();
    const companyId = await createCompany();
    await db.insert(companyPages).values([
      { companyId, url: "https://wagner.example/a-post", kind: "sitemap", text: "Post" },
      { companyId, url: "https://wagner.example/search", kind: "search", text: "Found" },
      { companyId, url: "https://wagner.example/", kind: "home", text: "Welcome" },
    ]);

    const dossier = await dossierOf(companyId, serviceId);

    expect(dossier.pages.map((p) => p.kind)).toEqual(["home", "search", "sitemap"]);
  });

  test("an excerpt cut never splits a character", async () => {
    const serviceId = await createService();
    const companyId = await createCompany();
    await db.insert(companyPages).values({
      companyId,
      url: "https://wagner.example/",
      kind: "home",
      text: `${"x".repeat(1499)}😀 and more`,
    });

    const dossier = await dossierOf(companyId, serviceId);

    expect(dossier.pages[0]?.excerpt).toBe("x".repeat(1499));
  });

  test("site pages come first, then at most three company search pages by score, within eight pages and 8 000 characters", async () => {
    const serviceId = await createService();
    const companyId = await createCompany();
    const kinds = ["team", "home", "careers", "about", "privacy", "security"] as const;
    const long = "s".repeat(1500);
    await db.insert(companyPages).values([
      ...kinds.map((kind) => ({
        companyId,
        url: `https://wagner.example/${kind}`,
        kind,
        text: "x".repeat(1000),
      })),
      ...[0.2, 0.9, 0.5, 0.7].map((score, i) => ({
        ...searchPage(companyId, `https://dir${i}.example/`, score),
        snippet: long,
      })),
      { ...searchPage(companyId, "https://posts.example/", 1), purpose: "posts" as const },
    ]);

    const dossier = await dossierOf(companyId, serviceId);

    expect(dossier.pages.map((p) => [p.ref, p.kind, p.url])).toEqual([
      ["p1", "home", "https://wagner.example/home"],
      ["p2", "about", "https://wagner.example/about"],
      ["p3", "security", "https://wagner.example/security"],
      ["p4", "careers", "https://wagner.example/careers"],
      ["p5", "team", "https://wagner.example/team"],
      ["p6", "privacy", "https://wagner.example/privacy"],
      ["p7", "search", "https://dir1.example/"],
      ["p8", "search", "https://dir3.example/"],
    ]);
    expect(dossier.pages.map((p) => p.excerpt.length)).toEqual([
      1000, 1000, 1000, 1000, 1000, 1000, 1500, 500,
    ]);
  });

  test("a search page never sorts before a site page, whatever its score", async () => {
    const serviceId = await createService();
    const companyId = await createCompany();
    await db
      .insert(companyPages)
      .values([
        searchPage(companyId, "https://a.example/", 1),
        { companyId, url: "https://wagner.example/status", kind: "status", text: "All good" },
      ]);

    const dossier = await dossierOf(companyId, serviceId);

    expect(dossier.pages.map((p) => p.url)).toEqual([
      "https://wagner.example/status",
      "https://a.example/",
    ]);
  });

  test("search pages tied on score sort by URL, and at most three are taken", async () => {
    const serviceId = await createService();
    const companyId = await createCompany();
    await db
      .insert(companyPages)
      .values(["d", "b", "c", "a"].map((x) => searchPage(companyId, `https://${x}.example/`, 0.5)));

    const dossier = await dossierOf(companyId, serviceId);

    expect(dossier.pages.map((p) => p.url)).toEqual([
      "https://a.example/",
      "https://b.example/",
      "https://c.example/",
    ]);
  });

  test("a search page's excerpt is its snippet and its kind is search", async () => {
    const serviceId = await createService();
    const companyId = await createCompany();
    await db.insert(companyPages).values(searchPage(companyId, "https://dir.example/wagner", 0.8));

    const dossier = await dossierOf(companyId, serviceId);

    expect(dossier.pages).toEqual([
      {
        ref: "p1",
        url: "https://dir.example/wagner",
        kind: "search",
        excerpt: "Wagner Company has 120 employees.",
        fetchedAt: t.toISOString(),
      },
    ]);
  });
});

describe("buildDossier traits", () => {
  test("trait signals are always in the dossier", async () => {
    const serviceId = await createService();
    const companyId = await createCompany();
    const strong = (type: string, value: (i: number) => Record<string, string>) =>
      Array.from(
        { length: 30 },
        (_, i): Signal =>
          ({
            step: "dns",
            type,
            value: value(i),
            url: "https://wagner.example",
            strength: "strong",
            observedAt: minutesBefore(i),
          }) as Signal,
      );
    const traits = (["usesLlmApis", "aiSpend", "incidents"] as const).map(
      (trait, i): Signal => ({
        step: "research",
        type: "trait",
        value: { trait, answer: "yes", sources: ["https://news.example/wagner"] },
        url: "https://wagner.example",
        strength: "weak",
        observedAt: minutesBefore(1000 + i),
      }),
    );
    await storeSignals(companyId, [
      ...Array.from({ length: 40 }, (_, i) => jobPost(i)),
      ...strong("mx_provider", (i) => ({ provider: `mx-${i}` })),
      ...strong("txt_vendor", (i) => ({ vendor: `v-${i}` })),
      ...strong("dns_host", (i) => ({ provider: `d-${i}` })),
      ...strong("cdn", (i) => ({ provider: `c-${i}` })),
      ...strong("tls_issuer", (i) => ({ issuer: `t-${i}` })),
      ...traits,
    ]);

    const dossier = await dossierOf(companyId, serviceId);

    expect(dossier.signals).toHaveLength(150);
    const traitKeys = dossier.signals.filter((s) => s.type === "trait").map((s) => s.key);
    expect(traitKeys.sort()).toEqual(traits.map(signalKey).sort());
    expect(DossierSchema.safeParse(dossier).success).toBe(true);
  });
});

describe("buildDossier industries", () => {
  test("a fit's dossier carries the company's tags at enqueue", async () => {
    const serviceId = await createService();
    const companyId = await createCompany();
    await tagCompany(db, companyId, { label: "Logistics" }, 0.9);
    await tagCompany(db, companyId, { label: "Banking" }, 0.5);
    await tagCompany(db, companyId, { label: "Energy" }, 0.7);

    const dossier = await dossierOf(companyId, serviceId);

    expect(DossierSchema.safeParse(dossier).success).toBe(true);
    expect(dossier.company.industries).toEqual([
      { key: "logistics", label: "Logistics", score: expect.closeTo(0.9, 4) },
      { key: "energy", label: "Energy", score: expect.closeTo(0.7, 4) },
      { key: "banking", label: "Banking", score: expect.closeTo(0.5, 4) },
    ]);
  });
});
