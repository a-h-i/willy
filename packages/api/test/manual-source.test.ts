import { beforeEach, describe, expect, test } from "bun:test";
import type { ManualBatchResult } from "@willy/shared";
import { eq } from "drizzle-orm";
import { addManualBatch, addManualCompany } from "../src/companies/manual";
import type { Db } from "../src/db/client";
import { companies, companySightings, jobs, leads, pipelines, runs } from "../src/db/schema";
import { seededPipelines, seedPipelines } from "../src/engine/seed";
import { PIPELINE_SEEDS } from "../src/pipelines/seeds";
import { captureRefresh, heldTransaction, lockWaits, testApp } from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];

const NOW = new Date("2026-12-01T10:00:00.000Z");
const LIST_RUN_AT = new Date("2026-11-02T08:30:00.000Z");
const LIST_NAME = "Hand-picked list";
const DOMAIN = "acme-tools.io";

let app: App;
let db: Db;
let userId: string;
let manualId: string;

const send = (method: string, path: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const add = (domain: string) => send("POST", "/manual/companies", { domain });

async function createListPipeline() {
  const [row] = await db.insert(pipelines).values({ name: LIST_NAME }).returning();
  if (!row) throw new Error("list pipeline not created");
  return row;
}

/** Records that the pipeline found these domains at `LIST_RUN_AT`. */
async function runList(pipeline: typeof pipelines.$inferSelect, domains: string[]) {
  for (const domain of domains) {
    const [company] = await db
      .insert(companies)
      .values({ domain, name: domain, firstSeenAt: LIST_RUN_AT, lastSeenAt: LIST_RUN_AT })
      .returning({ id: companies.id });
    await db.insert(companySightings).values({
      companyId: company?.id as string,
      pipelineId: pipeline.id,
      sourceUrl: `https://list.example/${domain}`,
      firstSeenAt: LIST_RUN_AT,
    });
  }
}

async function companyOf(domain: string) {
  const [row] = await db.select().from(companies).where(eq(companies.domain, domain));
  return row;
}

async function manualSightings() {
  return db.select().from(companySightings).where(eq(companySightings.pipelineId, manualId));
}

const manualRuns = () => db.select().from(runs).where(eq(runs.pipelineId, manualId));

beforeEach(async () => {
  let user: { id: string };
  ({ app, db, user } = await testApp({ now: () => NOW }));
  userId = user.id;
  await seedPipelines(
    db,
    PIPELINE_SEEDS.filter((seed) => seed.slug === "manual"),
  );
  const manual = (await seededPipelines(db)).manual;
  if (!manual) throw new Error("no Manual pipeline");
  manualId = manual;
});

describe("adding a company by hand", () => {
  test("an add creates the company with its lead, found by the Manual pipeline's run, and queues no job", async () => {
    const res = await add("https://www.acme-tools.io/x");
    expect(res.status).toBe(201);
    const { companyId, runId } = (await res.json()) as { companyId: string; runId: string };

    const company = await companyOf(DOMAIN);
    expect(company).toMatchObject({ id: companyId, name: DOMAIN });
    expect((await manualSightings()).map((s) => [s.companyId, s.sourceUrl])).toEqual([
      [companyId, `https://${DOMAIN}`],
    ]);
    expect((await manualRuns()).map((r) => [r.id, r.state])).toEqual([[runId, "done"]]);
    const [lead] = await db.select().from(leads).where(eq(leads.companyId, companyId));
    expect(lead?.status).toBe("new");
    expect(await db.select().from(jobs)).toEqual([]);
  });

  test("a known domain is refused with the pipeline that found it and when, and gets no Manual sighting", async () => {
    await runList(await createListPipeline(), [DOMAIN]);
    const known = await companyOf(DOMAIN);

    const res = await add(`https://${DOMAIN}/about`);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "refused",
      issues: [
        {
          path: ["domain"],
          code: "exists",
          companyId: known?.id,
          message: `Already found by ${LIST_NAME} on 2026-11-02.`,
        },
      ],
    });
    expect(await db.select().from(companies)).toHaveLength(1);
    expect(await manualSightings()).toEqual([]);
  });

  test("a known domain no pipeline found says only when", async () => {
    await db
      .insert(companies)
      .values({ domain: DOMAIN, name: DOMAIN, firstSeenAt: LIST_RUN_AT, lastSeenAt: LIST_RUN_AT });

    const res = await add(DOMAIN);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { issues: { message: string }[] };
    expect(body.issues[0]?.message).toBe("Already found on 2026-11-02.");
  });

  test("a blocklisted domain is refused", async () => {
    expect((await send("PUT", "/settings/blocklist", { domains: [DOMAIN] })).status).toBe(200);

    const res = await add(DOMAIN);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "refused",
      issues: [{ path: ["domain"], code: "blocklisted", message: "On your domain blocklist." }],
    });
    expect(await db.select().from(companies)).toEqual([]);
  });

  test("a pipeline inserting the same domain mid-add refuses the add and leaves no Manual sighting", async () => {
    const list = await createListPipeline();
    const held = await heldTransaction(db, async (tx) => {
      const [company] = await tx
        .insert(companies)
        .values({
          domain: DOMAIN,
          name: "Acme Tools",
          firstSeenAt: LIST_RUN_AT,
          lastSeenAt: LIST_RUN_AT,
        })
        .returning({ id: companies.id });
      await tx.insert(companySightings).values({
        companyId: company?.id as string,
        pipelineId: list.id,
        sourceUrl: `https://list.example/${DOMAIN}`,
        firstSeenAt: LIST_RUN_AT,
      });
    });

    const adding = addManualCompany(db, DOMAIN, userId, NOW);
    await lockWaits(db, 1, adding);
    held.release();
    await held.done;
    const result = await adding;

    if ("manualPipeline" in result || result.added) throw new Error("expected a refusal");
    expect(result.issue.code).toBe("exists");
    expect(result.issue.message).toBe(`Already found by ${LIST_NAME} on 2026-11-02.`);
    expect(await manualSightings()).toEqual([]);
    const company = await companyOf(DOMAIN);
    expect(company?.lastSeenAt).toEqual(LIST_RUN_AT);
    expect((await manualRuns()).map((r) => r.id)).toEqual([result.runId]);
  });

  test("two adds of one domain create one company and refuse the other", async () => {
    const results = await Promise.all([
      addManualCompany(db, DOMAIN, userId, NOW),
      addManualCompany(db, DOMAIN, userId, NOW),
    ]);
    const outcomes = results.map((r) =>
      "manualPipeline" in r ? r.manualPipeline : r.added ? "added" : r.issue.code,
    );
    expect(outcomes.sort()).toEqual(["added", "exists"]);
    expect(await db.select().from(companies)).toHaveLength(1);
    expect(await manualRuns()).toHaveLength(2);
  });

  test("an add refreshes the new lead's card", async () => {
    const refresh = captureRefresh();
    try {
      const res = await add(DOMAIN);
      expect(res.status).toBe(201);
      const { companyId } = (await res.json()) as { companyId: string };
      expect(refresh.messages.map((m) => m.subject)).toContain(`refresh.card.${companyId}`);
    } finally {
      refresh.restore();
    }
  });
});

