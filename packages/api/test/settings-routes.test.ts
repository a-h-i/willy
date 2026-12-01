import { beforeEach, describe, expect, test } from "bun:test";
import type { LlmSettings, RankingWeights } from "@willy/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { companies, jobs, services } from "../src/db/schema";
import { enqueueFit } from "../src/qualify/enqueue";
import { testApp } from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];

let app: App;
let db: Db;

const send = (method: string, path: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const NOW = new Date("2026-12-01T10:00:00Z");

async function queueFit(domain: string) {
  const [company] = await db.insert(companies).values({ domain, name: domain }).returning();
  const [service] = await db
    .insert(services)
    .values({ slug: `svc-${domain}`, name: "S", pitch: "p" })
    .returning();
  const queued = await db.transaction((tx) =>
    enqueueFit(tx, company?.id as string, service?.id as string, NOW, {
      priority: 0,
      expedite: false,
    }),
  );
  return queued.id;
}

beforeEach(async () => {
  ({ app, db } = await testApp());
});

describe("settings routes", () => {
  test("lead settings default to 21 days and keep a saved value", async () => {
    const read = async () => (await (await send("GET", "/settings/leads")).json()) as unknown;
    expect(await read()).toEqual({ probablyColdDays: 21 });
    expect((await send("PUT", "/settings/leads", { probablyColdDays: 30 })).status).toBe(200);
    expect(await read()).toEqual({ probablyColdDays: 30 });
  });

  test("ranking weights default, then round-trip", async () => {
    const initial = (await (await send("GET", "/settings/ranking")).json()) as RankingWeights;
    expect(initial.qualifyCutoff).toBe(50);
    const res = await send("PUT", "/settings/ranking", { ...initial, qualifyCutoff: 70 });
    expect(res.status).toBe(200);
    expect(
      ((await (await send("GET", "/settings/ranking")).json()) as RankingWeights).qualifyCutoff,
    ).toBe(70);
    expect((await send("PUT", "/settings/ranking", { qualifyCutoff: 101 })).status).toBe(400);
  });

  test("llm settings reject an unusable model name", async () => {
    const res = await send("PUT", "/settings/llm", {
      qualify: { provider: "ollama", model: "bad name!" },
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("invalid_model");
    const kept = (await (await send("GET", "/settings/llm")).json()) as LlmSettings;
    expect(kept.qualify.model).toBe("qwen3:32b");
  });

  test("a fragment over the cap is refused with 400 and the setting is unchanged", async () => {
    const res = await send("PUT", "/settings/llm", {
      qualify: { provider: "ollama", model: "qwen3:32b", fragment: "x".repeat(2001) },
    });
    expect(res.status).toBe(400);
    const kept = (await (await send("GET", "/settings/llm")).json()) as LlmSettings;
    expect(kept.qualify.fragment).toBe("");
  });

  test("saving llm settings touches no job rows", async () => {
    const queued = await queueFit("a.example");
    const leased = await queueFit("b.example");
    await db.update(jobs).set({ status: "leased" }).where(eq(jobs.id, leased));
    const before = await db.select().from(jobs).orderBy(jobs.id);

    const res = await send("PUT", "/settings/llm", {
      qualify: { provider: "ollama", model: "Llama3.1" },
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as LlmSettings).qualify.model).toBe("Llama3.1");

    expect(await db.select().from(jobs).orderBy(jobs.id)).toEqual(before);
    expect(before.map((j) => j.id).sort()).toEqual([queued, leased].sort());
  });
});
