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
