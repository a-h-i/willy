import { beforeEach, describe, expect, test } from "bun:test";
import { anchorText, EMBED_MODEL, JOBS, modelId } from "@willy/shared";
import { silentLogger } from "@willy/shared/log";
import { and, asc, eq, sql } from "drizzle-orm";
import { lockCompany } from "../src/companies/lock";
import type { Db } from "../src/db/client";
import {
  companies,
  companyIndustries,
  industryAnchors,
  issues,
  jobs,
  leads,
  reevaluations,
  services,
  textEmbeddings,
} from "../src/db/schema";
import { putResult } from "../src/flows/results";
import {
  anchorKey,
  archiveAnchor,
  createAnchor,
  unarchiveAnchor,
  updateAnchor,
} from "../src/industry/anchors";
import { queueAllMissingEmbeds } from "../src/industry/embeds";
import { industryStep, matchIndustries } from "../src/industry/match";
import { leadIndustries } from "../src/industry/read";
import { STARTER_ANCHORS, seedAnchors } from "../src/industry/seed";
import { type IssueRecorder, issueRecorder } from "../src/issues/record";
import type { AfterCommit } from "../src/jobs/after-commit";
import { ensureLead } from "../src/leads/lifecycle";
import { sweepSettledFits } from "../src/qualify/sweep";
import { requestReevaluation } from "../src/reevaluation/mark";
import { PASS_STEPS, reevaluateCompany } from "../src/reevaluation/pass";
import { factsDone } from "./facts-done";
import {
  ACTIVATED_AT,
  captureLogs,
  captureRefresh,
  completeEmbeds,
  drainReevaluations,
  heldTransaction,
  lockWaits,
  resetDb,
  testDb,
  whileCompanyHeld,
} from "./helpers";

let db: Db;
let recorder: IssueRecorder;
const t = new Date("2026-12-03T10:00:00.000Z");
const at = (seconds: number) => new Date(t.getTime() + seconds * 1_000);
const MODEL = modelId(EMBED_MODEL);
const DIMS = 256;

/** A unit vector along axis `i`. */
const unit = (i: number) => Array.from({ length: DIMS }, (_, j) => (j === i ? 1 : 0));

/** A unit vector whose cosine with `unit(i)` is `c`, the rest along axis `j`. */
const near = (i: number, c: number, j = DIMS - 1) =>
  Array.from({ length: DIMS }, (_, k) => (k === i ? c : k === j ? Math.sqrt(1 - c * c) : 0));

/** The vectors the fake embedder returns; a text missing from it fails. */
let vectors: Map<string, number[]>;
const land = (now: Date) => completeEmbeds(db, (text) => vectors.get(text) ?? null, { now });

async function createCompany(domain: string) {
  const [row] = await db.insert(companies).values({ domain, name: domain }).returning();
  if (!row) throw new Error("company not created");
  await factsDone(db, row.id, t);
  await db.transaction((tx) => ensureLead(tx, row.id, t));
  return row;
}

/** Gives the company these Wikidata keywords (weight 1.0) and runs a merge pass at `now`. */
async function withKeywords(companyId: string, keywords: string[], now: Date) {
  await db.transaction(async (tx) => {
    await putResult(tx, companyId, "wikidata", { findings: [], keywords }, null, now);
    await requestReevaluation(tx, companyId, now, { merge: true });
  });
  await drainReevaluations(db, now, recorder);
}

/** Creates an anchor whose embedded text gets `vector` once it lands; returns its id. */
async function anchor(label: string, vector: number[], now = t): Promise<string> {
  const description = `${label} companies`;
  const out = await createAnchor(db, { label, description }, now);
  if ("error" in out) throw new Error(out.error);
  vectors.set(anchorText({ label, description }), vector);
  return out.anchor.id;
}

/** The company's tags as `key score` (2 dp), best first. */
async function tagsOf(companyId: string): Promise<string[]> {
  const rows = await db
    .select({ key: industryAnchors.key, score: companyIndustries.score })
    .from(companyIndustries)
    .innerJoin(industryAnchors, eq(industryAnchors.id, companyIndustries.anchorId))
    .where(eq(companyIndustries.companyId, companyId))
    .orderBy(sql`${companyIndustries.score} DESC`, asc(industryAnchors.key));
  return rows.map((r) => `${r.key} ${r.score.toFixed(2)}`);
}