const addMany = (entries: string[]) => send("POST", "/manual/companies/batch", { entries });

describe("adding many companies by hand at once", () => {
  test("a dry run flags known and blocked domains and adds nothing", async () => {
    const list = await createListPipeline();
    await runList(list, ["known-co.io"]);
    const known = await companyOf("known-co.io");
    await send("PUT", "/settings/blocklist", { domains: ["blocked-co.io"] });
    const before = (await manualSightings()).length;

    const res = await send("POST", "/manual/companies/batch", {
      entries: ["known-co.io", "blocked-co.io", "not a domain", "fresh-co.dev", "FRESH-co.dev"],
      dryRun: true,
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      results: [
        {
          input: "known-co.io",
          domain: "known-co.io",
          outcome: "exists",
          message: `Already found by ${LIST_NAME} on 2026-11-02.`,
          companyId: known?.id ?? "",
        },
        {
          input: "blocked-co.io",
          domain: "blocked-co.io",
          outcome: "blocklisted",
          message: "On your domain blocklist.",
          companyId: null,
        },
        {
          input: "not a domain",
          domain: null,
          outcome: "invalid",
          message: "Enter a domain, such as example.com.",
          companyId: null,
        },
        {
          input: "fresh-co.dev",
          domain: "fresh-co.dev",
          outcome: "addable",
          message: null,
          companyId: null,
        },
      ],
      duplicates: 1,
    });
    expect(await companyOf("fresh-co.dev")).toBeUndefined();
    expect((await manualSightings()).length).toBe(before);
  });

  test("each entry gets its own outcome and one bad entry never fails the rest", async () => {
    const list = await createListPipeline();
    await runList(list, ["known-co.io"]);
    const known = await companyOf("known-co.io");
    await send("PUT", "/settings/blocklist", { domains: ["blocked-co.io"] });

    const res = await addMany([
      "https://www.acme-tools.io/about",
      "known-co.io",
      "blocked-co.io",
      "not a domain",
      "ACME-TOOLS.io",
      "beta-co.dev",
    ]);
    expect(res.status).toBe(200);
    const body = (await res.json()) as ManualBatchResult;
    const acme = await companyOf(DOMAIN);
    const beta = await companyOf("beta-co.dev");
    expect(body).toEqual({
      results: [
        {
          input: "https://www.acme-tools.io/about",
          domain: DOMAIN,
          outcome: "added",
          message: null,
          companyId: acme?.id ?? "",
        },
        {
          input: "known-co.io",
          domain: "known-co.io",
          outcome: "exists",
          message: `Already found by ${LIST_NAME} on 2026-11-02.`,
          companyId: known?.id ?? "",
        },
        {
          input: "blocked-co.io",
          domain: "blocked-co.io",
          outcome: "blocklisted",
          message: "On your domain blocklist.",
          companyId: null,
        },
        {
          input: "not a domain",
          domain: null,
          outcome: "invalid",
          message: "Enter a domain, such as example.com.",
          companyId: null,
        },
        {
          input: "beta-co.dev",
          domain: "beta-co.dev",
          outcome: "added",
          message: null,
          companyId: beta?.id ?? "",
        },
      ],
      duplicates: 1,
    });
    expect((await manualSightings()).map((l) => l.companyId).sort()).toEqual(
      [acme?.id ?? "", beta?.id ?? ""].sort(),
    );
  });

  test("a batch is one run of the Manual pipeline, started by the person", async () => {
    expect((await addMany([DOMAIN, "beta-co.dev", "nope"])).status).toBe(200);

    expect((await manualRuns()).map((r) => r.trigger)).toMatchObject([{ kind: "click", userId }]);
  });

  test("a domain inserted by another writer mid-batch is reported as known", async () => {
    const held = await heldTransaction(db, async (tx) => {
      await tx.insert(companies).values({
        domain: DOMAIN,
        name: "Acme Tools",
        firstSeenAt: LIST_RUN_AT,
        lastSeenAt: LIST_RUN_AT,
      });
    });

    const adding = addManualBatch(db, [DOMAIN, "beta-co.dev"], userId, NOW);
    await lockWaits(db, 1, adding);
    held.release();
    await held.done;
    const result = await adding;

    if ("manualPipeline" in result) throw new Error("batch refused");
    expect(result.results.map((r) => [r.domain, r.outcome])).toEqual([
      [DOMAIN, "exists"],
      ["beta-co.dev", "added"],
    ]);
    const beta = await companyOf("beta-co.dev");
    expect((await manualSightings()).map((l) => l.companyId)).toEqual([beta?.id ?? ""]);
  });

  test("more than the cap is refused with an issue that says it, and nothing is added", async () => {
    const entries = Array.from({ length: 501 }, (_, i) => `co${i}.io`);
    const res = await addMany(entries);
    expect(res.status).toBe(400);
    const body = (await res.json()) as {
      error: string;
      issues: { path: string[]; message: string }[];
    };
    expect(body.error).toBe("invalid_request");
    expect(body.issues.map((i) => ({ path: i.path, message: i.message }))).toEqual([
      { path: ["entries"], message: "At most 500 domains at once; this list has 501." },
    ]);
    expect(await db.select().from(companies)).toEqual([]);
  });

  test("an entry over 2048 characters is refused with an issue under entries", async () => {
    const res = await addMany([DOMAIN, `https://acme.io/${"a".repeat(2048)}`]);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { issues: { path: (string | number)[]; message: string }[] };
    expect(body.issues.map((i) => ({ path: i.path, message: i.message }))).toEqual([
      { path: ["entries", 1], message: "Each entry is at most 2048 characters." },
    ]);
    expect(await db.select().from(companies)).toEqual([]);
  });

  test("a full batch of 500 is added", async () => {
    const entries = Array.from({ length: 500 }, (_, i) => `co${i}.io`);
    const res = await addMany(entries);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { results: { outcome: string }[] };
    expect(body.results.filter((r) => r.outcome === "added")).toHaveLength(500);
    expect(await db.select({ id: companies.id }).from(companies)).toHaveLength(500);
  });

  test("a batch refreshes each new lead's card", async () => {
    const refresh = captureRefresh();
    try {
      expect((await addMany([DOMAIN])).status).toBe(200);
      const acme = await companyOf(DOMAIN);
      expect(refresh.messages.map((m) => m.subject)).toContain(`refresh.card.${acme?.id}`);
    } finally {
      refresh.restore();
    }
  });
});

describe("the domain blocklist", () => {
  test("the blocklist is replaced, normalised and deduplicated", async () => {
    expect(await (await send("GET", "/settings/blocklist")).json()).toEqual({ domains: [] });
    const put = await send("PUT", "/settings/blocklist", {
      domains: [" Example.com ", "example.com", "foo.io"],
    });
    expect(await put.json()).toEqual({ domains: ["example.com", "foo.io"] });
    expect(await (await send("GET", "/settings/blocklist")).json()).toEqual({
      domains: ["example.com", "foo.io"],
    });
  });
});
