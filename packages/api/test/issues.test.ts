import { beforeEach, describe, expect, test } from "bun:test";
import { type IssuePage, JOBS, type Rule, type Service, signalKey } from "@willy/shared";
import { silentLogger } from "@willy/shared/log";
import { asc, eq, sql } from "drizzle-orm";
import { createApp } from "../src/app";
import type { Db } from "../src/db/client";
import {
  companies,
  issues,
  jobs,
  ruleResults,
  services,
  signalFirstSeen,
  signals,
} from "../src/db/schema";
import { enqueueStep } from "../src/flows/enqueue";
import { newRouter } from "../src/http";
import { fingerprint, normaliseMessage } from "../src/issues/fingerprint";
import { type IssueRecorder, issueRecorder } from "../src/issues/record";
import { resolveIssue } from "../src/issues/routes";
import { sweepIssues } from "../src/issues/sweep";
import { enqueue } from "../src/jobs/queue";
import { jobRoutes } from "../src/jobs/routes";
import { reevaluateRound } from "../src/reevaluation/loop";
import { sweepRules } from "../src/rules/sweep";
import { createWorkerToken } from "../src/workers/tokens";
import {
  ACTIVATED_AT,
  captureLogs,
  claimFor,
  closedDb,
  testApp,
  testDb,
  workerApi,
} from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];

const DAY_MS = 86_400_000;
let app: App;
let db: Db;
let recorder: IssueRecorder;
let t: Date;
let worker: { id: string; token: string };

const advance = (ms: number) => {
  t = new Date(t.getTime() + ms);
};
type Requester = { request: (path: string, init: RequestInit) => Response | Promise<Response> };

