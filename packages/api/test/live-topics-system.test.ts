import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { DEFAULT_FILTERS } from "@willy/shared";
import { silentLogger } from "@willy/shared/log";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { companies, companySources, jobs, services, sources } from "../src/db/schema";
import { issueRecorder } from "../src/issues/record";
import { resolveIssue } from "../src/issues/routes";
import { sweepIssues } from "../src/issues/sweep";
import {
  claimLeases,
  complete,
  enqueue,
  enqueueOnce,
  extendLeases,
  fail,
  reapExpired,
  release,
} from "../src/jobs/queue";
import { createProfile, deleteProfile, editProfile } from "../src/offer/profiles";
import { setWhoWeAre } from "../src/offer/who-we-are";
import {
  deleteService,
  importServices,
  insertService,
  patchService,
  setServiceActive,
} from "../src/services/repo";
import { seedStarterRules } from "../src/services/seed";
import {
  bumpRankEpoch,
  putLeadSettings,
  putLlmSettings,
  putRankingWeights,
  retargetFactsSteps,
} from "../src/settings/repo";
import { createListSource, deleteSource, runSourceNow, updateSource } from "../src/sources/repo";
import { seedSources } from "../src/sources/seed";
import { beatSession, closeSession, sweepWorkerSessions } from "../src/workers/sessions";
import { createWorkerToken, revokeWorker } from "../src/workers/tokens";
import {
  captureRefresh,
  claimFor,
  completeJob,
  resetDb,
  sessionFor,
  testApp,
  testDb,
  webActor,
} from "./helpers";

let db: Db;
let refresh: ReturnType<typeof captureRefresh>;
let workerId: string;
let t: Date;

const at = () => ({ now: t });
const subjects = () => refresh.messages.map((m) => m.subject).sort();

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
  t = new Date("2026-12-01T10:00:00Z");
  workerId = (await createWorkerToken(db, "w1")).id;
  refresh = captureRefresh();
});

afterEach(() => refresh.restore());

async function company() {
  const [row] = await db
    .insert(companies)
    .values({ domain: `salesman-${crypto.randomUUID()}.example`, name: "Loman & Sons" })
    .returning({ id: companies.id });
  return row?.id as string;
}

const queuedFor = (companyId: string) =>
  enqueue(db, "ping", { message: "hi" }, { ...at(), flow: { node: "wikidata", companyId } });

async function leased(companyId?: string) {
  if (companyId) await queuedFor(companyId);
  else await enqueue(db, "ping", { message: "hi" }, at());
  const [job] = await claimFor(db, workerId, ["job:ping"], 1, 60, at());
  if (!job) throw new Error("expected a claimable job");
  refresh.messages.length = 0;
  return job;
}

const LIST_CONFIG = {
  url: "https://example.com/list.md",
  format: "markdown",
  columns: { name: "Company", domain: "Domain" },
  extraColumns: [],
};
const JOB_TOPICS = ["refresh.pipelines", "refresh.queue", "refresh.workers"];

