import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { Hono } from "hono";
import { asOfHeader } from "../src/live/as-of";
import { testApp, testDb } from "./helpers";

const ORIGIN = "http://127.0.0.1:5173";

describe("X-Willy-As-Of", () => {
  test("an X-Willy-As-Of header is readable by a cross-origin request with credentials", async () => {
    const { app } = await testApp({ webOrigin: ORIGIN });
    const res = await app.request("/leads/ready", { headers: { origin: ORIGIN } });
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-credentials")).toBe("true");
    expect(res.headers.get("access-control-expose-headers")).toContain("X-Willy-As-Of");
    expect(res.headers.get("x-willy-as-of")).toMatch(/^\d{4}-\d\d-\d\dT[\d:]+\.\d{3}Z$/);
  });

  test("the header is taken before the handler reads", async () => {
    const db = await testDb();
    const probe = new Hono();
    probe.get("/", asOfHeader(db), async (c) => {
      await Bun.sleep(5);
      const [row] = await db.execute<{ at: string }>(
        sql`select to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as at`,
      );
      return c.json({ readAt: row?.at });
    });
    const res = await probe.request("/");
    const { readAt } = (await res.json()) as { readAt: string };
    const asOf = res.headers.get("x-willy-as-of") as string;
    expect(new Date(asOf).getTime()).toBeLessThan(new Date(readAt).getTime());
  });

  test("every live-read route carries the header", async () => {
    const { app } = await testApp();
    for (const path of [
      "/leads/ready",
      "/leads/contacted",
      "/leads/in-talks",
      "/leads/older",
      "/pipelines",
      "/pipelines/queue",
      "/workers",
      "/issues",
      "/sources",
    ]) {
      const res = await app.request(path);
      expect(res.status).toBe(200);
      expect(res.headers.get("x-willy-as-of")).not.toBeNull();
    }
  });
});