async function markOf(companyId: string) {
  const [row] = await db.select().from(reevaluations).where(eq(reevaluations.companyId, companyId));
  return row;
}

const queuedEmbedTexts = async () =>
  (
    await db
      .select()
      .from(jobs)
      .where(and(eq(jobs.type, "embed_texts"), eq(jobs.status, "queued")))
  )
    .flatMap((j) => JOBS.embed_texts.payload.parse(j.payload).texts)
    .sort();

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
  recorder = issueRecorder(db, silentLogger, () => t);
  vectors = new Map();
});

describe("matching", () => {
  test("the top three anchors above the threshold become tags, ties by key", async () => {
    await anchor("Echo", near(0, 0.5));
    await anchor("Delta", near(0, 0.6));
    await anchor("Charlie", near(0, 0.6));
    await anchor("Bravo", near(0, 0.8));
    await anchor("Alpha", unit(0));
    vectors.set("freight", unit(0));
    const loman = await createCompany("loman.example");
    await withKeywords(loman.id, ["freight"], t);

    await land(at(1));
    await drainReevaluations(db, at(2), recorder);

    expect(await tagsOf(loman.id)).toEqual(["alpha 1.00", "bravo 0.80", "charlie 0.60"]);
  });

  test("an anchor below the threshold is no tag", async () => {
    await anchor("Logistics", near(0, 0.43));
    await anchor("Retail", near(0, 0.41));
    vectors.set("freight", unit(0));
    const loman = await createCompany("loman.example");
    await withKeywords(loman.id, ["freight"], t);

    await land(at(1));
    await drainReevaluations(db, at(2), recorder);

    expect(await tagsOf(loman.id)).toEqual(["logistics 0.43"]);
  });

  test("a company with logistics and e-commerce keywords keeps both", async () => {
    await anchor("Logistics", near(0, 0.7));
    await anchor("E-commerce", near(1, 0.65));
    await anchor("Healthcare", unit(2));
    vectors.set("freight forwarding", unit(0));
    vectors.set("online store", unit(1));
    const loman = await createCompany("loman.example");
    await withKeywords(loman.id, ["freight forwarding", "online store"], t);

    await land(at(1));
    await drainReevaluations(db, at(2), recorder);

    expect(await tagsOf(loman.id)).toEqual(["logistics 0.70", "e-commerce 0.65"]);
  });

  test("tags stay while a keyword or anchor vector is missing, including across a model change", async () => {
    const logistics = await anchor("Logistics", near(0, 0.7));
    await anchor("Retail", near(1, 0.9));
    vectors.set("freight", unit(0));
    vectors.set("shop", unit(1));
    const loman = await createCompany("loman.example");
    await withKeywords(loman.id, ["freight"], t);
    await land(at(1));
    await drainReevaluations(db, at(2), recorder);
    expect(await tagsOf(loman.id)).toEqual(["logistics 0.70"]);

    await withKeywords(loman.id, ["freight", "shop"], at(3));
    expect(await matchIndustries(db, loman.id)).toBe("pending");
    expect(await tagsOf(loman.id)).toEqual(["logistics 0.70"]);
    await land(at(4));
    await drainReevaluations(db, at(5), recorder);
    expect(await tagsOf(loman.id)).toEqual(["retail 0.90", "logistics 0.70"]);

    const edited = { label: "Logistics", description: "Moving goods" };
    await updateAnchor(db, logistics, edited, at(6));
    vectors.set(anchorText(edited), near(0, 0.3));
    await db.transaction((tx) => requestReevaluation(tx, loman.id, at(7), { merge: true }));
    await drainReevaluations(db, at(7), recorder);
    expect(await tagsOf(loman.id)).toEqual(["retail 0.90", "logistics 0.70"]);
    await land(at(7));
    await drainReevaluations(db, at(7), recorder);
    expect(await tagsOf(loman.id)).toEqual(["retail 0.90"]);

    await db.update(textEmbeddings).set({ model: "an-older-model:000000000000" });
    await db.transaction((tx) => requestReevaluation(tx, loman.id, at(8), { merge: true }));
    await drainReevaluations(db, at(8), recorder);
    expect(await matchIndustries(db, loman.id)).toBe("pending");
    expect(await tagsOf(loman.id)).toEqual(["retail 0.90"]);
  });

  test("a company whose only keyword failed to embed gets no tags and is not pending", async () => {
    const logistics = await anchor("Logistics", unit(0));
    const loman = await createCompany("loman.example");
    await db
      .insert(companyIndustries)
      .values({ companyId: loman.id, anchorId: logistics, score: 0.9 });
    await withKeywords(loman.id, ["freight"], t);

    await land(at(1));
    await drainReevaluations(db, at(2), recorder);

    const [row] = await db.select().from(textEmbeddings).where(eq(textEmbeddings.text, "freight"));
    expect(row).toMatchObject({ model: MODEL, embedding: null });
    expect(await matchIndustries(db, loman.id)).toEqual([]);
    expect(await tagsOf(loman.id)).toEqual([]);
  });

  test("an industry step that throws records an Issue and the pass still settles", async () => {
    const loman = await createCompany("loman.example");
    await db.transaction((tx) => requestReevaluation(tx, loman.id, t));
    const committed: AfterCommit[] = [];
    const faulty = {
      ...PASS_STEPS,
      industries: async () => {
        throw new Error("industry step broke");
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
      { kind: "merge_failed", detail: { companyId: loman.id, merge: "industries" }, count: 1 },
    ]);
    expect(await markOf(loman.id)).toMatchObject({ requested: 1, done: 1 });
  });

  test("a tag change does not bump merge_seq", async () => {
    const logistics = await anchor("Logistics", unit(0));
    vectors.set("freight", unit(0));
    const loman = await createCompany("loman.example");
    await withKeywords(loman.id, ["freight"], t);
    await land(at(1));
    await drainReevaluations(db, at(2), recorder);
    expect(await tagsOf(loman.id)).toEqual(["logistics 1.00"]);
    const [before] = await db.select().from(companies).where(eq(companies.id, loman.id));

    await archiveAnchor(db, logistics, at(3));
    await drainReevaluations(db, at(4), recorder);

    expect(await tagsOf(loman.id)).toEqual([]);
    const [after] = await db.select().from(companies).where(eq(companies.id, loman.id));
    expect(after?.mergeSeq).toBe(before?.mergeSeq ?? -1);
  });
});

