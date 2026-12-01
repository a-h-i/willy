import { describe, expect, test } from "bun:test";
import { issueRecorder } from "../src/issues/record";
import { captureLogs, testApp, testDb } from "./helpers";

describe("app bootstrap", () => {
  test("GET /health reports ok", async () => {
    const { app } = await testApp();
    const res = await app.request("/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  test("GET /openapi.json serves the spec", async () => {
    const { app } = await testApp();
    const res = await app.request("/openapi.json");
    expect(res.status).toBe(200);
    expect(await res.json()).toHaveProperty("openapi");
  });
});

describe("cors", () => {
  test("a preflight from the configured web origin is allowed", async () => {
    const { app } = await testApp();
    const res = await app.request("/services", {
      method: "OPTIONS",
      headers: {
        Origin: "http://127.0.0.1:5173",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "content-type",
      },
    });
    expect(res.headers.get("access-control-allow-origin")).toBe("http://127.0.0.1:5173");
  });

  test("a preflight from another origin gets no allow header", async () => {
    const { app } = await testApp();
    const res = await app.request("/services", {
      method: "OPTIONS",
      headers: { Origin: "http://evil.example", "Access-Control-Request-Method": "POST" },
    });
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });
});

describe("error responses", () => {
  test("an unknown route answers 404 JSON", async () => {
    const { app } = await testApp();
    const res = await app.request("/nope");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
  });

  test("a malformed JSON body answers 400 JSON", async () => {
    const { app } = await testApp();
    const res = await app.request("/services", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not json",
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: "invalid_request",
      issues: [{ message: expect.any(String) }],
    });
  });

  test("an unexpected error answers 500 JSON and is logged", async () => {
    const logs = captureLogs();
    const { app } = await testApp({ issues: issueRecorder(await testDb(), logs.logger) });
    app.get("/boom", () => {
      throw new Error("boom");
    });
    const res = await app.request("/boom");
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "internal" });
    expect(logs.records()).toContainEqual(
      expect.objectContaining({ level: 50, err: expect.objectContaining({ message: "boom" }) }),
    );
  });
});
