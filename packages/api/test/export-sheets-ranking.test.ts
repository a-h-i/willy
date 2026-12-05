import { beforeEach, describe, expect, test } from "bun:test";
import { type LeadCard, type LeadDetail, type Rule, ruleMissText, signalKey } from "@willy/shared";
import { and, eq, sql } from "drizzle-orm";
import type { Db } from "../src/db/client";
import {
  companies,
  companyResearch,
  leads,
  ruleResults,
  services,
  signals,
} from "../src/db/schema";
import { readExport } from "../src/export/read";
import { rankingSheets } from "../src/export/sheets-ranking";
import type { Cell, Sheet } from "../src/export/workbook";
import { ACTIVATED, insertFit, testApp } from "./helpers";
import { seedFit, seedOrdinaryLead, seedRules, seedService } from "./mcp-helpers";

const ORIGIN = "https://willy.test";

let setup: Awaited<ReturnType<typeof testApp>>;
let db: Db;
let appNow = new Date();

beforeEach(async () => {
  setup = await testApp({ now: () => appNow });
  db = setup.db;
});

type Row = Record<string, Cell>;

function rowsOf(sheets: Sheet[], name: string): Row[] {
  const sheet = sheets.find((s) => s.name === name);
  if (!sheet) throw new Error(`no sheet ${name}`);
  return sheet.rows.map(
    (r) => Object.fromEntries(sheet.columns.map((c, i) => [c.name, r[i] ?? null])) as Row,
  );
}

async function build(query = {}) {
  const snapshot = await readExport(db, query);
  appNow = new Date(snapshot.asOf);
  return { snapshot, sheets: rankingSheets(snapshot, ORIGIN) };
}

const topOf = async (slug: string) =>
  (await db.select({ id: services.id }).from(services).where(eq(services.slug, slug)))[0]?.id;

async function seedLeads() {
  const ids = [(await seedOrdinaryLead(db)).companyId, (await seedOrdinaryLead(db)).companyId];
  const [company] = await db
    .insert(companies)
    .values({ domain: "failing.example", name: "Failing Co" })
    .returning({ id: companies.id });
  const failing = company?.id as string;
  const solo = await seedService(db, "solo");
  await db.insert(leads).values({
    companyId: failing,
    status: "ready",
    statusAt: sql`now()`,
    score: 50,
    topServiceId: solo,
  });
  await seedRules(db, failing, solo, false);
  ids.push(failing);
  const fourth = (await seedOrdinaryLead(db)).companyId;
  await db
    .update(leads)
    .set({ topServiceId: await topOf("ord-2"), score: 40 })
    .where(eq(leads.companyId, fourth));
  ids.push(fourth);
  return { ids, failing, fourth };
}