describe("re-matching", () => {
  test("on start, seeded anchors without a vector are queued and their landing re-matches companies", async () => {
    STARTER_ANCHORS.forEach((a, i) => {
      vectors.set(anchorText(a), unit(i));
    });
    const logistics = STARTER_ANCHORS.findIndex((a) => a.key === "logistics");
    vectors.set("freight forwarding", unit(logistics));
    const loman = await createCompany("loman.example");
    await withKeywords(loman.id, ["freight forwarding"], t);
    await land(at(1));
    await drainReevaluations(db, at(2), recorder);
    expect(await tagsOf(loman.id)).toEqual([]);

    await seedAnchors(db, at(3));
    expect(await queueAllMissingEmbeds(db, at(3))).toBeGreaterThan(0);
    expect(await queuedEmbedTexts()).toEqual(STARTER_ANCHORS.map(anchorText).sort());
    await land(at(4));
    const mark = await markOf(loman.id);
    expect(mark && mark.requested > mark.done).toBe(true);
    await drainReevaluations(db, at(5), recorder);

    expect(await tagsOf(loman.id)).toEqual(["logistics 1.00"]);
  });

  test("an anchor with a 60-char label and a 300-char description queues its embed", async () => {
    const input = { label: "L".repeat(60), description: "d".repeat(300) };
    const out = await createAnchor(db, input, t);
    expect("anchor" in out).toBe(true);

    expect(await queuedEmbedTexts()).toEqual([anchorText(input)]);
    expect(anchorText(input)).toHaveLength(363);
    vectors.set(anchorText(input), unit(0));
    expect(await land(at(1))).toBe(1);
    const [row] = await db.select().from(textEmbeddings);
    expect(row).toMatchObject({ text: anchorText(input), failedAt: null });
  });

  test("an anchor edit marks exactly the companies whose set changed once its vector lands; the pass writes them and queues no fit; the company's next evidence does", async () => {
    await db.insert(services).values({
      slug: "any",
      name: "Any",
      pitch: "We help anyone.",
      priorityWeight: 1,
      active: true,
      activatedAt: ACTIVATED_AT,
      rules: [],
      llmThreshold: 0,
    });
    const logistics = await anchor("Logistics", unit(0));
    await anchor("Retail", unit(1));
    vectors.set("freight", unit(0));
    vectors.set("shop", unit(1));
    const loman = await createCompany("loman.example");
    const wagner = await createCompany("wagner.example");
    await withKeywords(loman.id, ["freight"], t);
    await withKeywords(wagner.id, ["shop"], t);
    await land(at(1));
    await drainReevaluations(db, at(2), recorder);
    expect(await tagsOf(loman.id)).toEqual(["logistics 1.00"]);
    expect(await tagsOf(wagner.id)).toEqual(["retail 1.00"]);
    await db.update(leads).set({ fitsCheckedAt: at(2) });
    const settled = { loman: await markOf(loman.id), wagner: await markOf(wagner.id) };

    const edited = { label: "Logistics", description: "Warehousing" };
    await updateAnchor(db, logistics, edited, at(3));
    vectors.set(anchorText(edited), near(0, 0.3));
    expect(await markOf(loman.id)).toEqual(settled.loman);
    await land(at(4));

    expect((await markOf(loman.id))?.requested).toBe((settled.loman?.requested ?? 0) + 1);
    expect(await markOf(wagner.id)).toEqual(settled.wagner);
    await drainReevaluations(db, at(5), recorder);
    expect(await tagsOf(loman.id)).toEqual([]);
    expect(await sweepSettledFits(db, at(6))).toBe(0);
    expect(await db.select().from(jobs).where(eq(jobs.type, "qualify_fit"))).toEqual([]);

    await db.transaction((tx) => requestReevaluation(tx, loman.id, at(7), { evidence: true }));
    await drainReevaluations(db, at(7), recorder);
    expect(await sweepSettledFits(db, at(8))).toBe(1);
  });

  test("archive and un-archive re-match at once", async () => {
    const logistics = await anchor("Logistics", unit(0));
    vectors.set("freight", unit(0));
    const loman = await createCompany("loman.example");
    await withKeywords(loman.id, ["freight"], t);
    await land(at(1));
    await drainReevaluations(db, at(2), recorder);
    expect(await tagsOf(loman.id)).toEqual(["logistics 1.00"]);
    const { logger, records } = captureLogs("info");

    await archiveAnchor(db, logistics, at(3), logger);
    const archived = await markOf(loman.id);
    expect(archived && archived.requested > archived.done).toBe(true);
    await drainReevaluations(db, at(4), recorder);
    expect(await tagsOf(loman.id)).toEqual([]);

    await unarchiveAnchor(db, logistics, at(5), logger);
    const unarchived = await markOf(loman.id);
    expect(unarchived && unarchived.requested > unarchived.done).toBe(true);
    await drainReevaluations(db, at(6), recorder);
    expect(await tagsOf(loman.id)).toEqual(["logistics 1.00"]);
    expect(records().filter((r) => r.msg === "industry re-match")).toEqual([
      expect.objectContaining({ marked: 1 }),
      expect.objectContaining({ marked: 1 }),
    ]);
  });

  test("an archived anchor's tags are not read while the company waits for its pass", async () => {
    const logistics = await anchor("Logistics", unit(0));
    vectors.set("freight", unit(0));
    const loman = await createCompany("loman.example");
    await withKeywords(loman.id, ["freight"], t);
    await land(at(1));
    await drainReevaluations(db, at(2), recorder);
    expect(await leadIndustries(db, loman.id)).toMatchObject([{ key: "logistics" }]);

    await archiveAnchor(db, logistics, at(3));

    expect(await tagsOf(loman.id)).toEqual(["logistics 1.00"]);
    expect(await leadIndustries(db, loman.id)).toEqual([]);
  });

  test("a re-match after a landing refreshes the settings' counts", async () => {
    await anchor("Logistics", unit(0));
    vectors.set("freight", unit(0));
    const loman = await createCompany("loman.example");
    await withKeywords(loman.id, ["freight"], t);
    const refresh = captureRefresh();
    try {
      await land(at(1));
      expect(refresh.messages.map((m) => m.subject)).toContain("refresh.settings");
    } finally {
      refresh.restore();
    }
  });

  test("an edit back to a text that already has a vector re-matches at once", async () => {
    const logistics = await anchor("Logistics", unit(0));
    vectors.set("freight", unit(0));
    const loman = await createCompany("loman.example");
    await withKeywords(loman.id, ["freight"], t);
    await land(at(1));
    await drainReevaluations(db, at(2), recorder);
    const edited = { label: "Logistics", description: "Warehousing" };
    await updateAnchor(db, logistics, edited, at(3));
    vectors.set(anchorText(edited), near(0, 0.3));
    await land(at(4));
    await drainReevaluations(db, at(5), recorder);
    expect(await tagsOf(loman.id)).toEqual([]);

    await updateAnchor(
      db,
      logistics,
      { label: "Logistics", description: "Logistics companies" },
      at(6),
    );

    expect(await queuedEmbedTexts()).toEqual([]);
    const mark = await markOf(loman.id);
    expect(mark && mark.requested > mark.done).toBe(true);
    await drainReevaluations(db, at(7), recorder);
    expect(await tagsOf(loman.id)).toEqual(["logistics 1.00"]);
  });

  test("an edit that keeps the text marks no company", async () => {
    const logistics = await anchor("Logistics", unit(0));
    vectors.set("freight", unit(0));
    const loman = await createCompany("loman.example");
    await withKeywords(loman.id, ["freight"], t);
    await land(at(1));
    await drainReevaluations(db, at(2), recorder);
    const settled = await markOf(loman.id);

    await updateAnchor(
      db,
      logistics,
      { label: "Logistics", description: "Logistics companies" },
      at(3),
    );

    expect(await markOf(loman.id)).toEqual(settled);
  });

  test("creating an anchor whose text already has a vector re-matches at once", async () => {
    const logistics = await anchor("Logistics", unit(0));
    vectors.set("freight", unit(0));
    const loman = await createCompany("loman.example");
    await withKeywords(loman.id, ["freight"], t);
    await land(at(1));
    await drainReevaluations(db, at(2), recorder);
    await archiveAnchor(db, logistics, at(3));
    await drainReevaluations(db, at(4), recorder);
    expect(await tagsOf(loman.id)).toEqual([]);

    const out = await createAnchor(
      db,
      { label: "Logistics", description: "Logistics companies" },
      at(5),
    );

    expect("anchor" in out && out.anchor.key).toBe("logistics-2");
    expect(await queuedEmbedTexts()).toEqual([]);
    await drainReevaluations(db, at(6), recorder);
    expect(await tagsOf(loman.id)).toEqual(["logistics-2 1.00"]);
  });
});

