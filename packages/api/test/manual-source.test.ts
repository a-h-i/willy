import { beforeEach, describe, expect, test } from "bun:test";
import {
  type Candidate,
  type CandidateFacts,
  DEFAULT_FILTERS,
  type SourceView,
} from "@willy/shared";
import { silentLogger } from "@willy/shared/log";
import { and, eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import {
  companies,
  companySources,
  jobs,
  leads,
  reevaluations,
  sourceRuns,
  sources,
} from "../src/db/schema";
import { enqueue } from "../src/jobs/queue";
import { addManualCompany } from "../src/sources/manual";
import { seedSources } from "../src/sources/seed";
import { sourceRunPayload } from "../src/sources/tenders";
import { createWorkerToken } from "../src/workers/tokens";
import {
  captureRefresh,
  claimFor,
  completeJob,
  heldTransaction,
  lockWaits,
  TEST_USER,
  testApp,
} from "./helpers";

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
const add = (domain: string, id = manualId) => send("POST", `/sources/${id}/companies`, { domain });

function cand(domain: string, facts: CandidateFacts = {}): Candidate {
  return {
    name: "Acme Tools",
    url: null,
    domain,
    sourceUrl: `https://list.example/${domain}`,
    facts,
    tenders: [],
  };
}

async function createListSource(filters = DEFAULT_FILTERS) {
  const [row] = await db
    .insert(sources)
    .values({
      kind: "list",
      name: LIST_NAME,
      config: {
        url: "https://list.example/list.md",
        format: "markdown",
        columns: { name: "Company", domain: "Domain" },
        extraColumns: [],
      },
      filters,
    })
    .returning();
  if (!row) throw new Error("list source not created");
  return row;
}

/** Runs the source with these candidates through the source_run applier at `LIST_RUN_AT`. */
async function runList(source: typeof sources.$inferSelect, candidates: Candidate[]) {
  const workerId = (await createWorkerToken(db, "w1")).id;
  await enqueue(db, "source_run", sourceRunPayload(source, LIST_RUN_AT), { now: LIST_RUN_AT });
  const [job] = await claimFor(db, workerId, ["net", "job:source_run"], 1, 60, {
    now: LIST_RUN_AT,
  });
  if (!job) throw new Error("source run not claimed");
  expect(await completeJob(db, job, { candidates }, { now: LIST_RUN_AT })).toBe("ok");
}

async function companyOf(domain: string) {
  const [row] = await db.select().from(companies).where(eq(companies.domain, domain));
  return row;
}

async function manualLinks() {
  return db.select().from(companySources).where(eq(companySources.sourceId, manualId));
}

beforeEach(async () => {
  let user: { id: string };
  ({ app, db, user } = await testApp({ now: () => NOW }));
  userId = user.id;
  await seedSources(db);
  const [manual] = await db.select().from(sources).where(eq(sources.kind, "manual"));
  if (!manual) throw new Error("no Manual source");
  manualId = manual.id;
});

describe("adding a company to the Manual source", () => {
  test("an add creates the company with its lead, link and enrichment", async () => {
    const res = await add("https://www.acme-tools.io/x");
    expect(res.status).toBe(201);
    const { companyId, runId } = (await res.json()) as { companyId: string; runId: string };

    const company = await companyOf(DOMAIN);
    expect(company).toMatchObject({ id: companyId, name: DOMAIN, sourceRunId: runId });
    expect((await manualLinks()).map((l) => l.companyId)).toEqual([companyId]);
    const [lead] = await db.select().from(leads).where(eq(leads.companyId, companyId));
    expect(lead?.status).toBe("new");
    const queued = await db
      .select({ key: jobs.idempotencyKey })
      .from(jobs)
      .where(eq(jobs.status, "queued"));
    expect(queued.map((j) => j.key).sort()).toEqual([
      `flow:enrich_dns:${DOMAIN}`,
      `flow:enrich_http:${DOMAIN}`,
    ]);
  });

  test("an add skips every intake filter", async () => {
    await db
      .update(sources)
      .set({ filters: { ...DEFAULT_FILTERS, maxTeamSize: 0, regionsInclude: ["Nowhere"] } })
      .where(eq(sources.id, manualId));
    expect((await add(DOMAIN)).status).toBe(201);
  });

  test("a known domain is refused with where and when it was found", async () => {
    await runList(await createListSource(), [cand(DOMAIN)]);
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
    expect(await manualLinks()).toEqual([]);
  });

  test("a known domain whose first source is deleted says only when", async () => {
    const list = await createListSource();
    await runList(list, [cand(DOMAIN)]);
    expect((await send("DELETE", `/sources/${list.id}`)).status).toBe(204);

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

  test("a domain another source dropped by its filters can be added", async () => {
    await runList(await createListSource({ ...DEFAULT_FILTERS, maxTeamSize: 10 }), [
      cand(DOMAIN, { teamSize: 500 }),
    ]);
    const [run] = await db.select().from(sourceRuns);
    expect(run?.dropReasons).toEqual({ team_too_large: 1 });

    expect((await add(DOMAIN)).status).toBe(201);
    const company = await companyOf(DOMAIN);
    expect((await manualLinks()).map((l) => l.companyId)).toEqual([company?.id ?? ""]);
  });

  test("a list run inserting the same domain mid-add refuses the add and leaves no Manual link", async () => {
    const list = await createListSource();
    const held = await heldTransaction(db, async (tx) => {
      const [run] = await tx
        .insert(sourceRuns)
        .values({ sourceId: list.id, jobId: null, startedAt: LIST_RUN_AT })
        .returning({ id: sourceRuns.id });
      await tx.insert(companies).values({
        domain: DOMAIN,
        name: "Acme Tools",
        firstSeenAt: LIST_RUN_AT,
        lastSeenAt: LIST_RUN_AT,
        sourceRunId: run?.id,
      });
    });

    const adding = addManualCompany(db, manualId, DOMAIN, userId, NOW, silentLogger);
    await lockWaits(db, 1, adding);
    held.release();
    await held.done;
    const result = await adding;

    if (typeof result === "string" || result.added) throw new Error("expected a refusal");
    expect(result.issue.code).toBe("exists");
    expect(result.issue.message).toBe(`Already found by ${LIST_NAME} on 2026-11-02.`);
    expect(await manualLinks()).toEqual([]);
    const company = await companyOf(DOMAIN);
    const marks = await db
      .select({ requested: reevaluations.requested })
      .from(reevaluations)
      .where(eq(reevaluations.companyId, company?.id ?? ""));
    expect(marks).toEqual([]);
    expect(company?.lastSeenAt).toEqual(LIST_RUN_AT);
    const [manualRun] = await db.select().from(sourceRuns).where(eq(sourceRuns.id, result.runId));
    expect(manualRun).toMatchObject({ created: 0, dropped: 1, dropReasons: { exists: 1 } });
  });

  test("two adds of one domain create one company and refuse the other", async () => {
    const results = await Promise.all([
      addManualCompany(db, manualId, DOMAIN, userId, NOW, silentLogger),
      addManualCompany(db, manualId, DOMAIN, userId, NOW, silentLogger),
    ]);
    const outcomes = results.map((r) =>
      typeof r === "string" ? r : r.added ? "added" : r.issue.code,
    );
    expect(outcomes.sort()).toEqual(["added", "exists"]);
    expect(await db.select().from(companies)).toHaveLength(1);
    expect(
      await db.select().from(sourceRuns).where(eq(sourceRuns.sourceId, manualId)),
    ).toHaveLength(2);
  });

  test("a source that is not manual refuses adds", async () => {
    const list = await createListSource();
    const refused = await add(DOMAIN, list.id);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: "not_manual" });
    expect((await add(DOMAIN, crypto.randomUUID())).status).toBe(404);
  });

  test("the Manual source lists its adds, newest first, with who and the outcome", async () => {
    await runList(await createListSource(), [cand("known-co.io")]);
    await send("PUT", "/settings/blocklist", { domains: ["blocked-co.io"] });
    for (const [domain, at] of [
      [DOMAIN, "2026-12-01T10:00:00.000Z"],
      ["known-co.io", "2026-12-01T10:01:00.000Z"],
      ["blocked-co.io", "2026-12-01T10:02:00.000Z"],
    ] as const) {
      await addManualCompany(db, manualId, domain, userId, new Date(at), silentLogger);
    }

    const all = (await (await send("GET", "/sources")).json()) as SourceView[];
    const manual = all.find((s) => s.kind === "manual");
    if (manual?.kind !== "manual") throw new Error("no Manual source view");
    expect(manual.recentAdds.map((a) => a.outcome)).toEqual(["blocklisted", "exists", "added"]);
    expect(manual.recentAdds.map((a) => a.domain)).toEqual([
      "blocked-co.io",
      "known-co.io",
      DOMAIN,
    ]);
    expect(manual.recentAdds.every((a) => a.by?.name === TEST_USER.name)).toBe(true);
    const added = await companyOf(DOMAIN);
    expect(manual.recentAdds.map((a) => a.companyId)).toEqual([null, null, added?.id ?? ""]);
  });

  test("an add publishes the sources topic", async () => {
    const refresh = captureRefresh();
    try {
      expect((await add(DOMAIN)).status).toBe(201);
      expect(refresh.messages.map((m) => m.subject)).toContain("refresh.sources");
    } finally {
      refresh.restore();
    }
  });
});

describe("the Manual run rows", () => {
  test("record who added which domain", async () => {
    await add(DOMAIN);
    const rows = await db
      .select()
      .from(sourceRuns)
      .where(and(eq(sourceRuns.sourceId, manualId), eq(sourceRuns.domain, DOMAIN)));
    expect(rows).toMatchObject([{ addedBy: userId, found: 1, created: 1, jobId: null }]);
  });
});
