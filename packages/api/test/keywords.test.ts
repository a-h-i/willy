import { beforeEach, describe, expect, test } from "bun:test";
import { type TenderRecord, tenderSignal } from "@willy/shared";
import { silentLogger } from "@willy/shared/log";
import { asc, eq, sql } from "drizzle-orm";
import { lockCompany } from "../src/companies/lock";
import type { Db } from "../src/db/client";
import {
  companies,
  companyKeywords,
  companySources,
  issues,
  reevaluations,
  sources,
} from "../src/db/schema";
import { putResult } from "../src/flows/results";
import { writeSignals } from "../src/flows/signals";
import { mergeKeywords } from "../src/industry/keywords";
import { type IssueRecorder, issueRecorder } from "../src/issues/record";
import type { AfterCommit } from "../src/jobs/after-commit";
import { ensureLead } from "../src/leads/lifecycle";
import { requestReevaluation } from "../src/reevaluation/mark";
import { PASS_STEPS, reevaluateCompany } from "../src/reevaluation/pass";
import { drainReevaluations, resetDb, testDb } from "./helpers";

let db: Db;
let recorder: IssueRecorder;
const t = new Date("2026-12-03T10:00:00.000Z");
const at = (seconds: number) => new Date(t.getTime() + seconds * 1_000);
const JOB = "00000000-0000-4000-8000-000000000042";

async function createCompany(domain = "loman.example") {
  const [row] = await db.insert(companies).values({ domain, name: domain }).returning();
  if (!row) throw new Error("company not created");
  await db.transaction((tx) => ensureLead(tx, row.id, t));
  return row;
}

const put = (companyId: string, node: "site" | "wikidata" | "pages", data: unknown) =>
  db.transaction((tx) => putResult(tx, companyId, node, data, null, t));

const industry = (phrase: string) => ({
  kind: "industry",
  value: { phrase },
  sources: [{ url: "https://loman.example/about", quote: `we work in ${phrase}` }],
  jobId: JOB,
});

function tender(noticeId: string, over: Partial<TenderRecord> = {}): TenderRecord {
  return {
    source: "ted",
    noticeId,
    role: "buyer",
    title: `Notice ${noticeId}`,
    buyer: "Boston Transit",
    url: `https://ted.europa.eu/notice/${noticeId}`,
    publishedAt: t.toISOString(),
    cpv: [],
    matchedBy: "code",
    noticeType: "tender",
    ...over,
  };
}

const storeTenders = (companyId: string, records: TenderRecord[]) =>
  db.transaction((tx) => writeSignals(tx, companyId, "tenders", records.map(tenderSignal), null));

async function linkSource(companyId: string, tags: string[]) {
  const [source] = await db
    .insert(sources)
    .values({
      kind: "yc",
      name: `yc-${companyId}`,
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
    facts: { tags },
    sourceUrl: "https://yc.example/loman",
  });
}

const keywordsOf = (companyId: string) =>
  db
    .select({
      origin: companyKeywords.origin,
      text: companyKeywords.text,
      weight: companyKeywords.weight,
    })
    .from(companyKeywords)
    .where(eq(companyKeywords.companyId, companyId))
    .orderBy(asc(companyKeywords.origin), asc(companyKeywords.text));

/** Marks the company for a merge and runs the pass. */
async function mergePass(companyId: string, now: Date) {
  await db.transaction((tx) => requestReevaluation(tx, companyId, now, { merge: true }));
  await drainReevaluations(db, now, recorder);
}

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
  recorder = issueRecorder(db, silentLogger, () => t);
});

