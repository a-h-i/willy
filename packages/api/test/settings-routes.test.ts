import { beforeEach, describe, expect, test } from "bun:test";
import type { LlmSettings, RankingWeights, ResolvedLlmSettings } from "@willy/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { companies, jobs, services, settings } from "../src/db/schema";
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

const DEFAULT_REMOTE = { provider: "gemini", model: "gemini-3.5-flash-lite" } as const;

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
      trigger: "first",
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
    expect(await read()).toEqual({
      probablyColdDays: 21,
      postSearch: false,
      postRetentionDays: 365,
    });
    expect((await send("PUT", "/settings/leads", { probablyColdDays: 30 })).status).toBe(200);
    expect(await read()).toEqual({
      probablyColdDays: 30,
      postSearch: false,
      postRetentionDays: 365,
    });
  });

  test("postSearch defaults to off and round-trips", async () => {
    const read = async () => (await (await send("GET", "/settings/leads")).json()) as unknown;
    expect(await read()).toMatchObject({ postSearch: false });
    const res = await send("PUT", "/settings/leads", { postSearch: true });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      probablyColdDays: 21,
      postSearch: true,
      postRetentionDays: 365,
    });
    expect(await read()).toMatchObject({ probablyColdDays: 21, postSearch: true });
  });

  test("saving probably-cold days keeps postSearch", async () => {
    await send("PUT", "/settings/leads", { postSearch: true });
    await send("PUT", "/settings/leads", { probablyColdDays: 40 });
    const read = (await (await send("GET", "/settings/leads")).json()) as unknown;
    expect(read).toMatchObject({ probablyColdDays: 40, postSearch: true });
  });

  test("postRetentionDays defaults to 365 and refuses 29 and 3651", async () => {
    const read = async () =>
      (await (await send("GET", "/settings/leads")).json()) as { postRetentionDays: number };
    expect((await read()).postRetentionDays).toBe(365);
    expect((await send("PUT", "/settings/leads", { postRetentionDays: 29 })).status).toBe(400);
    expect((await send("PUT", "/settings/leads", { postRetentionDays: 3651 })).status).toBe(400);
    expect((await send("PUT", "/settings/leads", { postRetentionDays: 30 })).status).toBe(200);
    expect((await read()).postRetentionDays).toBe(30);
    expect((await send("PUT", "/settings/leads", { postRetentionDays: 3650 })).status).toBe(200);
    expect((await read()).postRetentionDays).toBe(3650);
  });

  test("saving the retention keeps postSearch", async () => {
    await send("PUT", "/settings/leads", { postSearch: true });
    await send("PUT", "/settings/leads", { postRetentionDays: 90 });
    const read = (await (await send("GET", "/settings/leads")).json()) as unknown;
    expect(read).toEqual({ probablyColdDays: 21, postSearch: true, postRetentionDays: 90 });
  });

  test("saving another lead setting keeps postRetentionDays", async () => {
    await send("PUT", "/settings/leads", { postRetentionDays: 90 });
    await send("PUT", "/settings/leads", { probablyColdDays: 40 });
    await send("PUT", "/settings/leads", { postSearch: true });
    const read = (await (await send("GET", "/settings/leads")).json()) as unknown;
    expect(read).toEqual({ probablyColdDays: 40, postSearch: true, postRetentionDays: 90 });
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

  const llm = async () =>
    (await (await send("GET", "/settings/llm")).json()) as ResolvedLlmSettings;

  test("the facts model defaults to the stored qualify model", async () => {
    expect((await llm()).facts).toEqual({ provider: "ollama", model: "qwen3:32b" });
    const qualify = { provider: "ollama", model: "qwen3:14b" };
    expect((await send("PUT", "/settings/llm", { qualify })).status).toBe(200);
    expect((await llm()).facts).toEqual({ provider: "ollama", model: "qwen3:14b" });
  });

  test("saving the qualify model keeps the facts model", async () => {
    const facts = { provider: "ollama" as const, model: "gemma3:27b" };
    const saved = await send("PUT", "/settings/llm", { facts });
    expect(saved.status).toBe(200);
    expect(((await saved.json()) as ResolvedLlmSettings).facts).toEqual(facts);

    const qualify = { provider: "ollama" as const, model: "qwen3:14b", fragment: "Hartford only." };
    expect((await send("PUT", "/settings/llm", { qualify })).status).toBe(200);
    expect(await llm()).toEqual({ qualify, facts, factsRemote: DEFAULT_REMOTE });

    expect(
      (await send("PUT", "/settings/llm", { facts: { ...facts, model: "qwen3:8b" } })).status,
    ).toBe(200);
    expect(await llm()).toEqual({
      qualify,
      facts: { ...facts, model: "qwen3:8b" },
      factsRemote: DEFAULT_REMOTE,
    });
  });

  test("the remote facts model is Gemini flash-lite by default", async () => {
    expect((await llm()).factsRemote).toEqual(DEFAULT_REMOTE);
  });

  test("a stored setting without the remote key takes the default, one set to null stays off", async () => {
    const qualify = { provider: "ollama", model: "qwen3:14b", fragment: "" };
    await db.insert(settings).values({ key: "llmTasks", value: { qualify } });
    expect((await llm()).factsRemote).toEqual(DEFAULT_REMOTE);

    await db
      .update(settings)
      .set({ value: { qualify, factsRemote: null } })
      .where(eq(settings.key, "llmTasks"));
    expect((await llm()).factsRemote).toBeNull();
  });

  test("saving the facts model keeps the remote model", async () => {
    const factsRemote = { provider: "gemini" as const, model: "gemini-2.5-flash" };
    const saved = await send("PUT", "/settings/llm", { factsRemote });
    expect(saved.status).toBe(200);
    expect(((await saved.json()) as ResolvedLlmSettings).factsRemote).toEqual(factsRemote);

    const facts = { provider: "ollama" as const, model: "qwen3:8b" };
    expect((await send("PUT", "/settings/llm", { facts })).status).toBe(200);
    const qualify = { provider: "ollama" as const, model: "qwen3:14b", fragment: "" };
    expect((await send("PUT", "/settings/llm", { qualify })).status).toBe(200);
    expect(await llm()).toEqual({ qualify, facts, factsRemote });
  });

  test("clearing the remote facts model unsets it", async () => {
    const factsRemote = { provider: "gemini" as const, model: "gemini-2.5-flash" };
    await send("PUT", "/settings/llm", { factsRemote });
    expect((await send("PUT", "/settings/llm", { factsRemote: null })).status).toBe(200);
    expect((await llm()).factsRemote).toBeNull();
  });

  test("a remote facts model that is not a model name is refused and the setting is unchanged", async () => {
    const factsRemote = { provider: "gemini" as const, model: "gemini-2.5-flash" };
    await send("PUT", "/settings/llm", { factsRemote });
    for (const bad of [
      { provider: "gemini", model: "Bad Model!" },
      { provider: "gemini", model: "" },
      { provider: "ollama", model: "qwen3:8b" },
    ]) {
      expect((await send("PUT", "/settings/llm", { factsRemote: bad })).status).toBe(400);
    }
    expect((await llm()).factsRemote).toEqual(factsRemote);
  });

  test("an invalid facts model is refused with invalid_model", async () => {
    const res = await send("PUT", "/settings/llm", {
      facts: { provider: "ollama", model: "bad name!" },
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("invalid_model");
    expect((await llm()).facts.model).toBe("qwen3:32b");
    const remote = await send("PUT", "/settings/llm", {
      facts: { provider: "gemini", model: "gemini-2.5-flash" },
    });
    expect(remote.status).toBe(400);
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