describe("jobs", () => {
  test("enqueueing publishes queue, pipelines, workers and the job's lead", async () => {
    const id = await company();
    await queuedFor(id);
    expect(subjects()).toEqual([...JOB_TOPICS, `refresh.lead.${id}`].sort());
  });

  test("an enqueueOnce that created the job publishes, one that found it queued does not", async () => {
    const opts = { ...at(), idempotencyKey: "k" };
    expect(await enqueueOnce(db, "ping", { message: "a" }, opts)).toBe(true);
    expect(subjects()).toEqual(JOB_TOPICS);
    refresh.messages.length = 0;
    expect(await enqueueOnce(db, "ping", { message: "a" }, opts)).toBe(false);
    expect(subjects()).toEqual([]);
  });

  test("completing a job publishes queue, pipelines, workers and its lead", async () => {
    const id = await company();
    const job = await leased(id);
    expect(
      await complete(
        db,
        job.id,
        job.leaseToken,
        { echoed: "hi", at: t.toISOString() },
        async () => {},
        at(),
      ),
    ).toBe("ok");
    expect(subjects()).toEqual([...JOB_TOPICS, `refresh.lead.${id}`].sort());
  });

  test("failing a job publishes its topics and lead", async () => {
    const id = await company();
    const job = await leased(id);
    await fail(db, job.id, job.leaseToken, "boom", at());
    expect(subjects()).toEqual([...JOB_TOPICS, `refresh.lead.${id}`].sort());
  });

  test("releasing a job publishes its topics and lead", async () => {
    const id = await company();
    const job = await leased(id);
    await release(db, job.id, job.leaseToken, "prompt_changed_in_lease", at());
    expect(subjects()).toEqual([...JOB_TOPICS, `refresh.lead.${id}`].sort());
  });

  test("reaping an expired lease publishes its topics and lead", async () => {
    const id = await company();
    await leased(id);
    t = new Date(t.getTime() + 3600_000);
    await reapExpired(db, at());
    expect(subjects()).toEqual([...JOB_TOPICS, `refresh.lead.${id}`].sort());
  });

  test("losing a lease publishes nothing", async () => {
    const job = await leased();
    await fail(db, job.id, crypto.randomUUID(), "boom", at());
    await release(db, job.id, crypto.randomUUID(), "why", at());
    expect(await reapExpired(db, at())).toEqual([]);
    expect(subjects()).toEqual([]);
  });

  test("a claim and a lease extension publish nothing", async () => {
    await enqueue(db, "ping", { message: "hi" }, at());
    refresh.messages.length = 0;
    const session = await sessionFor(db, workerId, ["job:ping"], at());
    refresh.messages.length = 0;
    await claimLeases(db, session, ["job:ping"], [], 1, 60, at());
    await extendLeases(db, session.id, 60, t);
    expect(subjects()).toEqual([]);
  });

  test("retargeting facts steps publishes queue", async () => {
    await db.insert(jobs).values({
      type: "llm_extract",
      payload: { model: { provider: "ollama", model: "old" } },
      requires: ["job:llm_extract", "llm:ollama:old"],
      status: "queued",
      maxAttempts: 3,
      flowNode: "pages",
      runAfter: t,
      updatedAt: t,
    });
    await retargetFactsSteps(db, t);
    expect(subjects()).toEqual(["refresh.queue"]);
  });
});

describe("workers", () => {
  test("opening a session, a heartbeat and closing it publish workers", async () => {
    const session = await sessionFor(db, workerId, ["job:ping"], at());
    expect(subjects()).toEqual(["refresh.workers"]);
    refresh.messages.length = 0;
    const live = { ...session, workerId, instance: "i", capabilities: [] };
    await beatSession(db, live, { now: t, leaseSeconds: 60 });
    expect(subjects()).toEqual(["refresh.workers"]);
    refresh.messages.length = 0;
    await closeSession(db, workerId, session.id, t);
    expect(subjects()).toEqual(["refresh.workers"]);
  });

  test("creating a token, revoking it and sweeping sessions publish workers", async () => {
    refresh.messages.length = 0;
    await createWorkerToken(db, "w2");
    expect(subjects()).toEqual(["refresh.workers"]);
    await sessionFor(db, workerId, ["job:ping"], at());
    refresh.messages.length = 0;
    await revokeWorker(db, workerId, t);
    expect(subjects()).toEqual(["refresh.workers"]);
    refresh.messages.length = 0;
    await db.transaction((tx) => sweepWorkerSessions(tx, new Date(t.getTime() + 3 * 86_400_000)));
    expect(subjects()).toEqual(["refresh.workers"]);
  });
});

describe("issues", () => {
  const record = () =>
    issueRecorder(db, silentLogger, () => t).record({
      level: "error",
      source: "api",
      kind: "k",
      message: "boom",
    });

  test("recording an Issue publishes issues", async () => {
    await record();
    expect(subjects()).toEqual(["refresh.issues"]);
  });

  test("resolving and sweeping Issues publish issues", async () => {
    await record();
    const id = (await db.query.issues.findFirst())?.id as string;
    refresh.messages.length = 0;
    expect(await resolveIssue(db, id, t)).toBe(true);
    expect(subjects()).toEqual(["refresh.issues"]);
    refresh.messages.length = 0;
    await sweepIssues(db, new Date(t.getTime() + 60 * 86_400_000));
    expect(subjects()).toEqual(["refresh.issues"]);
  });
});