describe("company keywords", () => {
  test("the pass builds keywords from every origin with their weights, at most 30", async () => {
    const loman = await createCompany();
    const site = Array.from({ length: 30 }, (_, i) => `site ${String(i).padStart(2, "0")}`);
    await put(loman.id, "site", { findings: [], feeds: [], keywords: site });
    await put(loman.id, "wikidata", { findings: [], keywords: ["logistics", "Logistics", "x"] });
    await put(loman.id, "pages", {
      findings: [
        industry("freight forwarding"),
        {
          kind: "founded",
          value: { year: 1949 },
          sources: [{ url: "https://loman.example/about", quote: "founded in 1949 by Willy" }],
          jobId: JOB,
        },
      ],
    });
    await storeTenders(loman.id, [tender("1", { activity: "gen-pub" })]);
    await linkSource(loman.id, ["Logistics", "B2B"]);

    await mergePass(loman.id, at(1));

    const rows = await keywordsOf(loman.id);
    expect(rows).toHaveLength(30);
    expect(rows.filter((r) => r.origin !== "site_meta")).toEqual([
      { origin: "facts_model", text: "freight forwarding", weight: 1 },
      { origin: "tender", text: "General public services", weight: 0.8 },
      { origin: "wikidata", text: "logistics", weight: 1 },
    ]);
    expect(rows.filter((r) => r.origin === "site_meta")).toEqual(
      site.slice(0, 27).map((text) => ({ origin: "site_meta", text, weight: 0.7 })),
    );

    await db.delete(companyKeywords);
    await put(loman.id, "site", { findings: [], feeds: [], keywords: ["haulage"] });
    await mergePass(loman.id, at(2));

    expect((await keywordsOf(loman.id)).map((r) => [r.origin, r.text, r.weight])).toEqual([
      ["facts_model", "freight forwarding", 1],
      ["site_meta", "haulage", 0.7],
      ["source_tag", "B2B", 0.6],
      ["source_tag", "Logistics", 0.6],
      ["tender", "General public services", 0.8],
      ["wikidata", "logistics", 1],
    ]);
  });

  test("a tender keyword is the BT-10 label, else the CPV labels", async () => {
    const loman = await createCompany();
    await storeTenders(loman.id, [
      tender("1", { activity: "health", cpv: ["72267100"] }),
      tender("2", { cpv: ["72267100", "48800000", "45000000"] }),
      tender("3", { activity: "unknown-code", cpv: ["72415000"] }),
    ]);

    await mergePass(loman.id, at(1));

    expect((await keywordsOf(loman.id)).map((r) => r.text)).toEqual([
      "Health",
      "Information systems and servers",
      "Software maintenance and repair services",
      "World wide web (www) site operation host services",
    ]);
  });

  test("a winner's tender keyword is the CPV label of what it won, never its buyer's activity", async () => {
    const loman = await createCompany();
    await storeTenders(loman.id, [
      tender("1", { role: "winner", noticeType: "award", activity: "health", cpv: ["72267100"] }),
    ]);

    await mergePass(loman.id, at(1));

    expect((await keywordsOf(loman.id)).map((r) => [r.origin, r.text])).toEqual([
      ["tender", "Software maintenance and repair services"],
    ]);
  });

  test("a pass with unchanged inputs leaves the keywords", async () => {
    const loman = await createCompany();
    await put(loman.id, "site", { findings: [], feeds: [], keywords: ["haulage", "freight"] });
    await mergePass(loman.id, at(1));
    const rowVersions = () =>
      db.execute<{ xmin: string }>(
        sql`SELECT xmin::text AS xmin FROM ${companyKeywords} ORDER BY ${companyKeywords.text}`,
      );
    const before = await rowVersions();

    const changed = await db.transaction(async (tx) => {
      await lockCompany(tx, loman.id);
      return mergeKeywords(tx, loman.id, at(2));
    });
    await mergePass(loman.id, at(3));

    expect(changed).toBe(false);
    expect(before).toHaveLength(2);
    expect(await rowVersions()).toEqual(before);
  });

  test("the keywords merge moves neither merge_seq nor last_enriched_at", async () => {
    const loman = await createCompany();
    await put(loman.id, "wikidata", { findings: [], keywords: ["logistics"] });
    await db
      .update(companies)
      .set({ mergeSeq: 4, lastEnrichedAt: at(-60) })
      .where(eq(companies.id, loman.id));

    const changed = await db.transaction(async (tx) => {
      await lockCompany(tx, loman.id);
      return mergeKeywords(tx, loman.id, at(1));
    });

    expect(changed).toBe(true);
    const [row] = await db.select().from(companies).where(eq(companies.id, loman.id));
    expect(row).toMatchObject({ mergeSeq: 4, lastEnrichedAt: at(-60) });
    expect(await keywordsOf(loman.id)).toHaveLength(1);
  });

  test("a keywords merge that throws records an Issue and the pass still settles", async () => {
    const loman = await createCompany();
    await put(loman.id, "wikidata", { findings: [], keywords: ["logistics"] });
    await db.transaction((tx) => requestReevaluation(tx, loman.id, t, { merge: true }));
    const committed: AfterCommit[] = [];
    const faulty = {
      ...PASS_STEPS,
      keywords: async () => {
        throw new Error("keywords merge broke");
      },
    };

    await db.transaction(async (tx) => {
      await lockCompany(tx, loman.id);
      await reevaluateCompany(
        tx,
        loman.id,
        at(1),
        { logger: silentLogger, issues: recorder, afterCommit: (work) => committed.push(work) },
        faulty,
      );
    });
    for (const work of committed) await work(db);

    expect(await db.select().from(issues)).toMatchObject([
      { kind: "merge_failed", detail: { domain: "loman.example", merge: "keywords" }, count: 1 },
    ]);
    expect(await keywordsOf(loman.id)).toEqual([]);
    const [mark] = await db
      .select()
      .from(reevaluations)
      .where(eq(reevaluations.companyId, loman.id));
    expect(mark).toMatchObject({ requested: 1, done: 1 });
  });
});
