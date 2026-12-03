import { describe, expect, test } from "bun:test";
import { type ClaimedJob, SESSION_HEADER, type WorkerInfo } from "@willy/shared";
import { eq, inArray } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { companies, jobs, services, workerSessions, workers } from "../src/db/schema";
import { enqueue } from "../src/jobs/queue";
import { enqueueFit } from "../src/qualify/enqueue";
import { beatSession, closeSession, findSession } from "../src/workers/sessions";
import { createWorkerToken } from "../src/workers/tokens";
import { IDENTIFY, QUALIFY_PROMPT, testApp } from "./helpers";

const T = new Date("2026-06-01T12:00:00.000Z");
const MODEL = "llm:ollama:qwen3:32b";

type App = Awaited<ReturnType<typeof testApp>>["app"];

/** A test app whose clock reads `clock.now`. */
async function setup() {
  const clock = { now: T };
  const env = await testApp({ now: () => clock.now });
  const advance = (seconds: number) => {
    clock.now = new Date(clock.now.getTime() + seconds * 1000);
  };
  return { ...env, clock, advance };
}

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

function send(
  app: App,
  path: string,
  token: string,
  opts: { body?: unknown; session?: string; method?: string; signal?: AbortSignal } = {},
) {
  return app.request(path, {
    method: opts.method ?? "POST",
    headers: {
      ...auth(token),
      ...(opts.body === undefined ? {} : { "content-type": "application/json" }),
      ...(opts.session === undefined ? {} : { [SESSION_HEADER]: opts.session }),
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    signal: opts.signal,
  });
}

async function identify(
  app: App,
  token: string,
  capabilities: string[] = IDENTIFY.capabilities,
  extra: { prompts?: typeof IDENTIFY.prompts; instance?: string } = {},
): Promise<string> {
  const res = await send(app, "/workers/session", token, {
    body: { ...IDENTIFY, capabilities, lanes: [], prompts: [], ...extra },
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { sessionId: string }).sessionId;
}

const claim = (
  app: App,
  token: string,
  session: string,
  body: { want: string[]; with?: string[]; max?: number; waitSeconds?: number },
  signal?: AbortSignal,
) =>
  send(app, `/workers/session/${session}/claim`, token, {
    body: { max: 10, waitSeconds: 0, ...body },
    signal,
  });

async function claimed(res: Response): Promise<ClaimedJob[]> {
  expect(res.status).toBe(200);
  return (await res.json()) as ClaimedJob[];
}

const heartbeat = (app: App, token: string, session: string, body?: unknown) =>
  send(app, `/workers/session/${session}/heartbeat`, token, { body });

const jobAction = (
  app: App,
  token: string,
  action: "complete" | "fail" | "release",
  job: { id: string; leaseToken: string },
  session?: string,
) => {
  const body =
    action === "complete"
      ? { leaseToken: job.leaseToken, result: { echoed: "hi", at: "now" } }
      : action === "fail"
        ? { leaseToken: job.leaseToken, error: "boom" }
        : { leaseToken: job.leaseToken, reason: "quota" };
  return send(app, `/jobs/${job.id}/${action}`, token, { body, session });
};

async function jobRow(db: Db, id: string) {
  const [row] = await db.select().from(jobs).where(eq(jobs.id, id));
  if (!row) throw new Error(`job ${id} not found`);
  return row;
}

async function sessionRow(db: Db, id: string) {
  const [row] = await db.select().from(workerSessions).where(eq(workerSessions.id, id));
  if (!row) throw new Error(`session ${id} not found`);
  return row;
}

const ping = (db: Db, now: Date, opts: { requires?: string[] } = {}) =>
  enqueue(db, "ping", { message: "hi" }, { now, ...opts });

async function fit(db: Db, now: Date) {
  const [service] = await db
    .insert(services)
    .values({ slug: "hartford", name: "Hartford territory", pitch: "We open new territory." })
    .returning({ id: services.id });
  const [company] = await db
    .insert(companies)
    .values({ domain: "loman.example", name: "Loman Brothers" })
    .returning({ id: companies.id });
  if (!service || !company) throw new Error("fixture not created");
  return db.transaction((tx) =>
    enqueueFit(tx, company.id, service.id, now, { priority: 0, expedite: false, trigger: "first" }),
  );
}

const byJobId = <T extends { jobId: string }>(held: T[]) =>
  [...held].sort((a, b) => a.jobId.localeCompare(b.jobId));

const WRONG_PHASE = { error: "wrong_phase", current_phase: "identification" };

describe("session resolution", () => {
  test("a job route without Willy-Session is 409 wrong_phase with current_phase identification", async () => {
    const { app, db } = await setup();
    const { token } = await createWorkerToken(db, "loman");
    const job = { id: crypto.randomUUID(), leaseToken: crypto.randomUUID() };
    for (const action of ["complete", "fail", "release"] as const) {
      const res = await jobAction(app, token, action, job);
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual(WRONG_PHASE);
    }
  });

  test("an unknown session id, a malformed one and another token's are 404 unknown_session", async () => {
    const { app, db } = await setup();
    const { token } = await createWorkerToken(db, "loman");
    const other = await createWorkerToken(db, "oliver");
    const theirs = await identify(app, other.token);
    const job = { id: crypto.randomUUID(), leaseToken: crypto.randomUUID() };
    for (const id of [crypto.randomUUID(), "not-a-uuid", theirs]) {
      const viaPath = await claim(app, token, id, { want: ["job:ping"] });
      const viaHeader = await jobAction(app, token, "complete", job, id);
      for (const res of [viaPath, viaHeader]) {
        expect(res.status).toBe(404);
        expect(await res.json()).toEqual({ error: "unknown_session" });
      }
    }
  });

  test("a session past expiresAt and a closed one are 410 session_expired", async () => {
    const { app, db, advance } = await setup();
    const { token } = await createWorkerToken(db, "loman");
    const expired = await identify(app, token);
    advance(120);
    const closed = await identify(app, token);
    expect(
      (await send(app, `/workers/session/${closed}`, token, { method: "DELETE" })).status,
    ).toBe(204);
    const job = { id: crypto.randomUUID(), leaseToken: crypto.randomUUID() };
    for (const id of [expired, closed]) {
      const viaPath = await claim(app, token, id, { want: ["job:ping"] });
      const viaHeader = await jobAction(app, token, "fail", job, id);
      for (const res of [viaPath, viaHeader]) {
        expect(res.status).toBe(410);
        expect(await res.json()).toEqual({ error: "session_expired" });
      }
    }
  });

  test("after a revoke every session route is 401; after a close, claim and heartbeat are 410", async () => {
    const { app, db } = await setup();
    const loman = await createWorkerToken(db, "loman");
    const revokedSession = await identify(app, loman.token);
    expect((await app.request(`/workers/${loman.id}/revoke`, { method: "POST" })).status).toBe(204);
    const job = { id: crypto.randomUUID(), leaseToken: crypto.randomUUID() };
    const revoked = [
      await claim(app, loman.token, revokedSession, { want: ["job:ping"] }),
      await heartbeat(app, loman.token, revokedSession),
      await send(app, `/workers/session/${revokedSession}/report`, loman.token, {
        body: { level: "warning", kind: "tool_missing", message: "httpx not found" },
      }),
      await send(app, `/workers/session/${revokedSession}`, loman.token, { method: "DELETE" }),
      await jobAction(app, loman.token, "complete", job, revokedSession),
      await jobAction(app, loman.token, "fail", job, revokedSession),
      await jobAction(app, loman.token, "release", job, revokedSession),
    ];
    expect(revoked.map((r) => r.status)).toEqual([401, 401, 401, 401, 401, 401, 401]);

    const { token } = await createWorkerToken(db, "oliver");
    const session = await identify(app, token);
    await send(app, `/workers/session/${session}`, token, { method: "DELETE" });
    const closed = [
      await claim(app, token, session, { want: ["job:ping"] }),
      await heartbeat(app, token, session),
    ];
    expect(closed.map((r) => r.status)).toEqual([410, 410]);
  });
});

describe("POST /workers/session/{id}/claim", () => {
  test("a claim leases a job only when one of its requirements is wanted", async () => {
    const { app, db } = await setup();
    const { token } = await createWorkerToken(db, "loman");
    const session = await identify(app, token, [
      "net",
      "cred:github",
      "job:enrich_github",
      "job:enrich_jobs",
    ]);
    const github = await enqueue(
      db,
      "enrich_github",
      { domain: "loman.example", name: "Loman", githubLinks: [] },
      { now: T },
    );
    const careers = await enqueue(
      db,
      "enrich_jobs",
      { domain: "loman.example", name: "Loman", careersLinks: [] },
      { now: T },
    );
    const got = await claimed(
      await claim(app, token, session, {
        want: ["cred:github"],
        with: ["net", "job:enrich_github", "job:enrich_jobs"],
        max: 10,
      }),
    );
    expect(got.map((j) => j.id)).toEqual([github.id]);
    expect((await jobRow(db, careers.id)).status).toBe("queued");
  });

  test("a job requiring two capabilities no single claim wants or supports stays queued across both claims", async () => {
    const { app, db } = await setup();
    const { token } = await createWorkerToken(db, "loman");
    const session = await identify(app, token, ["cred:github", "search:tavily", "job:ping"]);
    const { id } = await ping(db, T, { requires: ["cred:github", "search:tavily"] });
    for (const [want, support] of [
      ["cred:github", "job:ping"],
      ["search:tavily", "job:ping"],
    ] as const) {
      const got = await claimed(
        await claim(app, token, session, { want: [want], with: [support] }),
      );
      expect(got).toEqual([]);
    }
    expect((await jobRow(db, id)).status).toBe("queued");
  });

  test("a capability outside the declared set in want or in with is 400 undeclared_capability naming it", async () => {
    const { app, db } = await setup();
    const { token } = await createWorkerToken(db, "loman");
    const session = await identify(app, token, ["net", "job:ping"]);
    const inWant = await claim(app, token, session, { want: ["job:ping", "search:tavily"] });
    expect(inWant.status).toBe(400);
    expect(await inWant.json()).toEqual({
      error: "undeclared_capability",
      capabilities: ["search:tavily"],
    });
    const inWith = await claim(app, token, session, { want: ["job:ping"], with: ["net", "tool"] });
    expect(inWith.status).toBe(400);
    expect(await inWith.json()).toEqual({ error: "undeclared_capability", capabilities: ["tool"] });
  });

  test("want of none, max 101 and waitSeconds 31 are 400", async () => {
    const { app, db } = await setup();
    const { token } = await createWorkerToken(db, "loman");
    const session = await identify(app, token, ["job:ping"]);
    for (const body of [
      { want: [] },
      { want: ["job:ping"], max: 101 },
      { want: ["job:ping"], waitSeconds: 31 },
    ]) {
      const res = await claim(app, token, session, body);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: "invalid_request" });
    }
  });

  test("a fit completion whose prompt changed in the lease is 409 lease_lost and the fit is queued again without using an attempt", async () => {
    const { app, db } = await setup();
    const { token } = await createWorkerToken(db, "loman");
    const { id } = await fit(db, T);
    const session = await identify(app, token, [MODEL, "job:qualify_fit"]);
    const [job] = await claimed(
      await claim(app, token, session, { want: [MODEL, "job:qualify_fit"] }),
    );
    if (!job) throw new Error("fit not leased");
    await db.update(jobs).set({ leasePromptSha256: null }).where(eq(jobs.id, id));

    const output = { rationale: [{ text: "Sells.", citations: [] }], disqualifiers: [], score: 50 };
    const res = await send(app, `/jobs/${id}/complete`, token, {
      body: { leaseToken: job.leaseToken, result: { output } },
      session,
    });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "lease_lost" });
    expect(await jobRow(db, id)).toMatchObject({ status: "queued", attempts: 0 });
  });

  test("qualify_fit is leased only by a claim whose want holds the resolved model, whatever prompts the session reported", async () => {
    const { app, db } = await setup();
    const { token } = await createWorkerToken(db, "loman");
    const { id } = await fit(db, T);
    const caps = ["net", MODEL, "job:qualify_fit"];
    const withOnly = await identify(app, token, caps);
    const noPrompt = await identify(app, token, caps);

    const modelInWith = { want: ["net"], with: [MODEL, "job:qualify_fit"] };
    const modelInWant = { want: [MODEL], with: ["job:qualify_fit"] };
    expect(await claimed(await claim(app, token, withOnly, modelInWith))).toEqual([]);
    const got = await claimed(await claim(app, token, noPrompt, modelInWant));
    expect(got.map((j) => j.id)).toEqual([id]);
    expect(got[0]?.llm).toMatchObject({ provider: "ollama", model: "qwen3:32b" });
  });

  test("after the model setting changes the same claim stops getting fits, and gets them again when it changes back", async () => {
    const { app, db } = await setup();
    const { token } = await createWorkerToken(db, "loman");
    const { id } = await fit(db, T);
    const session = await identify(app, token, [MODEL, "job:qualify_fit"], {
      prompts: [QUALIFY_PROMPT],
    });
    const setModel = (model: string) =>
      app.request("/settings/llm", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ qualify: { provider: "ollama", model } }),
      });
    const body = { want: [MODEL], with: ["job:qualify_fit"] };

    expect((await setModel("qwen3:14b")).status).toBe(200);
    expect(await claimed(await claim(app, token, session, body))).toEqual([]);
    expect((await setModel("qwen3:32b")).status).toBe(200);
    expect((await claimed(await claim(app, token, session, body))).map((j) => j.id)).toEqual([id]);
  });

  test("a claim leaves the session row as it was", async () => {
    const { app, db, advance } = await setup();
    const { token } = await createWorkerToken(db, "loman");
    const session = await identify(app, token, ["job:ping"]);
    await ping(db, T);
    const before = await sessionRow(db, session);
    advance(10);
    expect(await claimed(await claim(app, token, session, { want: ["job:ping"] }))).toHaveLength(1);
    expect(await sessionRow(db, session)).toEqual(before);
  });

  test("a claim waiting when its session is closed leases nothing enqueued afterwards", async () => {
    const { app, db } = await setup();
    const { token } = await createWorkerToken(db, "loman");
    const session = await identify(app, token, ["job:ping"]);
    const waiting = claim(app, token, session, { want: ["job:ping"], waitSeconds: 3 });
    await Bun.sleep(100);
    expect(
      (await send(app, `/workers/session/${session}`, token, { method: "DELETE" })).status,
    ).toBe(204);
    const { id } = await ping(db, T);
    expect(await claimed(await waiting)).toEqual([]);
    expect((await jobRow(db, id)).status).toBe("queued");
  });
});