describe("sources", () => {
  async function listSource() {
    const view = await createListSource(db, {
      name: "List",
      config: LIST_CONFIG,
      filters: DEFAULT_FILTERS,
    } as never);
    refresh.messages.length = 0;
    return view;
  }

  test("creating, updating and running a source publish sources and queue", async () => {
    const view = await createListSource(db, {
      name: "List",
      config: LIST_CONFIG,
      filters: DEFAULT_FILTERS,
    } as never);
    expect(subjects()).toEqual(["refresh.queue", "refresh.sources"]);
    refresh.messages.length = 0;
    await updateSource(db, view.id, { enabled: false }, t);
    expect(subjects()).toEqual(["refresh.queue", "refresh.sources"]);
    refresh.messages.length = 0;
    await runSourceNow(db, view.id, t);
    expect(subjects()).toEqual([...JOB_TOPICS, "refresh.sources"].sort());
  });

  test("deleting a source publishes the cards and leads of the companies it linked", async () => {
    const view = await listSource();
    const id = await company();
    await db.insert(companySources).values({
      companyId: id,
      sourceId: view.id,
      facts: {},
      sourceUrl: "https://list.example",
    });
    await deleteSource(db, view.id);
    expect(subjects()).toEqual(
      ["refresh.queue", "refresh.sources", `refresh.card.${id}`, `refresh.lead.${id}`].sort(),
    );
  });

  test("a source run's completion publishes sources", async () => {
    const [source] = await db
      .insert(sources)
      .values({ kind: "yc", name: "yc", config: {}, filters: DEFAULT_FILTERS })
      .returning({ id: sources.id });
    await enqueue(db, "source_run", { sourceId: source?.id, kind: "yc", config: {} }, at());
    const [job] = await claimFor(db, workerId, ["net", "job:source_run"], 1, 60, at());
    refresh.messages.length = 0;
    await completeJob(db, job as NonNullable<typeof job>, { candidates: [] }, { now: t });
    expect(subjects()).toContain("refresh.sources");
    expect(
      await db
        .select()
        .from(sources)
        .where(eq(sources.id, source?.id as string)),
    ).toHaveLength(1);
  });
});

describe("settings", () => {
  test("saving LLM, ranking, lead settings and the rank epoch publish settings", async () => {
    await putLlmSettings(db, { facts: { provider: "ollama", model: "gemma3:27b" } });
    expect(subjects()).toEqual(["refresh.settings"]);
    refresh.messages.length = 0;
    await putRankingWeights(db, {} as never);
    expect(subjects()).toEqual(["refresh.settings"]);
    refresh.messages.length = 0;
    await putLeadSettings(db, { postSearch: true });
    expect(subjects()).toEqual(["refresh.settings"]);
    refresh.messages.length = 0;
    await bumpRankEpoch(db, t);
    expect(subjects()).toEqual(["refresh.settings"]);
  });

  test("a service insert and Who we are publish settings", async () => {
    const actor = await webActor(db);
    refresh.messages.length = 0;
    await insertService(
      db,
      {
        slug: "web",
        name: "Web",
        pitch: "p",
        priceNotes: "",
        targetSignals: ["a"],
        disqualifiers: [],
        priorityWeight: 0.5,
        rules: [],
        llmThreshold: 25,
      } as never,
      actor,
      t,
    );
    expect(subjects()).toEqual(["refresh.settings"]);
    refresh.messages.length = 0;
    await setWhoWeAre(db, "We build", null, actor, t);
    expect(subjects()).toEqual(["refresh.settings"]);
  });
});

describe("jobs ended or queued outside a lease", () => {
  test("a claim that skips a no-longer-needed job publishes its topics and lead", async () => {
    const id = await company();
    await queuedFor(id);
    const session = await sessionFor(db, workerId, ["job:ping"], at());
    refresh.messages.length = 0;
    const claimed = await claimLeases(db, session, ["job:ping"], [], 1, 60, {
      ...at(),
      needed: async () => false,
    });
    expect(claimed.skipped).toHaveLength(1);
    expect(subjects()).toEqual([...JOB_TOPICS, `refresh.lead.${id}`].sort());
  });

  const SOURCE_TOPICS = [...JOB_TOPICS, "refresh.sources"].sort();

  async function sourceRun(opts: { idempotencyKey?: string } = {}) {
    const [source] = await db
      .insert(sources)
      .values({ kind: "yc", name: "yc", config: {}, filters: DEFAULT_FILTERS })
      .returning({ id: sources.id });
    await enqueue(
      db,
      "source_run",
      { sourceId: source?.id, kind: "yc", config: {} },
      { ...at(), ...opts },
    );
  }

  test("a scheduled source run publishes sources", async () => {
    await sourceRun({ idempotencyKey: "source:1" });
    expect(subjects()).toEqual(SOURCE_TOPICS);
  });

  test("a failed, released or reaped source run publishes sources", async () => {
    await sourceRun();
    const [job] = await claimFor(db, workerId, ["net", "job:source_run"], 1, 60, at());
    refresh.messages.length = 0;
    await release(db, job?.id as string, job?.leaseToken as string, "why", at());
    expect(subjects()).toEqual(SOURCE_TOPICS);
    t = new Date(t.getTime() + 3600_000);
    const [again] = await claimFor(db, workerId, ["net", "job:source_run"], 1, 60, at());
    refresh.messages.length = 0;
    await fail(db, again?.id as string, again?.leaseToken as string, "boom", at());
    expect(subjects()).toEqual(SOURCE_TOPICS);
    t = new Date(t.getTime() + 3600_000);
    await claimFor(db, workerId, ["net", "job:source_run"], 1, 60, at());
    refresh.messages.length = 0;
    t = new Date(t.getTime() + 3600_000);
    await reapExpired(db, at());
    expect(subjects()).toEqual(SOURCE_TOPICS);
  });
});

