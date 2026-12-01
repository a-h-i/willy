import { describe, expect, test } from "bun:test";
import { asc } from "drizzle-orm";
import { issues } from "../src/db/schema";
import { issueRecorder } from "../src/issues/record";
import { createWorkerToken, revokeWorker } from "../src/workers/tokens";
import { captureLogs, testApp, testDb } from "./helpers";

async function setup() {
  const logs = captureLogs("debug");
  const { app, db } = await testApp({
    logger: logs.logger,
    issues: issueRecorder(await testDb(), logs.logger),
  });
  return { app, db };
}

const report = (token: string | null, body: unknown, host = "willy.lan:8787") =>
  ({
    method: "POST",
    headers: {
      host,
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  }) satisfies RequestInit;

const missingTool = { level: "warning", kind: "tool_missing", message: "httpx not found on PATH" };

const rows = (db: Awaited<ReturnType<typeof testDb>>) =>
  db.select().from(issues).orderBy(asc(issues.title));

describe("POST /workers/report", () => {
  test("a report with a valid token records a worker issue titled with the worker's name", async () => {
    const { app, db } = await setup();
    const { token } = await createWorkerToken(db, "gregor-box");
    const res = await app.request("/workers/report", report(token, missingTool));
    expect(res.status).toBe(204);
    expect(await rows(db)).toMatchObject([
      {
        level: "warning",
        source: "worker",
        kind: "tool_missing",
        title: "tool_missing: worker gregor-box: httpx not found on PATH",
        detail: { worker: "gregor-box" },
        count: 1,
      },
    ]);
  });

  test("the same report from two workers is two issues; repeated by one worker it counts up", async () => {
    const { app, db } = await setup();
    const a = await createWorkerToken(db, "worker-a");
    const b = await createWorkerToken(db, "worker-b");
    await app.request("/workers/report", report(a.token, missingTool));
    await app.request("/workers/report", report(a.token, missingTool));
    await app.request("/workers/report", report(b.token, missingTool));
    expect(await rows(db)).toMatchObject([
      { detail: { worker: "worker-a" }, count: 2 },
      { detail: { worker: "worker-b" }, count: 1 },
    ]);
  });

  test("no token and a revoked token are 401", async () => {
    const { app, db } = await setup();
    const { id, token } = await createWorkerToken(db, "gone");
    expect((await app.request("/workers/report", report(null, missingTool))).status).toBe(401);
    expect((await app.request("/workers/report", report("wly_nope", missingTool))).status).toBe(
      401,
    );
    await revokeWorker(db, id);
    expect((await app.request("/workers/report", report(token, missingTool))).status).toBe(401);
    expect(await rows(db)).toEqual([]);
  });

  test("an unknown kind or level and an empty, oversized or non-string message are 400", async () => {
    const { app, db } = await setup();
    const { token } = await createWorkerToken(db, "picky");
    const bad = [
      { ...missingTool, kind: "other" },
      { ...missingTool, level: "info" },
      { ...missingTool, message: "   " },
      { ...missingTool, message: "x".repeat(501) },
      { ...missingTool, message: 7 },
    ];
    for (const body of bad) {
      expect((await app.request("/workers/report", report(token, body))).status).toBe(400);
    }
    expect(await rows(db)).toEqual([]);
  });

  test("a body over 4 KB is 400 even when its fields are valid", async () => {
    const { app, db } = await setup();
    const { token } = await createWorkerToken(db, "chatty");
    const res = await app.request(
      "/workers/report",
      report(token, { ...missingTool, pad: "x".repeat(5000) }),
    );
    expect(res.status).toBe(400);
    expect(await rows(db)).toEqual([]);
  });

  test("credentials in a message are redacted", async () => {
    const { app, db } = await setup();
    const { token } = await createWorkerToken(db, "leaky");
    const message = "http://user:secret@ollama.example:11434 unreachable";
    await app.request(
      "/workers/report",
      report(token, { level: "warning", kind: "llm_unreachable", message }),
    );
    const [row] = await rows(db);
    expect(JSON.stringify(row)).not.toContain("secret");
  });

  test("the report route answers on any host", async () => {
    const { app, db } = await setup();
    const { token } = await createWorkerToken(db, "remote");
    const res = await app.request("/workers/report", report(token, missingTool, "evil.example"));
    expect(res.status).toBe(204);
  });

  test("the report request logs at debug", async () => {
    const info = captureLogs("info");
    const { app } = await testApp({ logger: info.logger });
    await app.request("/workers/report", report(null, missingTool));
    expect(info.records()).toEqual([]);
  });
});