describe("POST /workers/session/{id}/heartbeat", () => {
  test("heartbeat extends the session and every lease it holds", async () => {
    const { app, db, advance, clock } = await setup();
    const { id: workerId, token } = await createWorkerToken(db, "loman");
    const session = await identify(app, token, ["job:ping"]);
    await ping(db, T);
    await ping(db, T);
    const leased = await claimed(await claim(app, token, session, { want: ["job:ping"] }));
    expect(leased).toHaveLength(2);

    for (const body of [undefined, {}]) {
      advance(50);
      const res = await heartbeat(app, token, session, body);
      expect(res.status).toBe(200);
      const plus = (s: number) => new Date(clock.now.getTime() + s * 1000);
      const reply = (await res.json()) as Record<string, unknown> & { held: { jobId: string }[] };
      expect(reply).toEqual({
        expiresAt: plus(120).toISOString(),
        heartbeatSeconds: 30,
        leaseSeconds: 120,
        held: expect.any(Array),
      });
      expect(byJobId(reply.held)).toEqual(
        byJobId(leased.map((j) => ({ jobId: j.id, leaseToken: j.leaseToken }))),
      );
      for (const job of leased) {
        expect((await jobRow(db, job.id)).leaseExpiresAt).toEqual(plus(120));
      }
      const [row] = await db.select().from(workers).where(eq(workers.id, workerId));
      expect(row?.lastSeenAt).toEqual(clock.now);
      expect((await sessionRow(db, session)).expiresAt).toEqual(plus(120));
    }
  });

  test("held leaves out a job leased by another session, a completed one and one whose lease already expired, and none of the three is extended", async () => {
    const { app, db, advance } = await setup();
    const { token } = await createWorkerToken(db, "loman");
    const mine = await identify(app, token, ["job:ping"]);
    const theirs = await identify(app, token, ["job:ping"]);
    await ping(db, T);
    await ping(db, T);
    await ping(db, T);
    const [held, done, lapsed] = await claimed(
      await claim(app, token, mine, { want: ["job:ping"] }),
    );
    if (!held || !done || !lapsed) throw new Error("expected three jobs");
    await ping(db, T);
    const [other] = await claimed(await claim(app, token, theirs, { want: ["job:ping"] }));
    if (!other) throw new Error("expected a job");
    expect((await jobAction(app, token, "complete", done, mine)).status).toBe(204);
    await db
      .update(jobs)
      .set({ leaseExpiresAt: new Date(T.getTime() + 5_000) })
      .where(eq(jobs.id, lapsed.id));
    const others = () =>
      db
        .select()
        .from(jobs)
        .where(inArray(jobs.id, [done.id, lapsed.id, other.id]))
        .orderBy(jobs.id);
    const before = await others();

    advance(10);
    const res = await heartbeat(app, token, mine);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { held: unknown[] }).held).toEqual([
      { jobId: held.id, leaseToken: held.leaseToken },
    ]);
    expect(await others()).toEqual(before);
  });
});