describe("keys and seeding", () => {
  test("a label with no Latin letters gets key industry-<n>; two equal labels get distinct keys", async () => {
    const created = async (label: string) => {
      const out = await createAnchor(db, { label, description: "d" }, t);
      if ("error" in out) throw new Error(out.error);
      return out.anchor.key;
    };
    expect(await created("Υγεία")).toBe("industry-1");
    expect(await created("الصحة")).toBe("industry-2");
    expect(await created("Café & Société")).toBe("cafe-societe");
    expect(await created("Café & Société")).toBe("cafe-societe-2");
    expect(await created("Healthcare")).toBe("healthcare");
    await db.delete(industryAnchors).where(eq(industryAnchors.key, "industry-1"));
    expect(await created("医疗")).toBe("industry-1");
    expect(await db.transaction((tx) => anchorKey(tx, "x".repeat(80)))).toBe("x".repeat(60));

    const both = await Promise.all([created("Logistics"), created("Logistics")]);
    expect(both.sort()).toEqual(["logistics", "logistics-2"]);
  });

  test("the starter anchors are seeded once and an edited one is not overwritten", async () => {
    await seedAnchors(db, t);
    await seedAnchors(db, t);
    const rows = await db.select().from(industryAnchors).orderBy(asc(industryAnchors.key));
    expect(rows).toHaveLength(20);
    expect(rows.map((r) => r.key)).toEqual(STARTER_ANCHORS.map((a) => a.key).sort());
    const logistics = rows.find((r) => r.key === "logistics");
    if (!logistics) throw new Error("no logistics anchor");

    await updateAnchor(db, logistics.id, { label: "Freight", description: "Moving goods" }, at(1));
    await seedAnchors(db, at(2));

    const [after] = await db
      .select()
      .from(industryAnchors)
      .where(eq(industryAnchors.id, logistics.id));
    expect(after).toMatchObject({
      key: "logistics",
      label: "Freight",
      description: "Moving goods",
    });
    expect(await db.select().from(industryAnchors)).toHaveLength(20);
  });
});

