import { describe, expect, test } from "bun:test";
import { asc } from "drizzle-orm";
import { issues } from "../src/db/schema";
import { issueRecorder } from "../src/issues/record";
import { createWorkerToken, revokeWorker } from "../src/workers/tokens";
import { captureLogs, IDENTIFY, testApp, testDb } from "./helpers";

async function setup() {
  sessions = new Map();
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

const quota = (time: string, capability = "search:tavily") => ({
  level: "warning",
  kind: "quota_exhausted",
  capability,
  message: `${capability} quota exhausted; cooling until ${time} UTC`,
});

const rows = (db: Awaited<ReturnType<typeof testDb>>) =>
  db.select().from(issues).orderBy(asc(issues.title));

let sessions = new Map<string, string>();

/** Posts a report under a session of the token, identifying it on first use. */
async function reportAs(
  app: Awaited<ReturnType<typeof testApp>>["app"],
  token: string | null,
  body: unknown,
  host?: string,
  instance = IDENTIFY.instance,
) {
  let session = token ? sessions.get(`${token} ${instance}`) : undefined;
  if (token && !session) {
    const res = await app.request("/workers/session", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ ...IDENTIFY, instance }),
    });
    if (res.status === 201) {
      session = ((await res.json()) as { sessionId: string }).sessionId;
      sessions.set(`${token} ${instance}`, session);
    }
  }
  return app.request(
    `/workers/session/${session ?? crypto.randomUUID()}/report`,
    report(token, body, host),
  );
}

describe("POST /workers/session/{id}/report", () => {
  test("a report with a valid token records a worker issue titled with the worker's name", async () => {
    const { app, db } = await setup();
    const { token } = await createWorkerToken(db, "gregor-box");
    const res = await reportAs(app, token, missingTool);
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
    await reportAs(app, a.token, missingTool);
    await reportAs(app, a.token, missingTool);
    await reportAs(app, b.token, missingTool);
    expect(await rows(db)).toMatchObject([
      { detail: { worker: "worker-a" }, count: 2 },
      { detail: { worker: "worker-b" }, count: 1 },
    ]);
  });

  test("a quota_exhausted report with a capability records one warning issue with the worker and the capability in its detail", async () => {
    const { app, db } = await setup();
    const { token } = await createWorkerToken(db, "w");
    const res = await reportAs(app, token, quota("14:32"));
    expect(res.status).toBe(204);
    expect(await rows(db)).toMatchObject([
      {
        level: "warning",
        source: "worker",
        kind: "quota_exhausted",
        title: "quota_exhausted: worker w: search:tavily quota exhausted; cooling until 14:32 UTC",
        detail: { worker: "w", capability: "search:tavily" },
        count: 1,
      },
    ]);
  });

  test("repeats with different times count up on one issue", async () => {
    const { app, db } = await setup();
    const { token } = await createWorkerToken(db, "w");
    await reportAs(app, token, quota("14:32"));
    await reportAs(app, token, quota("15:07"));
    expect(await rows(db)).toMatchObject([{ count: 2 }]);
  });

  test("the same report for another capability is a second issue", async () => {
    const { app, db } = await setup();
    const { token } = await createWorkerToken(db, "w");
    await reportAs(app, token, quota("14:32"));
    await reportAs(app, token, quota("14:32", "search:brave"));
    expect(await rows(db)).toMatchObject([
      { detail: { capability: "search:brave" }, count: 1 },
      { detail: { capability: "search:tavily" }, count: 1 },
    ]);
  });

  test("the same report from another worker is a second issue", async () => {
    const { app, db } = await setup();
    const a = await createWorkerToken(db, "w");
    const b = await createWorkerToken(db, "x");
    await reportAs(app, a.token, quota("14:32"));
    await reportAs(app, b.token, quota("14:32"));
    expect(await rows(db)).toMatchObject([
      { detail: { worker: "w" }, count: 1 },
      { detail: { worker: "x" }, count: 1 },
    ]);
  });

  test("a capability that is not a valid capability is 400", async () => {
    const { app, db } = await setup();
    const { token } = await createWorkerToken(db, "w");
    const res = await reportAs(app, token, quota("14:32", "Not A Cap!"));
    expect(res.status).toBe(400);
    expect(await rows(db)).toEqual([]);
  });

  test("a report without a capability keeps its scope", async () => {
    const { app, db } = await setup();
    const { token } = await createWorkerToken(db, "w");
    await reportAs(app, token, missingTool);
    await reportAs(app, token, missingTool);
    const all = await rows(db);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ count: 2, detail: { worker: "w" } });
    expect(all[0]?.detail).toEqual({ worker: "w", instance: IDENTIFY.instance });
  });

  test("no token and a revoked token are 401", async () => {
    const { app, db } = await setup();
    const { id, token } = await createWorkerToken(db, "gone");
    expect((await reportAs(app, token, { ...missingTool, kind: "other" })).status).toBe(400);
    expect((await reportAs(app, null, missingTool)).status).toBe(401);
    expect((await reportAs(app, "wly_nope", missingTool)).status).toBe(401);
    await revokeWorker(db, id, new Date());
    expect((await reportAs(app, token, missingTool)).status).toBe(401);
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
      expect((await reportAs(app, token, body)).status).toBe(400);
    }
    expect(await rows(db)).toEqual([]);
  });

  test("a body over 4 KB is 400 even when its fields are valid", async () => {
    const { app, db } = await setup();
    const { token } = await createWorkerToken(db, "chatty");
    const res = await reportAs(app, token, { ...missingTool, pad: "x".repeat(5000) });
    expect(res.status).toBe(400);
    expect(await rows(db)).toEqual([]);
  });

  test("credentials in a message are redacted", async () => {
    const { app, db } = await setup();
    const { token } = await createWorkerToken(db, "leaky");
    const message = "http://user:secret@ollama.example:11434 unreachable";
    await reportAs(app, token, { level: "warning", kind: "llm_unreachable", message });
    const [row] = await rows(db);
    expect(JSON.stringify(row)).not.toContain("secret");
  });

  test("the report route answers on any host", async () => {
    const { app, db } = await setup();
    const { token } = await createWorkerToken(db, "remote");
    const res = await reportAs(app, token, missingTool, "evil.example");
    expect(res.status).toBe(204);
  });

  test("the report request logs at debug", async () => {
    const info = captureLogs("info");
    const { app } = await testApp({ logger: info.logger });
    await reportAs(app, null, missingTool);
    expect(info.records()).toEqual([]);
  });

  test("one issue per token and capability across two sessions", async () => {
    const { app, db } = await setup();
    const { token } = await createWorkerToken(db, "w");
    await reportAs(app, token, quota("14:32"), undefined, "box:1");
    await reportAs(app, token, quota("14:40"), undefined, "box:2");
    expect(sessions.size).toBe(2);
    expect(await rows(db)).toMatchObject([
      { count: 2, detail: { worker: "w", capability: "search:tavily", instance: "box:2" } },
    ]);
  });
});
