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
  if (!("id" in queued)) throw new Error("fit not queued");
  return queued.id;
}

const jobOf = async (id: string) => {
  const [row] = await db.select().from(jobs).where(eq(jobs.id, id));
  if (!row) throw new Error("job missing");
  return { model: (row.payload as { model: string }).model, requires: [...row.requires].sort() };
};

beforeEach(async () => {
  ({ app, db } = await testApp());
});

describe("settings routes", () => {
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

  test("saving llm settings points queued fit jobs at the new model and leaves leased ones", async () => {
    const queued = await queueFit("a.example");
    const leased = await queueFit("b.example");
    await db.update(jobs).set({ status: "leased" }).where(eq(jobs.id, leased));

    const res = await send("PUT", "/settings/llm", {
      qualify: { provider: "ollama", model: "Llama3.1" },
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as LlmSettings).qualify.model).toBe("Llama3.1");

    expect(await jobOf(queued)).toEqual({
      model: "Llama3.1",
      requires: ["job:qualify_fit", "llm", "llm:ollama:llama3.1:latest"],
    });
    expect(await jobOf(leased)).toEqual({
      model: "qwen3:32b",
      requires: ["job:qualify_fit", "llm", "llm:ollama:qwen3:32b"],
    });
  });
});
