import { beforeEach, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { issues } from "../src/db/schema";
import { newRouter } from "../src/http";
import { errorMessage, issueRecorder } from "../src/issues/record";
import { enqueue } from "../src/jobs/queue";
import { jobRoutes } from "../src/jobs/routes";
import { createWorkerToken } from "../src/workers/tokens";
import { captureLogs, testApp, testDb, workerApi } from "./helpers";

const MARKER = "marker-7f3-draft-text";

/** A statement carrying the marker as a parameter; the first fails without quoting it, the second quotes it in Postgres's own message. */
const FAILURES = {
  "a failure that does not quote the value": (db: Db) =>
    db.execute(sql`select ${MARKER}::text, 1 / 0`),
  "a failure that quotes the value": (db: Db) => db.execute(sql`select ${MARKER}::int`),
  "a failure that quotes a value holding quotes": (db: Db) =>
    db.execute(sql`select ${`x"${MARKER}"y`}::int`),
};

const NOW = new Date("2026-12-01T10:00:00Z");
let db: Db;

beforeEach(async () => {
  db = await testDb();
});

async function storedIssues() {
  return JSON.stringify(await db.select().from(issues));
}

test("a logged database error keeps its type, Postgres message and code, and its frames, but not the query", async () => {
  const logs = captureLogs();
  const err = await FAILURES["a failure that does not quote the value"](db).catch(
    (e: unknown) => e,
  );

  logs.logger.error({ err }, "failed");

  const logged = logs.records()[0]?.err as { stack: string };
  expect(logged).toMatchObject({
    type: "DrizzleQueryError",
    message: "division by zero",
    code: "22012",
  });
  expect(logged).not.toHaveProperty("query");
  expect(logged).not.toHaveProperty("params");
  expect(logged.stack).toContain("    at ");
});

test("an error of any type carrying params never logs them", () => {
  class Wrapped extends Error {
    constructor(readonly params: string[]) {
      super("wrapped failure");
    }
  }
  const logs = captureLogs();

  logs.logger.error({ err: new Wrapped([MARKER]) }, "failed");

  expect(logs.lines.join("\n")).not.toContain(MARKER);
  expect(logs.records()[0]?.err).toMatchObject({ message: "wrapped failure" });
});

describe.each(Object.entries(FAILURES))("%s", (_name, fail) => {
  test("a route's 500 leaves the marker out of the log and the stored issue", async () => {
    const logs = captureLogs();
    const recorder = issueRecorder(db, logs.logger, () => NOW);
    const { app } = await testApp({ now: () => NOW, issues: recorder, logger: logs.logger });
    app.get("/boom", async () => {
      await fail(db);
      return new Response("unreachable");
    });

    const res = await app.request("/boom");

    expect(res.status).toBe(500);
    expect(logs.lines.length).toBeGreaterThan(0);
    expect(logs.lines.join("\n")).not.toContain(MARKER);
    expect(await storedIssues()).not.toContain(MARKER);
  });

  test("an issue recorded with the error leaves the marker out of the log and the row", async () => {
    const logs = captureLogs();
    const recorder = issueRecorder(db, logs.logger, () => NOW);
    const err = await fail(db).catch((e: unknown) => e);

    await recorder.record({
      level: "error",
      source: "api",
      kind: "marker",
      message: errorMessage(err),
      err,
    });

    expect(logs.records().find((r) => r.kind === "marker")).toBeDefined();
    expect(logs.lines.join("\n")).not.toContain(MARKER);
    expect(await storedIssues()).not.toContain(MARKER);
  });

  test("a job whose apply fails on the database leaves the marker out of the log and the issue", async () => {
    const logs = captureLogs();
    const recorder = issueRecorder(db, logs.logger, () => NOW);
    const { app } = await testApp({ now: () => NOW, issues: recorder, logger: logs.logger });
    const failing = newRouter();
    failing.route(
      "/",
      jobRoutes(db, () => NOW, {
        issues: recorder,
        logger: logs.logger,
        apply: {
          ping: async (tx) => {
            await fail(tx as unknown as Db);
          },
        },
      }),
    );
    const worker = await createWorkerToken(db, "biff");
    await enqueue(db, "ping", { message: "hi" }, { now: NOW });
    const api = workerApi(
      { request: (path, init) => (path.startsWith("/jobs/") ? failing : app).request(path, init) },
      worker.token,
      { capabilities: ["job:ping"] },
    );
    const [job] = (await (await api.claim()).json()) as { id: string; leaseToken: string }[];
    if (!job) throw new Error("ping not claimed");

    const res = await api.complete(job.id, job.leaseToken, { echoed: "hi", at: "now" });

    expect(res.status).toBe(500);
    expect(logs.records().some((r) => r.kind === "apply:ping")).toBe(true);
    expect(logs.lines.join("\n")).not.toContain(MARKER);
    expect(await storedIssues()).not.toContain(MARKER);
  });
});