const post = (path: string, body: unknown) =>
  app.request(path, {
    method: "POST",
    headers: { authorization: `Bearer ${worker.token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const pingWorker = (via: Requester = app) =>
  workerApi(via, worker.token, { capabilities: ["job:ping"] });

function allIssues() {
  return db.select().from(issues).orderBy(asc(issues.kind), asc(issues.lastSeenAt));
}

/** Claims one job over HTTP under a new session; `api` acts on it under that session. */
async function claimOne(type: "ping" | "enrich_dns" = "ping", via: Requester = app) {
  const api = workerApi(via, worker.token, { capabilities: [...JOBS[type].requires] });
  const [job] = (await (await api.claim()).json()) as { id: string; leaseToken: string }[];
  if (!job) throw new Error(`${type} not claimed`);
  return { ...job, api };
}

async function page(query = ""): Promise<IssuePage> {
  const res = await app.request(`/issues${query}`);
  expect(res.status).toBe(200);
  return (await res.json()) as IssuePage;
}

beforeEach(async () => {
  t = new Date("2026-12-01T10:00:00Z");
  db = await testDb();
  recorder = issueRecorder(db, silentLogger, () => t);
  ({ app } = await testApp({ now: () => t, issues: recorder }));
  worker = await createWorkerToken(db, "biff");
});

describe("fingerprints", () => {
  test("ids, urls, hosts, hex and numbers are normalised away", () => {
    expect(
      normaliseMessage(
        "DNSX: lookup of Loman-17.example failed after 3 tries (job 0b5c0a1e-3f1d-4c2a-9e8b-7d6c5b4a3f21)\nstack",
      ),
    ).toBe("dnsx: lookup of <host> failed after <n> tries (job <id>)");
    expect(normaliseMessage("GET https://brooklyn.example/a?b=1   returned   deadbeef42 ")).toBe(
      "get <url> returned <hex>",
    );
    expect(fingerprint("job", "enrich_dns", "", "x")).toMatch(/^[0-9a-f]{32}$/);
  });

  test("code identifiers are not taken for host names", () => {
    expect(normaliseMessage("TypeError: x.map is not a function")).not.toBe(
      normaliseMessage("TypeError: y.filter is not a function"),
    );
    expect(normaliseMessage("calling ben.sell(x) failed")).toBe("calling ben.sell(x) failed");
    expect(normaliseMessage("lookup of acme.io failed for linda.example.")).toBe(
      "lookup of <host> failed for <host>.",
    );
  });

  test("an error issue is logged once at error with its cause, a warning at debug", async () => {
    const logs = captureLogs();
    const logged = issueRecorder(db, logs.logger, () => t);

    await logged.record({
      level: "error",
      source: "api",
      kind: "http",
      message: "boom",
      err: new Error("boom"),
      detail: { route: "/leads/ready" },
    });
    await logged.record({ level: "warning", source: "job", kind: "ping", message: "retrying" });

    expect(logs.records()).toMatchObject([
      { level: 50, msg: "boom", kind: "http", route: "/leads/ready", err: { message: "boom" } },
      { level: 20, msg: "retrying", kind: "ping" },
    ]);
  });

  test("credentials in a URL are never stored or logged", async () => {
    const logs = captureLogs();
    await issueRecorder(db, logs.logger, () => t).record({
      level: "error",
      source: "job",
      kind: "enrich_http",
      message: "fetch https://ben:s3cret@loman.example/x failed",
      detail: { url: "postgres://willy:hunter2@db.example/willy" },
    });

    const [row] = await allIssues();
    expect(row).toMatchObject({
      title: "enrich_http: fetch https://loman.example/x failed",
      lastMessage: "fetch https://loman.example/x failed",
      detail: { url: "postgres://db.example/willy" },
    });
    expect(logs.lines.join("\n")).not.toMatch(/s3cret|hunter2/);
  });

  test("the same error for 200 different jobs and domains is one issue with count 200", async () => {
    await Promise.all(
      Array.from({ length: 200 }, (_, i) =>
        recorder.record({
          level: "error",
          source: "job",
          kind: "enrich_dns",
          message: `dnsx: lookup of loman-${i}.example failed after ${(i % 4) + 1} tries (job ${crypto.randomUUID()})`,
        }),
      ),
    );

    const rows = await allIssues();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      count: 200,
      level: "error",
      source: "job",
      kind: "enrich_dns",
    });
    expect(rows[0]?.title).toStartWith("enrich_dns: dnsx: lookup of loman-");
  });

  test("different errors are different issues", async () => {
    await recorder.record({
      level: "error",
      source: "job",
      kind: "enrich_dns",
      message: "timeout",
    });
    await recorder.record({
      level: "error",
      source: "job",
      kind: "enrich_dns",
      message: "refused",
    });

    expect((await allIssues()).map((r) => r.lastMessage)).toEqual(["timeout", "refused"]);
  });

  test("the same message from two job types is two issues", async () => {
    await recorder.record({
      level: "error",
      source: "job",
      kind: "enrich_dns",
      message: "timeout",
    });
    await recorder.record({
      level: "error",
      source: "job",
      kind: "enrich_http",
      message: "timeout",
    });

    expect((await allIssues()).map((r) => [r.kind, r.count])).toEqual([
      ["enrich_dns", 1],
      ["enrich_http", 1],
    ]);
  });
});

describe("recording job failures", () => {
  test("an attempt that will be retried records a warning; the attempt that fails the job raises it to error; a later warning does not lower it", async () => {
    await enqueue(db, "ping", { message: "hi" }, { now: t });
    const levels: string[] = [];
    for (let attempt = 1; attempt <= 5; attempt++) {
      const job = await claimOne();
      const res = await job.api.fail(job.id, job.leaseToken, `echo of attempt ${attempt} failed`);
      expect(res.status).toBe(204);
      levels.push((await allIssues())[0]?.level ?? "none");
      advance(700_000);
    }
    expect(levels).toEqual(["warning", "warning", "warning", "warning", "error"]);

    await enqueue(db, "ping", { message: "again" }, { now: t });
    const job = await claimOne();
    await job.api.fail(job.id, job.leaseToken, "echo of attempt 1 failed");

    const [issue] = await allIssues();
    expect(issue).toMatchObject({
      source: "job",
      kind: "ping",
      level: "error",
      count: 6,
      detail: { jobId: job.id, worker: "biff" },
    });
  });

  test("expired leases record one issue per job type with the number of jobs", async () => {
    for (let i = 0; i < 3; i++) await enqueue(db, "ping", { message: String(i) }, { now: t });
    for (const domain of ["loman.example", "oliver.example"]) {
      await enqueue(db, "enrich_dns", { domain }, { now: t });
    }
    await claimFor(db, worker.id, ["job:ping"], 3, 60, { now: t });
    await claimFor(db, worker.id, [...JOBS.enrich_dns.requires], 2, 60, { now: t });
    advance(120_000);

    const res = await pingWorker().claim();

    expect(res.status).toBe(200);
    expect((await allIssues()).map((r) => [r.kind, r.count, r.level, r.lastMessage])).toEqual([
      ["enrich_dns", 2, "warning", "lease expired"],
      ["ping", 3, "warning", "lease expired"],
    ]);
  });

  test("a claimed fit whose prompt cannot be built is recorded", async () => {
    await db.insert(jobs).values({
      type: "qualify_fit",
      payload: { companyId: crypto.randomUUID() },
      requires: ["job:qualify_fit", "llm:qualify"],
      status: "queued",
      maxAttempts: 3,
      runAfter: t,
    });

    const res = await workerApi(app, worker.token, {
      capabilities: ["llm:ollama:qwen3:32b", "job:qualify_fit"],
    }).claim();

    expect(await res.json()).toEqual([]);
    expect(await allIssues()).toMatchObject([
      {
        source: "job",
        kind: "qualify_fit",
        level: "warning",
        lastMessage: "prompt_build_failed",
        detail: { worker: "biff" },
      },
    ]);
  });

  test("an invalid result is recorded", async () => {
    await enqueue(db, "ping", { message: "hi" }, { now: t });
    const job = await claimOne();

    const res = await job.api.complete(job.id, job.leaseToken, { wrong: true });

    expect(res.status).toBe(422);
    const [issue] = await allIssues();
    expect(issue).toMatchObject({
      source: "job",
      kind: "ping",
      level: "warning",
      title: "ping: invalid result",
      detail: { jobId: job.id, worker: "biff" },
    });
  });

  test("an applier that throws is recorded as apply:<type> at error and the response is still 500", async () => {
    const failing = newRouter();
    failing.route(
      "/",
      jobRoutes(db, () => t, {
        issues: recorder,
        apply: {
          ping: async () => {
            throw new Error("the applier broke");
          },
        },
      }),
    );
    await enqueue(db, "ping", { message: "hi" }, { now: t });
    const viaFailing: Requester = {
      request: (path, init) =>
        path.startsWith("/jobs/") ? failing.request(path, init) : app.request(path, init),
    };
    const job = await claimOne("ping", viaFailing);

    const res = await job.api.complete(job.id, job.leaseToken, {
      echoed: "hi",
      at: "now",
    });

    expect(res.status).toBe(500);
    expect(await allIssues()).toMatchObject([
      {
        source: "api",
        kind: "apply:ping",
        level: "error",
        lastMessage: "the applier broke",
        detail: { jobId: job.id, worker: "biff" },
      },
    ]);
  });
});

const MX_GOOGLE: Rule = {
  id: "mx-google",
  label: "Uses Google mail",
  kind: "signal",
  filter: 's.type == "mx_provider" && s.value.provider == "Google"',
  test: { op: "exists" },
  effect: { points: 30 },
};

const MAIL: Service = {
  slug: "mail",
  name: "Mail",
  pitch: "",
  priceNotes: "",
  targetSignals: [],
  disqualifiers: [],
  priorityWeight: 1,
  active: true,
  rules: [MX_GOOGLE],
  llmThreshold: 25,
};

const GOOGLE_MX = {
  step: "dns" as const,
  type: "mx_provider" as const,
  value: { provider: "Google" },
  url: "https://loman.example",
  strength: "medium" as const,
};

/** A wall-clock time offset from now, since service edits stamp `rulesUpdatedAt` with the real clock. */
const fromNow = (ms: number) => new Date(Date.now() + ms);

async function companyWithMail(domain: string) {
  const [company] = await db.insert(companies).values({ domain, name: domain }).returning();
  if (!company) throw new Error("company not created");
  const signal = { ...GOOGLE_MX, observedAt: t };
  const key = signalKey(signal);
  await db.insert(signals).values({ companyId: company.id, ...signal, key });
  await db.insert(signalFirstSeen).values({ companyId: company.id, key, firstSeenAt: t });
  return company.id;
}

/** Runs `body` while every insert of a lead for `domain` fails. */
async function withBrokenLead(domain: string, body: () => Promise<void>) {
  await db.execute(sql`
    CREATE FUNCTION fail_for_broken() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.company_id = (SELECT id FROM companies WHERE domain = ${sql.raw(`'${domain}'`)}) THEN
        RAISE EXCEPTION 'broken company';
      END IF;
      RETURN NEW;
    END $$
  `);
  await db.execute(sql`
    CREATE TRIGGER fail_for_broken BEFORE INSERT ON leads
    FOR EACH ROW EXECUTE FUNCTION fail_for_broken()
  `);
  try {
    await body();
  } finally {
    await db.execute(sql`DROP TRIGGER fail_for_broken ON leads`);
    await db.execute(sql`DROP FUNCTION fail_for_broken()`);
  }
}

describe("recording api failures", () => {
  test("a company failing in the rules sweep is recorded and the sweep goes on", async () => {
    await db.insert(services).values({ ...MAIL, activatedAt: ACTIVATED_AT });
    await companyWithMail("aa-broken.example");
    const loman = await companyWithMail("loman.example");

    const logs = captureLogs();
    await withBrokenLead("aa-broken.example", async () => {
      const logged = issueRecorder(db, logs.logger, () => t);
      expect(await sweepRules(db, fromNow(1_000), logged)).toBe(1);
    });

    expect(logs.records()).toMatchObject([
      { level: 50, kind: "sweep:rules", domain: "aa-broken.example", err: expect.anything() },
    ]);
    expect(await allIssues()).toMatchObject([
      {
        source: "api",
        kind: "sweep:rules",
        level: "error",
        lastMessage: expect.stringContaining("broken company"),
        detail: { domain: "aa-broken.example" },
      },
    ]);
    expect(
      await db.select().from(ruleResults).where(eq(ruleResults.companyId, loman)),
    ).toHaveLength(1);
  });

  test("an enrich landing records nothing; its failing re-evaluation pass records one Issue for the company", async () => {
    await db.insert(services).values({ ...MAIL, activatedAt: ACTIVATED_AT });
    const [loman] = await db
      .insert(companies)
      .values({ domain: "loman.example", name: "Loman" })
      .returning({ id: companies.id, domain: companies.domain });
    if (!loman) throw new Error("company not created");
    await db.transaction((tx) =>
      enqueueStep(tx, loman, "enrich_dns", "enrich_dns", { domain: loman.domain }, t),
    );
    const job = await claimOne("enrich_dns");

    await withBrokenLead("loman.example", async () => {
      const res = await job.api.complete(job.id, job.leaseToken, {
        signals: [{ ...GOOGLE_MX, observedAt: t.toISOString() }],
      });
      expect(res.status).toBe(204);
      expect(await allIssues()).toEqual([]);

      await reevaluateRound(db, fromNow(1_000), { logger: silentLogger, issues: recorder });
    });

    expect(await allIssues()).toMatchObject([
      { kind: "sweep:reevaluation", detail: { domain: "loman.example" } },
    ]);
  });

  test("an unhandled route error is recorded as http, one issue per route", async () => {
    for (const route of ["/boom/ready", "/boom/contacted"]) {
      app.get(route, () => {
        throw new Error("boom");
      });
    }

    const res = await app.request("/boom/ready");
    await app.request("/boom/contacted");
    await app.request("/boom/ready");

    expect(res.status).toBe(500);
    const rows = await db.select().from(issues).orderBy(asc(issues.title), asc(issues.count));
    expect(rows).toMatchObject([
      {
        kind: "http",
        level: "error",
        count: 1,
        detail: { method: "GET", route: "/boom/contacted" },
      },
      { kind: "http", level: "error", count: 2, detail: { method: "GET", route: "/boom/ready" } },
    ]);
  });

  test("a session lookup that fails answers 500 and is recorded", async () => {
    const failing = createApp({ db: await closedDb(), issues: recorder });
    const res = await failing.request("/leads/ready", { headers: { cookie: "willy_session=x" } });
    expect(res.status).toBe(500);
    expect(await db.select().from(issues)).toMatchObject([
      { kind: "http", level: "error", detail: { method: "GET", route: "/*" } },
    ]);
  });

  test("recording never throws when the write fails", async () => {
    const logs = captureLogs();
    const closed = issueRecorder(await closedDb(), logs.logger, () => t);

    await closed.record({ level: "error", source: "api", kind: "http", message: "boom" });

    expect(logs.records()).toContainEqual(
      expect.objectContaining({ level: 50, err: expect.anything() }),
    );
  });
});

describe("issue routes", () => {
  test("resolving moves an issue from open to resolved; it reopens with its count when it happens again", async () => {
    const issue = { level: "error", source: "api", kind: "http", message: "boom" } as const;
    await recorder.record(issue);
    const [open] = (await page()).items;
    if (!open) throw new Error("issue not listed");

    advance(1_000);
    expect((await post(`/issues/${open.id}/resolve`, {})).status).toBe(204);
    expect(await page()).toMatchObject({ items: [], openCount: 0 });
    expect((await page("?state=resolved")).items).toMatchObject([
      { id: open.id, resolvedAt: t.toISOString() },
    ]);

    advance(1_000);
    await recorder.record(issue);
    expect((await page()).items).toMatchObject([
      { id: open.id, count: 2, resolvedAt: null, lastSeenAt: t.toISOString() },
    ]);
  });

  test("resolving an unknown id is 404", async () => {
    const res = await post(`/issues/${crypto.randomUUID()}/resolve`, {});
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
  });

  test("issues page by last seen, and openCount counts the open ones", async () => {
    for (const message of ["first", "second", "third"]) {
      await recorder.record({ level: "warning", source: "api", kind: "http", message });
      advance(1_000);
    }
    const [, , oldest] = (await page()).items;
    if (!oldest) throw new Error("issue not listed");
    await resolveIssue(db, oldest.id, t);
    await recorder.record({ level: "warning", source: "api", kind: "http", message: "fourth" });

    const first = await page("?limit=2");
    expect(first.items.map((i) => i.lastMessage)).toEqual(["fourth", "third"]);
    expect(first.openCount).toBe(3);
    const second = await page(`?limit=2&cursor=${first.nextCursor}`);
    expect(second.items.map((i) => i.lastMessage)).toEqual(["second"]);
    expect(second.nextCursor).toBeNull();
    expect((await page("?state=resolved")).items.map((i) => i.lastMessage)).toEqual(["first"]);
    expect((await app.request("/issues?cursor=nope")).status).toBe(400);
  });

  test("an open issue quiet for 14 days is resolved, a resolved one is deleted after 30 days, younger ones stay", async () => {
    const seen = async (message: string, daysAgo: number, resolvedDaysAgo?: number) => {
      const at = new Date(t.getTime() - daysAgo * DAY_MS);
      await issueRecorder(db, silentLogger, () => at).record({
        level: "warning",
        source: "api",
        kind: "http",
        message,
      });
      if (resolvedDaysAgo === undefined) return;
      const [row] = await db.select().from(issues).where(eq(issues.lastMessage, message));
      if (!row) throw new Error("issue not recorded");
      await resolveIssue(db, row.id, new Date(t.getTime() - resolvedDaysAgo * DAY_MS));
    };
    await seen("quiet", 15);
    await seen("recent", 13);
    await seen("long resolved", 40, 31);
    await seen("lately resolved", 40, 29);

    expect(await sweepIssues(db, t)).toEqual({ resolved: 1, deleted: 1 });

    const rows = await db.select().from(issues).orderBy(asc(issues.lastMessage));
    expect(rows.map((r) => [r.lastMessage, r.resolvedAt?.toISOString() ?? null])).toEqual([
      ["lately resolved", new Date(t.getTime() - 29 * DAY_MS).toISOString()],
      ["quiet", t.toISOString()],
      ["recent", null],
    ]);
  });
});
