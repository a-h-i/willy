import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { DEFAULT_FILTERS, LIVE_SCHEMAS, liveEnvelope } from "@willy/shared";
import { silentLogger } from "@willy/shared/log";
import type { Db } from "../src/db/client";
import { companies, companySources, services } from "../src/db/schema";
import { issueRecorder } from "../src/issues/record";
import { resolveIssue } from "../src/issues/routes";
import { sweepIssues } from "../src/issues/sweep";
import {
  cancelQueued,
  claimLeases,
  complete,
  enqueue,
  extendLeases,
  fail,
  reapExpired,
  release,
} from "../src/jobs/queue";
import { buildPayload } from "../src/live/background/builds";
import { createProfile, deleteProfile, editProfile } from "../src/offer/profiles";
import { setWhoWeAre } from "../src/offer/who-we-are";
import {
  deleteService,
  importServices,
  insertService,
  patchService,
  setServiceActive,
} from "../src/services/repo";
import { putLeadSettings } from "../src/settings/repo";
import { createListSource, deleteSource, updateSource } from "../src/sources/repo";
import { seedSources } from "../src/sources/seed";
import { beatSession, closeSession, sweepWorkerSessions } from "../src/workers/sessions";
import { createWorkerToken, revokeWorker } from "../src/workers/tokens";
import {
  captureRefresh,
  claimFor,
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

async function leased() {
  await enqueue(db, "ping", { message: "hi" }, at());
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
const JOB_TOPICS = ["refresh.queue", "refresh.workers"];

describe("jobs", () => {
  test("enqueueing publishes workers and queue", async () => {
    await enqueue(db, "ping", { message: "hi" }, at());
    expect(subjects()).toEqual(JOB_TOPICS);
  });

  test("completing a job publishes workers and queue", async () => {
    const job = await leased();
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
    expect(subjects()).toEqual(JOB_TOPICS);
  });

  test("failing a job publishes workers and queue", async () => {
    const job = await leased();
    await fail(db, job.id, job.leaseToken, "boom", at());
    expect(subjects()).toEqual(JOB_TOPICS);
  });

  test("releasing a job publishes workers and queue", async () => {
    const job = await leased();
    await release(db, job.id, job.leaseToken, "prompt_changed_in_lease", at());
    expect(subjects()).toEqual(JOB_TOPICS);
  });

  test("reaping an expired lease publishes workers and queue", async () => {
    await leased();
    t = new Date(t.getTime() + 3600_000);
    await reapExpired(db, at());
    expect(subjects()).toEqual(JOB_TOPICS);
  });

  test("cancelling a queued job publishes workers and queue", async () => {
    const queued = await enqueue(db, "ping", { message: "hi" }, at());
    refresh.messages.length = 0;
    await db.transaction((tx) => cancelQueued(tx, [queued.id], "run stopped", at()));
    expect(subjects()).toEqual(JOB_TOPICS);
  });

  test("losing a lease publishes nothing", async () => {
    const job = await leased();
    await fail(db, job.id, crypto.randomUUID(), "boom", at());
    await release(db, job.id, crypto.randomUUID(), "why", at());
    expect(await reapExpired(db, at())).toEqual([]);
    expect(subjects()).toEqual([]);
  });

  test("a claim that leased publishes queue only, and a lease extension publishes nothing", async () => {
    await enqueue(db, "ping", { message: "hi" }, at());
    refresh.messages.length = 0;
    const session = await sessionFor(db, workerId, ["job:ping"], at());
    refresh.messages.length = 0;
    await claimLeases(db, session, ["job:ping"], [], 1, 60, at());
    expect(subjects()).toEqual(["refresh.queue"]);
    refresh.messages.length = 0;
    await extendLeases(db, session.id, 60, t);
    expect(subjects()).toEqual([]);
  });

  test("a claim that leased nothing publishes nothing", async () => {
    const session = await sessionFor(db, workerId, ["job:ping"], at());
    refresh.messages.length = 0;
    await claimLeases(db, session, ["job:ping"], [], 1, 60, at());
    expect(subjects()).toEqual([]);
  });

  test("the queue payload parses under its schema", async () => {
    await enqueue(db, "ping", { message: "hi" }, at());
    const [built] = await buildPayload(db, { subject: "queue", itemIds: [] }, { now: () => t });
    const envelope = liveEnvelope(LIVE_SCHEMAS.queue).parse(JSON.parse(built?.body as string));
    expect(built?.subject).toBe("willy.queue");
    expect(envelope.data?.groups).toHaveLength(1);
  });
});

describe("workers", () => {
  test("opening and closing a session publish workers, pipelines and queue, a heartbeat workers only", async () => {
    const session = await sessionFor(db, workerId, ["job:ping"], at());
    expect(subjects()).toEqual(["refresh.pipelines", "refresh.queue", "refresh.workers"]);
    refresh.messages.length = 0;
    const live = { ...session, workerId, instance: "i", capabilities: [] };
    await beatSession(db, live, { now: t, leaseSeconds: 60 });
    expect(subjects()).toEqual(["refresh.workers"]);
    refresh.messages.length = 0;
    await closeSession(db, workerId, session.id, t);
    expect(subjects()).toEqual(["refresh.pipelines", "refresh.queue", "refresh.workers"]);
  });

  test("creating a token publishes workers; revoking it and expiring sessions also publish pipelines and queue", async () => {
    refresh.messages.length = 0;
    await createWorkerToken(db, "w2");
    expect(subjects()).toEqual(["refresh.workers"]);
    await sessionFor(db, workerId, ["job:ping"], at());
    refresh.messages.length = 0;
    await revokeWorker(db, workerId, t);
    expect(subjects()).toEqual(["refresh.pipelines", "refresh.queue", "refresh.workers"]);
    await sessionFor(db, (await createWorkerToken(db, "w3")).id, ["job:ping"], at());
    refresh.messages.length = 0;
    await db.transaction((tx) => sweepWorkerSessions(tx, new Date(t.getTime() + 3 * 86_400_000)));
    expect(subjects()).toEqual(["refresh.pipelines", "refresh.queue", "refresh.workers"]);
  });

  test("sweeping only sessions ended long ago publishes workers", async () => {
    const session = await sessionFor(db, workerId, ["job:ping"], at());
    await closeSession(db, workerId, session.id, t);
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

  test("creating and updating a source publish sources", async () => {
    const view = await createListSource(db, {
      name: "List",
      config: LIST_CONFIG,
      filters: DEFAULT_FILTERS,
    } as never);
    expect(subjects()).toEqual(["refresh.sources"]);
    refresh.messages.length = 0;
    await updateSource(db, view.id, { enabled: false }, t);
    expect(subjects()).toEqual(["refresh.sources"]);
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
      ["refresh.sources", `refresh.card.${id}`, `refresh.lead.${id}`].sort(),
    );
  });
});

describe("settings", () => {
  test("saving lead settings publishes settings", async () => {
    await putLeadSettings(db, { probablyColdDays: 10 });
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

describe("services, profiles and the blocklist", () => {
  const SERVICE = {
    slug: "web",
    name: "Web",
    pitch: "p",
    priceNotes: "",
    targetSignals: ["a"],
    disqualifiers: [],
    priorityWeight: 0.5,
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
    expect(subjects()).toEqual(["refresh.leadLists", "refresh.settings"]);
    refresh.messages.length = 0;
    await setServiceActive(db, "web", true, actor, t);
    expect(subjects()).toEqual([]);
    await importServices(
      db,
      [{ ...SERVICE, slug: "ops", name: "Ops", active: false }] as never,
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
});