describe("services, profiles, the blocklist and starter rules", () => {
  const SERVICE = {
    slug: "web",
    name: "Web",
    pitch: "p",
    priceNotes: "",
    targetSignals: ["a"],
    disqualifiers: [],
    priorityWeight: 0.5,
    rules: [],
    llmThreshold: 25,
  };

  test("patching, activating, deleting and importing services publish settings", async () => {
    const actor = await webActor(db);
    await insertService(db, SERVICE as never, actor, t);
    const stamp = (await db.select().from(services))[0]?.updatedAt as Date;
    refresh.messages.length = 0;
    await patchService(db, "web", { pitch: "q" }, stamp, actor, t);
    expect(subjects()).toEqual(["refresh.settings"]);
    refresh.messages.length = 0;
    await patchService(db, "missing", { pitch: "q" }, stamp, actor, t);
    expect(subjects()).toEqual([]);
    await setServiceActive(db, "web", true, actor, t);
    expect(subjects()).toEqual(["refresh.settings"]);
    refresh.messages.length = 0;
    await setServiceActive(db, "web", true, actor, t);
    expect(subjects()).toEqual([]);
    await importServices(
      db,
      [{ ...SERVICE, slug: "ops", name: "Ops", active: false }] as never,
      2,
      actor,
      t,
    );
    expect(subjects()).toEqual(["refresh.settings"]);
    refresh.messages.length = 0;
    await deleteService(db, "ops");
    expect(subjects()).toEqual(["refresh.settings"]);
    refresh.messages.length = 0;
    await deleteService(db, "ops");
    expect(subjects()).toEqual([]);
  });

  test("creating, editing and deleting a customer profile publish settings", async () => {
    const actor = await webActor(db);
    const fields = {
      name: "Scaling SaaS",
      sizeMin: 10,
      sizeMax: 200,
      regions: [],
      stages: [],
      industries: [],
      roleKinds: [],
      titles: [],
      pains: [],
      triggers: [],
      serviceSlugs: [],
    };
    refresh.messages.length = 0;
    const created = await createProfile(db, fields as never, actor, t);
    expect(subjects()).toEqual(["refresh.settings"]);
    if (!("profile" in created) || !created.profile) throw new Error("profile not created");
    refresh.messages.length = 0;
    await editProfile(
      db,
      created.profile.id,
      { titles: ["cto"] },
      created.profile.updatedAt,
      actor,
      new Date(t.getTime() + 1000),
    );
    expect(subjects()).toEqual(["refresh.settings"]);
    refresh.messages.length = 0;
    await deleteProfile(db, created.profile.id);
    expect(subjects()).toEqual(["refresh.settings"]);
    refresh.messages.length = 0;
    await deleteProfile(db, created.profile.id);
    expect(subjects()).toEqual([]);
  });

  test("a blocklist PUT publishes settings", async () => {
    const { app } = await testApp();
    refresh.messages.length = 0;
    const res = await app.request("/settings/blocklist", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ domains: ["spam.example"] }),
    });
    expect(res.status).toBe(200);
    expect(subjects()).toEqual(["refresh.settings"]);
  });

  test("seeding the default sources publishes sources once", async () => {
    await seedSources(db);
    expect(subjects()).toEqual(["refresh.sources"]);
    refresh.messages.length = 0;
    await seedSources(db);
    expect(subjects()).toEqual([]);
  });

  test("seeding the starter rules publishes settings", async () => {
    await seedStarterRules(db);
    expect(subjects()).toEqual(["refresh.settings"]);
  });
});