describe("beatSession", () => {
  test("a session that ended after it was looked up is expired and nothing is extended", async () => {
    const { app, db, advance, clock } = await setup();
    const { id: workerId, token } = await createWorkerToken(db, "loman");
    const session = await identify(app, token, ["job:ping"]);
    await ping(db, T);
    const [job] = await claimed(await claim(app, token, session, { want: ["job:ping"] }));
    const live = await findSession(db, workerId, session, T);
    if (typeof live === "string" || !job) throw new Error("expected a live session and a job");
    await closeSession(db, workerId, session, T);
    advance(10);
    const beat = await beatSession(db, live, {
      now: clock.now,
      leaseSeconds: 120,
    });
    expect(beat).toBe("expired");
    expect((await jobRow(db, job.id)).leaseExpiresAt).toEqual(new Date(T.getTime() + 120_000));
    const [row] = await db.select().from(workers).where(eq(workers.id, workerId));
    expect(row?.lastSeenAt).toEqual(T);
  });
});

describe("job routes under a session", () => {
  test("complete, fail and release by a session that does not hold the lease are 409 lease_lost", async () => {
    const { app, db } = await setup();
    const { token } = await createWorkerToken(db, "loman");
    const holder = await identify(app, token, ["job:ping"]);
    const other = await identify(app, token, ["job:ping"]);
    const { id } = await ping(db, T);
    const [job] = await claimed(await claim(app, token, holder, { want: ["job:ping"] }));
    if (!job) throw new Error("expected a job");
    for (const action of ["complete", "fail", "release"] as const) {
      const res = await jobAction(app, token, action, job, other);
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: "lease_lost" });
    }
    expect(await jobRow(db, id)).toMatchObject({ status: "leased", leasedBySession: holder });
  });
});

