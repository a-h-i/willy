import { beforeEach, describe, expect, test } from "bun:test";
import type { LlmSettings, RankingWeights, ResolvedLlmSettings } from "@willy/shared";
import { eq, inArray } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { companies, jobs, services, settings, workers } from "../src/db/schema";
import { enqueueFit } from "../src/qualify/enqueue";
import { closeSession } from "../src/workers/sessions";
import { createWorkerToken } from "../src/workers/tokens";
import { sessionFor, testApp } from "./helpers";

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
      fit: { provider: "ollama", model: "bad name!" },
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("invalid_model");
    const kept = (await (await send("GET", "/settings/llm")).json()) as LlmSettings;
    expect(kept.fit.model).toBe("qwen3:32b");
  });

  test("a fragment over the cap is refused with 400 and the setting is unchanged", async () => {
    const res = await send("PUT", "/settings/llm", {
      fit: { provider: "ollama", model: "qwen3:32b", fragment: "x".repeat(2001) },
    });
    expect(res.status).toBe(400);
    const kept = (await (await send("GET", "/settings/llm")).json()) as LlmSettings;
    expect(kept.fit.fragment).toBe("");
  });

  const llm = async () =>
    (await (await send("GET", "/settings/llm")).json()) as ResolvedLlmSettings;

  test("the facts model defaults to the stored fit model", async () => {
    expect((await llm()).facts).toEqual({ provider: "ollama", model: "qwen3:32b" });
    const fit = { provider: "ollama", model: "qwen3:14b" };
    expect((await send("PUT", "/settings/llm", { fit })).status).toBe(200);
    expect((await llm()).facts).toEqual({ provider: "ollama", model: "qwen3:14b" });
  });

  test("saving the fit model keeps the facts model", async () => {
    const facts = { provider: "ollama" as const, model: "gemma3:27b" };
    const saved = await send("PUT", "/settings/llm", { facts });
    expect(saved.status).toBe(200);
    expect(((await saved.json()) as ResolvedLlmSettings).facts).toEqual(facts);

    const fit = { provider: "ollama" as const, model: "qwen3:14b", fragment: "Hartford only." };
    expect((await send("PUT", "/settings/llm", { fit })).status).toBe(200);
    expect(await llm()).toEqual({ fit, facts, factsRemote: DEFAULT_REMOTE, research: null });

    expect(
      (await send("PUT", "/settings/llm", { facts: { ...facts, model: "qwen3:8b" } })).status,
    ).toBe(200);
    expect(await llm()).toEqual({
      fit,
      facts: { ...facts, model: "qwen3:8b" },
      factsRemote: DEFAULT_REMOTE,
      research: null,
    });
  });

  test("the remote facts model is Gemini flash-lite by default", async () => {
    expect((await llm()).factsRemote).toEqual(DEFAULT_REMOTE);
  });

  test("a stored setting without the remote key takes the default, one set to null stays off", async () => {
    const fit = { provider: "ollama", model: "qwen3:14b", fragment: "" };
    await db.insert(settings).values({ key: "llmTasks", value: { fit } });
    expect((await llm()).factsRemote).toEqual(DEFAULT_REMOTE);

    await db
      .update(settings)
      .set({ value: { fit, factsRemote: null } })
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
    const fit = { provider: "ollama" as const, model: "qwen3:14b", fragment: "" };
    expect((await send("PUT", "/settings/llm", { fit })).status).toBe(200);
    expect(await llm()).toEqual({ fit, facts, factsRemote, research: null });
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
      { provider: "openai", model: "DeepSeek-V3" },
      { provider: "gemini", model: "" },
    ]) {
      expect((await send("PUT", "/settings/llm", { factsRemote: bad })).status).toBe(400);
    }
    const res = await send("PUT", "/settings/llm", {
      factsRemote: { provider: "gemini", model: "Bad Model!" },
    });
    expect(((await res.json()) as { error: string }).error).toBe("invalid_model");
    expect((await llm()).factsRemote).toEqual(factsRemote);
  });

  test("the research model is set and cleared through the LLM settings", async () => {
    expect((await llm()).research).toBeNull();
    const research = { provider: "deepseek" as const, model: "deepseek-flash" };
    const saved = await send("PUT", "/settings/llm", { research });
    expect(saved.status).toBe(200);
    expect(((await saved.json()) as ResolvedLlmSettings).research).toEqual(research);
    expect((await llm()).research).toEqual(research);

    const cleared = await send("PUT", "/settings/llm", { research: null });
    expect(((await cleared.json()) as ResolvedLlmSettings).research).toBeNull();
    expect((await llm()).research).toBeNull();

    const bad = await send("PUT", "/settings/llm", {
      research: { provider: "deepseek", model: "" },
    });
    expect(bad.status).toBe(400);
    const body = (await bad.json()) as { error: unknown; issues: { path: string[] }[] };
    expect(body.error).toBeDefined();
    expect(body.issues.map((i) => i.path.join("."))).toContain("research.model");

    for (const research of [
      { provider: "gemini", model: "gemini-3.5-flash" },
      { provider: "ollama", model: "qwen3:32b" },
    ]) {
      const refused = await send("PUT", "/settings/llm", { research });
      expect(refused.status).toBe(400);
      expect(((await refused.json()) as { error: string }).error).toBe("invalid_model");
    }
    expect((await llm()).research).toBeNull();
  });

  test("a traits model is saved, read back, and null returns it to unset", async () => {
    const research = { provider: "deepseek" as const, model: "deepseek-flash" };
    const traits = { provider: "anthropic" as const, model: "claude-haiku-5-5" };
    expect((await send("PUT", "/settings/llm", { research })).status).toBe(200);
    expect("traits" in (await llm())).toBe(false);

    const saved = await send("PUT", "/settings/llm", { traits });
    expect(saved.status).toBe(200);
    expect(((await saved.json()) as ResolvedLlmSettings).traits).toEqual(traits);
    expect((await llm()).traits).toEqual(traits);

    const cleared = await send("PUT", "/settings/llm", { traits: null });
    expect(cleared.status).toBe(200);
    expect("traits" in ((await cleared.json()) as object)).toBe(false);
    expect("traits" in (await llm())).toBe(false);

    const bad = await send("PUT", "/settings/llm", {
      traits: { provider: "gemini", model: "Bad Model!" },
    });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toBe("invalid_model");
  });

  test("a traits model with research None is refused under traits and nothing changes", async () => {
    const traits = { provider: "anthropic" as const, model: "claude-haiku-5-5" };
    const before = await llm();
    const refused = await send("PUT", "/settings/llm", { traits });
    expect(refused.status).toBe(400);
    const body = (await refused.json()) as {
      error: string;
      issues: { path: string[]; message: string }[];
    };
    expect(body.error).toBe("invalid_request");
    expect(body.issues.map((i) => i.path)).toEqual([["traits"]]);
    expect(await llm()).toEqual(before);

    const research = { provider: "deepseek" as const, model: "deepseek-flash" };
    const both = await send("PUT", "/settings/llm", { research: null, traits });
    expect(both.status).toBe(400);
    expect(await llm()).toEqual(before);
    expect((await send("PUT", "/settings/llm", { research, traits })).status).toBe(200);
  });

  test("clearing research also clears the traits model", async () => {
    const research = { provider: "deepseek" as const, model: "deepseek-flash" };
    const traits = { provider: "anthropic" as const, model: "claude-haiku-5-5" };
    await send("PUT", "/settings/llm", { research, traits });
    expect((await llm()).traits).toEqual(traits);

    const cleared = await send("PUT", "/settings/llm", { research: null });
    expect(cleared.status).toBe(200);
    expect((await llm()).research).toBeNull();
    expect("traits" in (await llm())).toBe(false);

    await send("PUT", "/settings/llm", { research });
    expect("traits" in (await llm())).toBe(false);
  });

  test("an Anthropic or DeepSeek research model is saved; an OpenAI-compatible one is refused with invalid_model", async () => {
    for (const research of [
      { provider: "anthropic" as const, model: "claude-sonnet-5-5" },
      { provider: "deepseek" as const, model: "deepseek-flash" },
    ]) {
      const saved = await send("PUT", "/settings/llm", { research });
      expect(saved.status).toBe(200);
      expect((await llm()).research).toEqual(research);
    }
    const refused = await send("PUT", "/settings/llm", {
      research: { provider: "openai", model: "deepseek-flash" },
    });
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: string }).error).toBe("invalid_model");
    expect((await llm()).research).toEqual({ provider: "deepseek", model: "deepseek-flash" });
  });

  test("an OpenAI-compatible or Ollama remote facts model is saved and read back", async () => {
    for (const factsRemote of [
      { provider: "openai" as const, model: "deepseek-flash" },
      { provider: "ollama" as const, model: "qwen3:8b" },
    ]) {
      const res = await send("PUT", "/settings/llm", { factsRemote });
      expect(res.status).toBe(200);
      expect((await llm()).factsRemote).toEqual(factsRemote);
    }
  });

  test("an invalid facts model is refused with invalid_model", async () => {
    const res = await send("PUT", "/settings/llm", {
      facts: { provider: "ollama", model: "bad name!" },
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("invalid_model");
    expect((await llm()).facts.model).toBe("qwen3:32b");
    const openai = await send("PUT", "/settings/llm", {
      facts: { provider: "openai", model: "DeepSeek-V3" },
    });
    expect(openai.status).toBe(400);
    expect(((await openai.json()) as { error: string }).error).toBe("invalid_model");
    expect((await llm()).facts).toEqual({ provider: "ollama", model: "qwen3:32b" });
  });

  test("an OpenAI-compatible or Gemini fit model is saved and read back", async () => {
    for (const fit of [
      { provider: "openai" as const, model: "deepseek-chat", fragment: "" },
      { provider: "gemini" as const, model: "gemini-3.5-flash-lite", fragment: "" },
    ]) {
      const res = await send("PUT", "/settings/llm", { fit });
      expect(res.status).toBe(200);
      expect((await llm()).fit).toEqual(fit);
    }
  });

  test("an OpenAI-compatible model name that is not its own capability is refused with invalid_model", async () => {
    for (const model of ["DeepSeek-V3", "ft:a:b"]) {
      const res = await send("PUT", "/settings/llm", { fit: { provider: "openai", model } });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("invalid_model");
    }
    expect((await llm()).fit).toEqual({ provider: "ollama", model: "qwen3:32b", fragment: "" });
  });

  const QWEN = "llm:ollama:qwen3:32b";
  const OPTIONS = { temperature: 0, numCtx: 16384 };

  async function queueFactsStep(flowNode: "pages" | "search-local") {
    const [row] = await db
      .insert(jobs)
      .values({
        type: "llm_extract",
        payload: { model: { provider: "ollama", model: "qwen3:32b", options: OPTIONS } },
        requires: ["job:llm_extract", QWEN],
        status: "queued",
        maxAttempts: 3,
        flowNode,
        runAfter: NOW,
      })
      .returning({ id: jobs.id });
    return row?.id as string;
  }

  test("a fit model moved to openai keeps the facts model and the queued pages and search-local steps keep their requirement", async () => {
    const ids = [await queueFactsStep("pages"), await queueFactsStep("search-local")];
    const fit = { provider: "openai", model: "deepseek-chat", fragment: "" };
    expect((await send("PUT", "/settings/llm", { fit })).status).toBe(200);

    expect((await llm()).facts).toEqual({ provider: "ollama", model: "qwen3:32b" });
    const steps = await db.select().from(jobs).where(inArray(jobs.id, ids));
    expect(steps).toHaveLength(2);
    for (const step of steps) {
      expect(step.requires).toContain(QWEN);
      expect((step.payload as { model: { model: string } }).model.model).toBe("qwen3:32b");
    }
  });

  test("a facts model saved as openai is stored and moves the queued local facts steps, leaving leased ones", async () => {
    const ids = [await queueFactsStep("pages"), await queueFactsStep("search-local")];
    const leased = await queueFactsStep("pages");
    await db.update(jobs).set({ status: "leased" }).where(eq(jobs.id, leased));
    const facts = { provider: "openai" as const, model: "deepseek-flash" };

    const res = await send("PUT", "/settings/llm", { facts });
    expect(res.status).toBe(200);
    expect(((await res.json()) as ResolvedLlmSettings).facts).toEqual(facts);
    expect((await llm()).facts).toEqual(facts);

    const steps = await db.select().from(jobs).where(inArray(jobs.id, ids));
    expect(steps).toHaveLength(2);
    for (const step of steps) {
      expect(step.status).toBe("queued");
      expect(step.requires).toEqual(["job:llm_extract", "llm:openai:deepseek-flash"]);
      expect(step.payload).toEqual({ model: { ...facts, options: OPTIONS } });
    }
    const [held] = await db.select().from(jobs).where(eq(jobs.id, leased));
    expect(held?.requires).toContain(QWEN);
    expect(held?.payload).toEqual({
      model: { provider: "ollama", model: "qwen3:32b", options: OPTIONS },
    });
  });

  test("a fit model other than the default moved to openai keeps its facts model", async () => {
    const local = { provider: "ollama", model: "qwen3:14b", fragment: "" };
    expect((await send("PUT", "/settings/llm", { fit: local })).status).toBe(200);
    const fit = { provider: "openai", model: "deepseek-chat", fragment: "" };
    expect((await send("PUT", "/settings/llm", { fit })).status).toBe(200);
    expect((await llm()).facts).toEqual({ provider: "ollama", model: "qwen3:14b" });
  });

  test("the Ollama fallback applies only while no facts model is saved", async () => {
    const local = { provider: "ollama", model: "qwen3:14b", fragment: "" };
    expect((await send("PUT", "/settings/llm", { fit: local })).status).toBe(200);
    const openai = { provider: "openai", model: "deepseek-chat", fragment: "" };
    expect((await send("PUT", "/settings/llm", { fit: openai })).status).toBe(200);
    expect((await llm()).facts).toEqual({ provider: "ollama", model: "qwen3:14b" });

    const facts = { provider: "gemini" as const, model: "gemini-3.5-flash-lite" };
    expect((await send("PUT", "/settings/llm", { facts })).status).toBe(200);
    const gemini = { provider: "gemini", model: "gemini-2.5-flash", fragment: "" };
    expect((await send("PUT", "/settings/llm", { fit: gemini })).status).toBe(200);
    expect((await llm()).facts).toEqual(facts);
  });

  test("stored settings with a non-Ollama fit and no facts model resolve the facts model to the default Ollama model", async () => {
    await db.insert(settings).values({
      key: "llmTasks",
      value: { fit: { provider: "openai", model: "deepseek-chat", fragment: "" } },
    });
    expect((await llm()).facts).toEqual({ provider: "ollama", model: "qwen3:32b" });
  });

  test("the offered models are the llm models of live sessions, by provider and name", async () => {
    const live = (await createWorkerToken(db, "live")).id;
    await sessionFor(db, live, ["net", "llm:openai:deepseek-chat", "llm:ollama:qwen3:32b"]);
    await sessionFor(db, live, ["llm:gemini:gemini-test-flash", "llm:ollama:qwen3:32b"]);
    const ended = await sessionFor(db, live, ["llm:ollama:gemma3:27b"]);
    await closeSession(db, live, ended.id, new Date());
    const revoked = (await createWorkerToken(db, "revoked")).id;
    await sessionFor(db, revoked, ["llm:openai:deepseek-v4-pro"]);
    await db.update(workers).set({ revokedAt: new Date() }).where(eq(workers.id, revoked));

    const res = await send("GET", "/settings/llm/models");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([
      { provider: "gemini", model: "gemini-test-flash", search: false },
      { provider: "ollama", model: "qwen3:32b", search: false },
      { provider: "openai", model: "deepseek-chat", search: false },
    ]);
  });

  test("offered models fold the search capability into a flag", async () => {
    const live = (await createWorkerToken(db, "live")).id;
    await sessionFor(db, live, [
      "llm:deepseek:deepseek-flash",
      "llm:deepseek:deepseek-flash:search",
    ]);

    const res = await send("GET", "/settings/llm/models");
    expect(await res.json()).toEqual([
      { provider: "deepseek", model: "deepseek-flash", search: true },
    ]);
  });

  test("deepseek and anthropic search capabilities fold into the flag", async () => {
    const live = (await createWorkerToken(db, "live")).id;
    await sessionFor(db, live, [
      "llm:anthropic:claude-sonnet-5-5",
      "llm:anthropic:claude-sonnet-5-5:search",
    ]);
    await sessionFor(db, live, ["llm:deepseek:deepseek-flash:search"]);

    const res = await send("GET", "/settings/llm/models");
    expect(await res.json()).toEqual([
      { provider: "anthropic", model: "claude-sonnet-5-5", search: true },
      { provider: "deepseek", model: "deepseek-flash", search: true },
    ]);
  });

  test("an ollama tag named search stays a model", async () => {
    const live = (await createWorkerToken(db, "live")).id;
    await sessionFor(db, live, ["llm:ollama:qwen3:search"]);

    const res = await send("GET", "/settings/llm/models");
    expect(await res.json()).toEqual([
      { provider: "ollama", model: "qwen3:search", search: false },
    ]);
  });

  test("the fit model is saved under fit and read back", async () => {
    const fit = { provider: "anthropic" as const, model: "claude-sonnet-5-5", fragment: "Ohio." };
    const res = await send("PUT", "/settings/llm", { fit });
    expect(res.status).toBe(200);
    expect(((await res.json()) as ResolvedLlmSettings).fit).toEqual(fit);
    expect((await llm()).fit).toEqual(fit);
  });

  test("a patch carrying qualify is an unknown key: it changes nothing, like any other unknown key", async () => {
    const before = await llm();
    const qualify = { provider: "openai", model: "deepseek-chat", fragment: "x" };
    for (const body of [{ qualify }, { nonsense: qualify }]) {
      const res = await send("PUT", "/settings/llm", body);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(before);
    }
    expect(await llm()).toEqual(before);
    expect(Object.keys(await llm())).not.toContain("qualify");
  });

  test("saving llm settings touches no job rows", async () => {
    const queued = await queueFit("a.example");
    const leased = await queueFit("b.example");
    await db.update(jobs).set({ status: "leased" }).where(eq(jobs.id, leased));
    const before = await db.select().from(jobs).orderBy(jobs.id);

    const res = await send("PUT", "/settings/llm", {
      fit: { provider: "ollama", model: "Llama3.1" },
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as LlmSettings).fit.model).toBe("Llama3.1");

    expect(await db.select().from(jobs).orderBy(jobs.id)).toEqual(before);
    expect(before.map((j) => j.id).sort()).toEqual([queued, leased].sort());
  });
});
