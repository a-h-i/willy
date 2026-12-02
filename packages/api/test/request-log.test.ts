import { describe, expect, test } from "bun:test";
import { issueRecorder } from "../src/issues/record";
import { captureLogs, testApp, testDb } from "./helpers";

const UNKNOWN_ID = "00000000-0000-4000-8000-000000000000";

describe("request log", () => {
  test("a request logs one line with method, route pattern, status and duration", async () => {
    const logs = captureLogs();
    const { app } = await testApp({ logger: logs.logger });
    const res = await app.request(`/leads/${UNKNOWN_ID}`);
    const [line, ...rest] = logs.records();
    expect(rest).toEqual([]);
    expect(line).toMatchObject({
      level: 30,
      msg: "request",
      method: "GET",
      route: "/leads/:companyId",
      status: res.status,
      reqId: res.headers.get("x-request-id"),
    });
    expect(line?.durationMs).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(line)).not.toContain(UNKNOWN_ID);
  });

  test("worker routes log at debug", async () => {
    const CLAIM = `/workers/session/${crypto.randomUUID()}/claim`;
    const info = captureLogs("info");
    const infoApp = await testApp({ logger: info.logger });
    await infoApp.app.request(CLAIM, { method: "POST" });
    expect(info.records()).toEqual([]);

    const debug = captureLogs("debug");
    const debugApp = await testApp({ logger: debug.logger });
    await debugApp.app.request(CLAIM, { method: "POST" });
    expect(debug.records()).toMatchObject([
      { level: 20, route: "/workers/session/:id/claim", status: 401 },
    ]);
  });

  test("a failing route logs at error with the request id, and the response carries x-request-id", async () => {
    const logs = captureLogs("info");
    const { app } = await testApp({
      logger: logs.logger,
      issues: issueRecorder(await testDb(), logs.logger),
    });
    app.get("/boom", () => {
      throw new Error("boom");
    });
    const res = await app.request("/boom");
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "internal" });
    const reqId = res.headers.get("x-request-id");
    expect(reqId).toBeTruthy();
    const records = logs.records();
    expect(records).toMatchObject([
      { level: 50, reqId, kind: "http", msg: "boom", err: { message: "boom" } },
      { level: 50, reqId, msg: "request", status: 500 },
    ]);
  });

  test("an incoming x-request-id is kept", async () => {
    const logs = captureLogs();
    const { app } = await testApp({ logger: logs.logger });
    const res = await app.request("/health", { headers: { "x-request-id": "trace-42" } });
    expect(res.headers.get("x-request-id")).toBe("trace-42");
    expect(logs.records()).toMatchObject([{ reqId: "trace-42", route: "/health", level: 20 }]);
  });
});