describe("rankingSheets", () => {
  test("Leads and Fits carry the board's numbers", async () => {
    const { ids } = await seedLeads();
    const flaggedService = await seedService(db, "flagged");
    await seedRules(db, ids[0] as string, flaggedService, true);
    await insertFit(
      db,
      {
        companyId: ids[0] as string,
        serviceId: flaggedService,
        score: 80,
        rationale: [{ text: "Cites one signal.", citationKeys: ["tech:tech 20"] }],
      },
      { flagged: ["tech:tech 20"] },
    );
    const { snapshot, sheets } = await build();

    const board = (await (await setup.app.request("/leads/ready")).json()) as {
      items: LeadCard[];
    };
    const leadRows = rowsOf(sheets, "Leads");
    expect(leadRows.map((r) => r.lead_id)).toEqual(board.items.map((c) => c.companyId));
    for (const [i, card] of board.items.entries()) {
      const row = leadRows[i];
      expect(row?.rank).toBe(i + 1);
      expect(row?.score).toBe(card.score);
      expect(row?.top_service_slug).toBe(card.topService?.slug ?? null);
      expect(row?.top_fit_score).toBe(card.topService?.fitScore ?? null);
      expect(row?.lead_link).toBe(`${ORIGIN}/leads/${card.companyId}`);
    }

    const fitRows = rowsOf(sheets, "Fits");
    let checked = 0;
    for (const lead of snapshot.leads) {
      const res = await setup.app.request(`/leads/${lead.card.companyId}`);
      const page = (await res.json()) as LeadDetail;
      for (const fit of page.fits) {
        const row = fitRows.find(
          (r) => r.lead_id === lead.card.companyId && r.service_slug === fit.serviceSlug,
        );
        expect(row?.fit_score).toBe(fit.latest.score);
        expect(row?.adjusted_score).toBe(fit.latest.adjustedScore);
        expect(row?.rule_score).toBe(fit.latest.ruleScore);
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThan(0);
    expect(fitRows.some((r) => r.adjusted_score !== r.fit_score && r.fit_score !== null)).toBe(
      true,
    );
  });

  test("a rule-disqualified service is a Fits row with its reason", async () => {
    const { failing } = await seedLeads();
    await db
      .update(ruleResults)
      .set({ disqualified: true })
      .where(eq(ruleResults.companyId, failing));

    const { sheets } = await build();

    const rows = rowsOf(sheets, "Fits").filter((r) => r.lead_id === failing);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      service_slug: "solo",
      rules_passed: false,
      rule_disqualified: true,
      verdict: "disqualified by a rule",
      fit_id: null,
    });
  });

  test("a service gated out by its rules without a fit reads as below its threshold", async () => {
    const { failing } = await seedLeads();

    const { sheets } = await build();

    const row = rowsOf(sheets, "Fits").find((r) => r.lead_id === failing);
    expect(row?.verdict).toBe("rule score 10 below threshold 25");
  });

  test("rule misses read as the Lead page shows them", async () => {
    const { ids } = await seedLeads();
    const company = ids[0] as string;
    const serviceId = (await topOf("ord-4")) as string;
    await db
      .update(ruleResults)
      .set({
        misses: [
          {
            ruleId: "r1",
            label: "Uses Rails",
            points: 20,
            disqualify: false,
            reason: { kind: "none" },
          },
        ],
      })
      .where(and(eq(ruleResults.companyId, company), eq(ruleResults.serviceId, serviceId)));

    const { snapshot, sheets } = await build();

    const lead = snapshot.leads.find((l) => l.card.companyId === company);
    const miss = lead?.detail.evaluations.find((e) => e.serviceSlug === "ord-4")?.misses[0];
    expect(miss).toBeDefined();
    const rows = rowsOf(sheets, "Rules").filter(
      (r) => r.lead_id === company && r.matched === false,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      service_slug: "ord-4",
      rule_id: "r1",
      points: 20,
      detail: ruleMissText(miss as NonNullable<typeof miss>),
    });
  });

  test("a matched rank rule shows its factor on the Rules sheet", async () => {
    const { ids } = await seedLeads();
    const company = ids[0] as string;
    const serviceId = (await topOf("ord-4")) as string;
    await db
      .update(ruleResults)
      .set({
        matches: [
          {
            ruleId: "slow",
            label: "Slow buyer",
            points: null,
            disqualify: false,
            rank: 0.8,
            signalKeys: [],
            checked: [],
          },
        ],
      })
      .where(and(eq(ruleResults.companyId, company), eq(ruleResults.serviceId, serviceId)));

    const { sheets } = await build();

    const row = rowsOf(sheets, "Rules").find((r) => r.lead_id === company && r.rule_id === "slow");
    expect(row).toMatchObject({ matched: true, points: null, rank: 0.8 });
  });

  test("a fitted service shows the fit's rule result, not the live one", async () => {
    const { ids } = await seedLeads();
    const company = ids[0] as string;
    const slug = "drift";
    const serviceId = await seedService(db, slug);
    await seedRules(db, company, serviceId, true);
    const stored = {
      score: 30,
      passed: true,
      disqualified: false,
      matches: [
        {
          ruleId: "a",
          label: "Rule A",
          points: 30,
          disqualify: false,
          signalKeys: [],
          checked: [],
        },
      ],
      misses: [],
    };
    await insertFit(
      db,
      { companyId: company, serviceId, score: 80, ruleScore: 30 },
      { ruleResult: stored },
    );
    await db
      .update(ruleResults)
      .set({
        score: 5,
        passed: false,
        disqualified: true,
        matches: [],
        misses: [
          {
            ruleId: "b",
            label: "Rule B",
            points: null,
            disqualify: true,
            reason: { kind: "none" },
          },
        ],
      })
      .where(and(eq(ruleResults.companyId, company), eq(ruleResults.serviceId, serviceId)));

    const { sheets } = await build();

    const res = await setup.app.request(`/leads/${company}`);
    const page = (await res.json()) as LeadDetail;
    const fit = page.fits.find((f) => f.serviceSlug === slug);
    const shown = fit?.latest.rules;
    expect(shown?.score).toBe(30);
    expect(page.evaluations.find((e) => e.serviceSlug === slug)?.disqualified).toBe(true);
    const row = rowsOf(sheets, "Fits").find(
      (r) => r.lead_id === company && r.service_slug === slug,
    );
    expect(row).toMatchObject({
      rule_score: shown?.score,
      rule_threshold: shown?.threshold,
      rules_passed: shown?.passed,
      rule_disqualified: shown?.disqualified,
    });
    const rules = rowsOf(sheets, "Rules").filter(
      (r) => r.lead_id === company && r.service_slug === slug,
    );
    expect(rules.map((r) => r.rule_id)).toEqual(["a"]);
    expect(rules[0]).toMatchObject({ matched: true, points: 30 });
  });

  test("Offer lists every service once per rule with its state and terms", async () => {
    await seedLeads();
    const rules: Rule[] = [
      {
        id: "rails",
        label: "Uses Rails",
        kind: "signal",
        effect: { points: 20 },
        filter: "signal.type == 'tech'",
        test: { op: "atLeast", n: 2 },
      },
      {
        id: "big",
        label: "Big team",
        kind: "fact",
        effect: { disqualify: true },
        expr: "teamSize > 50",
      },
      {
        id: "slow",
        label: "Slow buyer",
        kind: "fact",
        effect: { rank: 0.8 },
        expr: "teamSize > 20",
      },
    ];
    await db.insert(services).values([
      {
        slug: "ruled",
        name: "Ruled",
        pitch: "p",
        rules,
        targetSignals: ["hiring devs", "uses Rails"],
        disqualifiers: ["agency"],
        ...ACTIVATED,
      },
      { slug: "off", name: "Off", pitch: "p", active: false, activatedAt: ACTIVATED.activatedAt },
      { slug: "never", name: "Never", pitch: "p", active: false },
    ]);

    const { sheets } = await build();

    const offer = rowsOf(sheets, "Offer");
    const slugs = new Set(offer.map((r) => r.service_slug));
    expect(slugs).toEqual(
      new Set(["ord-1", "ord-2", "ord-3", "ord-4", "ord-5", "solo", "ruled", "off", "never"]),
    );
    expect(offer.find((r) => r.service_slug === "off")?.state).toBe("deactivated");
    expect(offer.find((r) => r.service_slug === "never")?.state).toBe("unactivated");
    expect(offer.find((r) => r.service_slug === "ord-1")?.state).toBe("active");
    expect(offer.find((r) => r.service_slug === "never")?.rule_id).toBeNull();
    const ruled = offer.filter((r) => r.service_slug === "ruled");
    expect(ruled).toHaveLength(3);
    expect(ruled[0]).toMatchObject({
      rule_id: "rails",
      rule_kind: "signal",
      rule_expression: "signal.type == 'tech'",
      rule_test_op: "atLeast",
      rule_test_count: 2,
      rule_points: 20,
      rule_disqualifies: false,
      rule_rank: null,
    });
    expect(ruled[1]).toMatchObject({
      rule_id: "big",
      rule_kind: "fact",
      rule_expression: "teamSize > 50",
      rule_points: null,
      rule_disqualifies: true,
    });
    expect(ruled[2]).toMatchObject({
      rule_id: "slow",
      rule_points: null,
      rule_disqualifies: false,
      rule_rank: 0.8,
    });
    const terms = rowsOf(sheets, "Offer terms").filter((r) => r.service_slug === "ruled");
    expect(terms.map((r) => [r.term, r.text])).toEqual([
      ["target_signal", "hiring devs"],
      ["target_signal", "uses Rails"],
      ["disqualifier", "agency"],
    ]);
  });

  test("the services filter chooses leads but never narrows Fits or Offer", async () => {
    const { fourth } = await seedLeads();

    const { sheets } = await build({ services: ["ord-2"] });

    expect(rowsOf(sheets, "Leads").map((r) => r.lead_id)).toEqual([fourth]);
    const fits = rowsOf(sheets, "Fits");
    expect(new Set(fits.map((r) => r.lead_id))).toEqual(new Set([fourth]));
    expect(fits.map((r) => r.service_slug)).toEqual(
      expect.arrayContaining(["ord-1", "ord-2", "ord-3"]),
    );
    expect(new Set(rowsOf(sheets, "Offer").map((r) => r.service_slug)).size).toBe(6);
  });

  test("every Evidence row points at a cited signal or page", async () => {
    const { ids } = await seedLeads();
    const first = ids[0] as string;
    const [company] = await db
      .select({ domain: companies.domain })
      .from(companies)
      .where(eq(companies.id, first));
    const pageUrl = `https://${company?.domain}/page-0`;
    await seedFit(db, first, await seedService(db, "paged"), 70, [`page:${pageUrl}`]);

    const { snapshot, sheets } = await build();

    const evidence = rowsOf(sheets, "Evidence");
    expect(evidence.length).toBeGreaterThan(0);
    const cited = evidence.filter((r) => r.citation !== null);
    expect(cited.length).toBeGreaterThan(0);
    expect(evidence.some((r) => r.citation === null && r.url === null)).toBe(true);
    for (const row of cited) {
      const lead = snapshot.leads.find((l) => l.card.companyId === row.lead_id);
      if (row.citation === "signal") {
        const keys = lead?.detail.company.signals.flatMap((g) => g.signals.map(signalKey));
        expect(keys).toContain(row.signal_key as string);
      } else {
        expect(lead?.detail.company.pages.map((p) => p.url)).toContain(row.url as string);
      }
    }
    expect(cited.some((r) => r.citation === "page")).toBe(true);
  });

  test("the export has Research and Traits sheets with escaped cells", async () => {
    const { ids } = await seedLeads();
    const first = ids[0] as string;
    const url = "https://news.example/a";
    const brief = '=HYPERLINK("x")';
    await db.insert(companyResearch).values({
      companyId: first,
      status: "done",
      provider: "openai",
      model: "deepseek-flash",
      brief,
      sources: [{ n: 1, url, title: "A", citedText: "Raised." }],
      createdAt: new Date("2026-12-01T00:00:00Z"),
      finishedAt: new Date("2026-12-01T00:00:00Z"),
    });
    await db.insert(signals).values({
      companyId: first,
      step: "research",
      type: "trait",
      value: { trait: "usesLlmApis", answer: "yes", sources: [url] },
      url,
      strength: "medium",
      observedAt: new Date("2026-12-01T00:00:00Z"),
      key: "trait:usesLlmApis",
      evidence: "uses an API",
    });
    await seedFit(db, first, await seedService(db, "webby"), 70, ["web:abc"]);

    const { sheets } = await build();

    expect(rowsOf(sheets, "Research")).toEqual([
      expect.objectContaining({
        lead_id: first,
        model: "deepseek-flash",
        brief,
        source_count: 1,
      }),
    ]);
    expect(rowsOf(sheets, "Traits")).toEqual([
      expect.objectContaining({
        lead_id: first,
        trait: "usesLlmApis",
        value: "yes",
        reason: "uses an API",
        sources: url,
      }),
    ]);
    const web = rowsOf(sheets, "Evidence").filter((r) => r.citation === "web");
    expect(web[0]).toMatchObject({ url: "https://news.example/abc", excerpt: "cited web text" });
  });
});
