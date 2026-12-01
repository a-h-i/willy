import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { testApp } from "./helpers";

describe("GET /metrics", () => {
  test("is 404 unless enabled", async () => {
    const { app } = await testApp();
    const res = await app.request("/metrics");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
  });

  test("when enabled it answers 200 as text/plain", async () => {
    const { app } = await testApp({ metrics: true });
    await app.request("/health");
    const res = await app.request("/metrics");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toStartWith("text/plain; version=0.0.4");
  });

  test("is refused for a host that is not allowed", async () => {
    const { app } = await testApp({ metrics: true });
    const res = await app.request("/metrics", { headers: { host: "evil.example" } });
    expect(res.status).toBe(403);
  });

  test("a history row with an unknown status does not break the scrape", async () => {
    const { app, db } = await testApp({ metrics: true });
    await db.execute(sql`
      WITH c AS (INSERT INTO companies (domain, name) VALUES ('loman.example', 'Loman Trading') RETURNING id)
      INSERT INTO lead_transitions (company_id, to_status, actor, at)
      SELECT id, 'retired', 'ghost', now() FROM c`);
    const res = await app.request("/metrics");
    expect(res.status).toBe(200);
  });
});
