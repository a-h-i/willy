import { describe, expect, test } from "bun:test";
import { testApp } from "./helpers";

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