describe("tokens and sessions", () => {
  test("authenticating does not move last_seen_at; identify and heartbeat do", async () => {
    const { app, db, advance, clock } = await setup();
    const { id, token } = await createWorkerToken(db, "loman");
    const lastSeen = async () =>
      (await db.select().from(workers).where(eq(workers.id, id)))[0]?.lastSeenAt;
    const session = await identify(app, token, ["job:ping"]);
    expect(await lastSeen()).toEqual(T);
    advance(5);
    await claim(app, token, session, { want: ["job:ping"] });
    await jobAction(
      app,
      token,
      "fail",
      { id: crypto.randomUUID(), leaseToken: crypto.randomUUID() },
      session,
    );
    expect(await lastSeen()).toEqual(T);
    advance(5);
    expect((await heartbeat(app, token, session)).status).toBe(200);
    expect(await lastSeen()).toEqual(clock.now);
  });

  test("GET /workers lists live sessions oldest first under their token with running counts; ended and expired ones are absent; a token is active only with a live session", async () => {
    const { app, db, advance } = await setup();
    const loman = await createWorkerToken(db, "loman");
    const oliver = await createWorkerToken(db, "oliver");
    const charley = await createWorkerToken(db, "charley");
    const expired = await identify(app, loman.token, ["job:ping"], { instance: "old-box:1" });
    await identify(app, charley.token, ["job:ping"]);
    advance(121);
    const first = await identify(app, loman.token, ["job:ping"], { instance: "box:1" });
    advance(1);
    const second = await identify(app, loman.token, ["job:ping"], {
      instance: "box:2",
      prompts: [QUALIFY_PROMPT],
    });
    const closed = await identify(app, loman.token, ["job:ping"], { instance: "box:3" });
    await send(app, `/workers/session/${closed}`, loman.token, { method: "DELETE" });
    await ping(db, T);
    await ping(db, T);
    const leased = await claimed(await claim(app, loman.token, first, { want: ["job:ping"] }));
    expect(leased).toHaveLength(2);
    expect((await jobAction(app, loman.token, "fail", leased[0] as ClaimedJob, first)).status).toBe(
      204,
    );
    await ping(db, T);
    await claim(app, loman.token, first, { want: ["job:ping"] });

    const res = await app.request("/workers");
    expect(res.status).toBe(200);
    const list = (await res.json()) as WorkerInfo[];
    const byName = Object.fromEntries(list.map((w) => [w.name, w]));
    expect(byName.oliver).toMatchObject({ id: oliver.id, active: false, sessions: [] });
    expect(byName.charley).toMatchObject({ active: false, sessions: [] });
    expect(byName.loman).toMatchObject({ active: true });
    expect(byName.loman?.sessions).toEqual([
      {
        id: first,
        instance: "box:1",
        buildVersion: IDENTIFY.buildVersion,
        protocolVersion: 2,
        createdAt: new Date(T.getTime() + 121_000).toISOString(),
        lastHeartbeatAt: new Date(T.getTime() + 121_000).toISOString(),
        lanes: [],
        prompts: [],
        running: 2,
      },
      expect.objectContaining({
        id: second,
        instance: "box:2",
        prompts: [QUALIFY_PROMPT],
        running: 0,
      }),
    ]);
    expect(byName.loman?.sessions.map((s) => s.id)).not.toContain(expired);
  });

  test("the removed paths are 404", async () => {
    const { app } = await setup();
    const id = crypto.randomUUID();
    for (const path of [
      "/jobs/claim",
      `/jobs/${id}/heartbeat`,
      `/jobs/${id}/result`,
      "/workers/report",
    ]) {
      const res = await app.request(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      expect(res.status).toBe(404);
    }
  });
});