describe("locks", () => {
  /** Loman and Wagner with the keyword "freight", embedded against a Logistics anchor, passes settled; returns the anchor's id. */
  async function tagged() {
    const logistics = await anchor("Logistics", unit(0));
    vectors.set("freight", unit(0));
    const loman = await createCompany("loman.example");
    const wagner = await createCompany("wagner.example");
    await withKeywords(loman.id, ["freight"], t);
    await withKeywords(wagner.id, ["freight"], t);
    await land(at(1));
    return { logistics, loman, wagner };
  }

  const outstanding = async (companyId: string) => {
    const mark = await markOf(companyId);
    return mark !== undefined && mark.requested > mark.done;
  };

  test("an archive waits for a pass matching with the anchor, then marks the company that pass tagged", async () => {
    const { logistics, loman } = await tagged();
    await db.update(reevaluations).set({ done: sql`${reevaluations.requested}` });
    const pass = await heldTransaction(db, async (tx) => {
      await lockCompany(tx, loman.id);
      await industryStep(tx, loman.id, at(2));
    });

    const archiving = archiveAnchor(db, logistics, at(3));
    await lockWaits(db, 1, archiving);
    pass.release();
    await Promise.all([pass.done, archiving]);

    expect(await outstanding(loman.id)).toBe(true);
    await drainReevaluations(db, at(4), recorder);
    expect(await tagsOf(loman.id)).toEqual([]);
  });

  test("an edit back to an embedded text waits for a pass matching with the anchor, then marks the company", async () => {
    const { logistics, loman } = await tagged();
    const edited = { label: "Logistics", description: "Warehousing" };
    await updateAnchor(db, logistics, edited, at(2));
    vectors.set(anchorText(edited), near(0, 0.3));
    await land(at(3));
    await drainReevaluations(db, at(4), recorder);
    expect(await tagsOf(loman.id)).toEqual([]);
    const pass = await heldTransaction(db, async (tx) => {
      await lockCompany(tx, loman.id);
      await industryStep(tx, loman.id, at(5));
    });

    const reverting = updateAnchor(
      db,
      logistics,
      { label: "Logistics", description: "Logistics companies" },
      at(5),
    );
    await lockWaits(db, 1, reverting);
    pass.release();
    await Promise.all([pass.done, reverting]);

    expect(await outstanding(loman.id)).toBe(true);
    await drainReevaluations(db, at(6), recorder);
    expect(await tagsOf(loman.id)).toEqual(["logistics 1.00"]);
  });

  test("an archive and an anchor's landing mark a company another transaction holds without waiting", async () => {
    const { logistics, loman } = await tagged();
    await drainReevaluations(db, at(2), recorder);

    await whileCompanyHeld(db, loman.id, () => archiveAnchor(db, logistics, at(3)));
    expect(await outstanding(loman.id)).toBe(true);
    await drainReevaluations(db, at(4), recorder);

    await updateAnchor(db, logistics, { label: "Logistics", description: "Freight" }, at(5));
    vectors.set(anchorText({ label: "Logistics", description: "Freight" }), unit(0));
    await unarchiveAnchor(db, logistics, at(5));
    await drainReevaluations(db, at(5), recorder);
    await whileCompanyHeld(db, loman.id, () => land(at(6)));
    expect(await outstanding(loman.id)).toBe(true);
    await drainReevaluations(db, at(7), recorder);
    expect(await tagsOf(loman.id)).toEqual(["logistics 1.00"]);
  });

  test("an archive marks in domain order, so it never deadlocks with a run marking in that order", async () => {
    const { logistics, loman, wagner } = await tagged();
    await drainReevaluations(db, at(2), recorder);
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let lomanMarked = () => {};
    const marked = new Promise<void>((resolve) => {
      lomanMarked = resolve;
    });
    const run = db.transaction(async (tx) => {
      await requestReevaluation(tx, loman.id, at(3));
      lomanMarked();
      await gate;
      await requestReevaluation(tx, wagner.id, at(3));
    });
    await marked;

    const archiving = archiveAnchor(db, logistics, at(3));
    await lockWaits(db, 1, archiving);
    release();

    expect(await Promise.allSettled([run, archiving])).toMatchObject([
      { status: "fulfilled" },
      { status: "fulfilled" },
    ]);
    expect(await outstanding(loman.id)).toBe(true);
    expect(await outstanding(wagner.id)).toBe(true);
  });
});
