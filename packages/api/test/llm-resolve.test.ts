import { beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  buildQualifyPrompt,
  DEFAULT_LLM_SETTINGS,
  GUIDANCE_CLOSE,
  GUIDANCE_OPEN,
  JOBS,
  type LeaseLlm,
  type LlmStatus,
  QUALIFY_PROMPT_VERSION,
  type QualifyFitPayload,
  qualifyOutputSchema,
} from "@willy/shared";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../src/db/client";
import { companies, jobs, services, settings } from "../src/db/schema";
import { enqueue, reapExpired } from "../src/jobs/queue";
import { llmResolver } from "../src/llm/resolve";
import { enqueueFit } from "../src/qualify/enqueue";
import { closeSession } from "../src/workers/sessions";
import { createWorkerToken } from "../src/workers/tokens";
import { claimFor, sessionFor, testApp } from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];

let app: App;
let db: Db;
let workerId: string;

const t = new Date("2026-12-01T10:00:00Z");
const LLM_CAPS = ["llm:ollama:qwen3:32b", "job:qualify_fit"];
const LEASE: LeaseLlm = {
  provider: "ollama",
  model: "qwen3:32b",
  options: { temperature: 0, numCtx: 16384 },
  fragments: [],
  promptVersion: QUALIFY_PROMPT_VERSION,
};
const FRAGMENT = "Willy's territory is New England.";

/** A fit payload with two signals and a page, as a dossier holds them. */
function fitPayload(serviceId: string): QualifyFitPayload {
  return {
    companyId: crypto.randomUUID(),
    serviceId,
    service: {
      name: "Hartford territory",
      pitch: "We open new territory.",
      targetSignals: ["mail on Google"],
      disqualifiers: ["already sells in Boston"],
    },
    dossier: {
      company: { name: "Loman Brothers", domain: "loman.example", facts: {}, sourceFacts: [] },
      signals: [
        {
          ref: "s1",
          key: "mx_provider:google",
          step: "dns",
          type: "mx_provider",
          value: { provider: "Google" },
          url: "https://loman.example",
          strength: "medium",
          evidence: "MX 1 aspmx.l.google.example",
          observedAt: "2026-12-01T08:00:00.000Z",
          firstSeenAt: "2026-12-01T08:00:00.000Z",
        },
        {
          ref: "s2",
          key: "tech:rails",
          step: "http",
          type: "tech",
          value: { name: "Rails" },
          url: "https://loman.example",
          strength: "weak",
          observedAt: "2026-12-01T08:30:00.000Z",
          firstSeenAt: "2026-12-01T08:30:00.000Z",
        },
      ],
      ruleMatches: [],
      pages: [
        {
          ref: "p1",
          url: "https://loman.example/about",
          kind: "about",
          excerpt: "Loman Brothers sells on a smile and a shoeshine.",
          fetchedAt: "2026-12-01T08:00:00.000Z",
        },
      ],
    },
  };
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

const setQualify = (model: string, fragment = "") =>
  send("PUT", "/settings/llm", { qualify: { provider: "ollama", model, fragment } });

const send = (method: string, path: string, body?: unknown, token?: string) =>
  app.request(path, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

async function hartford() {
  const [service] = await db
    .insert(services)
    .values({ slug: "hartford", name: "Hartford territory", pitch: "We open new territory." })
    .returning({ id: services.id });
  if (!service) throw new Error("service not created");
  return service.id;
}

async function lomanFit(serviceId: string, priority = 0, domain = "loman.example") {
  const [company] = await db
    .insert(companies)
    .values({ domain, name: "Loman Brothers" })
    .returning({ id: companies.id });
  if (!company) throw new Error("company not created");
  return db.transaction((tx) =>
    enqueueFit(tx, company.id, serviceId, t, { priority, expedite: false, trigger: "first" }),
  );
}

async function jobRow(id: string) {
  const [row] = await db.select().from(jobs).where(eq(jobs.id, id));
  if (!row) throw new Error("job missing");
  return row;
}

const lease = (caps: string[], max = 1) => claimFor(db, workerId, caps, max, 60, { now: t });

async function runMigration0008() {
  const text = await Bun.file(
    join(import.meta.dir, "../drizzle/0008_llm_task_requires.sql"),
  ).text();
  for (const statement of text.split("--> statement-breakpoint")) {
    if (statement.trim()) await db.execute(sql.raw(statement));
  }
}

const OLD_REQUIRES = ["llm", "job:qualify_fit", "llm:ollama:qwen3:32b"];

async function oldShapeFit(status: "queued" | "leased", key: string, serviceId: string) {
  const payload = {
    companyId: crypto.randomUUID(),
    serviceId,
    provider: "ollama",
    model: "qwen3:32b",
    promptVersion: "qualify-v1",
    service: { name: "Hartford territory", pitch: "p", targetSignals: [], disqualifiers: [] },
    dossier: {
      company: { name: "Loman Brothers", domain: "loman.example", facts: {}, sourceFacts: [] },
      signals: [],
      pages: [],
      ruleMatches: [],
    },
  };
  const leased =
    status === "leased"
      ? {
          leaseToken: crypto.randomUUID(),
          leaseExpiresAt: new Date(t.getTime() + 60_000),
          attempts: 1,
        }
      : {};
  const [row] = await db
    .insert(jobs)
    .values({
      type: "qualify_fit",
      payload,
      requires: OLD_REQUIRES,
      status,
      maxAttempts: 3,
      idempotencyKey: key,
      runAfter: t,
      updatedAt: new Date("2026-11-30T10:00:00Z"),
      ...leased,
    })
    .returning();
  if (!row) throw new Error("job not inserted");
  return row;
}

beforeEach(async () => {
  ({ app, db } = await testApp());
  workerId = (await createWorkerToken(db, "w1")).id;
});

describe("LLM task resolved at lease time", () => {
  test("a queued fit requires llm:qualify and its payload carries no model", async () => {
    const queued = await lomanFit(await hartford());
    const job = await jobRow(queued.id);
    expect([...job.requires].sort()).toEqual(["job:qualify_fit", "llm:qualify"]);
    expect(job.payload).not.toHaveProperty("model");
    expect(job.payload).not.toHaveProperty("provider");
    expect(job.payload).not.toHaveProperty("promptVersion");
  });

  test("a session offering the model leases a fit, and the lease carries the model, options, system and user prompt and a JSON schema", async () => {
    expect((await setQualify("qwen3:32b", FRAGMENT)).status).toBe(200);
    const queued = await enqueue(db, "qualify_fit", fitPayload(await hartford()), { now: t });
    const [job] = await lease(LLM_CAPS);
    const llm = job?.llm;
    if (!llm) throw new Error("the fit lease carried no llm request");
    expect(llm).toMatchObject({
      provider: "ollama",
      model: "qwen3:32b",
      options: { temperature: 0, numCtx: 16384 },
    });
    expect(llm.user).toContain("# Service");
    for (const ref of ["s1", "s2", "p1"]) expect(llm.user).toContain(`[${ref}]`);
    expect(llm.system).toContain(`${GUIDANCE_OPEN}\n${FRAGMENT}\n${GUIDANCE_CLOSE}`);
    const stored = JOBS.qualify_fit.payload.parse((await jobRow(queued.id)).payload);
    expect(llm.jsonSchema).toEqual(z.toJSONSchema(qualifyOutputSchema(stored)));
  });

  test("the handed-out prompt equals buildQualifyPrompt of the stored payload with the settings at claim, and its SHA-256 is stored on the job", async () => {
    expect((await setQualify("qwen3:32b", FRAGMENT)).status).toBe(200);
    const queued = await lomanFit(await hartford());
    const [job] = await lease(LLM_CAPS);
    const row = await jobRow(queued.id);
    const expected = buildQualifyPrompt(JOBS.qualify_fit.payload.parse(row.payload), {
      fragments: [FRAGMENT],
      options: LEASE.options,
    });
    expect(job?.llm).toMatchObject(expected);
    expect(row.leaseLlm).toEqual({ ...LEASE, fragments: [FRAGMENT] });
    expect(row.leasePromptSha256).toBe(sha256(`${expected.system}\n\n${expected.user}`));
  });

  test("a claim of several fits stores each one's prompt hash", async () => {
    const serviceId = await hartford();
    await lomanFit(serviceId, 0, "loman.example");
    await lomanFit(serviceId, 0, "charley.example");
    await lomanFit(serviceId, 0, "biff.example");

    const claimed = await lease(LLM_CAPS, 3);

    expect(claimed).toHaveLength(3);
    for (const job of claimed) {
      const { system, user } = job.llm ?? { system: "", user: "" };
      expect((await jobRow(job.id)).leasePromptSha256).toBe(sha256(`${system}\n\n${user}`));
    }
  });

  test("a session reporting no prompts leases a fit", async () => {
    const queued = await lomanFit(await hartford());
    const claimed = await lease(LLM_CAPS);
    expect(claimed.map((j) => j.id)).toEqual([queued.id]);
    expect(claimed[0]?.llm?.model).toBe("qwen3:32b");
  });

  test("a claim of only non-fit jobs stores no lease_llm and no hash", async () => {
    const { id } = await enqueue(db, "ping", { message: "hi" }, { now: t });
    expect((await lease([...LLM_CAPS, "job:ping"])).map((j) => j.id)).toEqual([id]);
    expect(await jobRow(id)).toMatchObject({
      status: "leased",
      leaseLlm: null,
      leasePromptSha256: null,
    });
  });

  test("a lease of a non-LLM job carries no llm config", async () => {
    await enqueue(db, "ping", { message: "attention must be paid" }, { now: t });
    const claimed = await lease(["job:ping"]);
    expect(claimed).toHaveLength(1);
    expect(claimed[0]?.llm).toBeUndefined();
  });

  test("a session offering only another model leases no fit", async () => {
    await lomanFit(await hartford());
    expect(await lease(["llm:ollama:llama3.3:70b", "job:qualify_fit"])).toEqual([]);
  });

  test("a worker offering llm:qualify, llm:qualify:x, llm:ollama or llm without the model does not lease a fit", async () => {
    await lomanFit(await hartford());
    for (const cap of ["llm:qualify", "llm:qualify:x", "llm:ollama", "llm"]) {
      expect(await lease([cap, "job:qualify_fit"])).toEqual([]);
    }
  });

  test("a settings change applies on the next lease and the lease in flight keeps its lease_llm", async () => {
    const serviceId = await hartford();
    const first = await lomanFit(serviceId);
    expect((await lease(LLM_CAPS)).map((j) => j.id)).toEqual([first.id]);
    const inFlight = await jobRow(first.id);
    const queued = await lomanFit(serviceId, 0, "charley.example");
    const before = await jobRow(queued.id);

    expect((await setQualify("qwen3:14b", FRAGMENT)).status).toBe(200);

    const after = await jobRow(queued.id);
    expect(after.requires).toEqual(before.requires);
    expect(after.payload).toEqual(before.payload);
    expect(after.updatedAt).toEqual(before.updatedAt);
    expect(await lease(LLM_CAPS)).toEqual([]);
    const claimed = await lease(["llm:ollama:qwen3:14b", "job:qualify_fit"]);
    expect(claimed.map((j) => j.id)).toEqual([queued.id]);
    expect(claimed[0]?.llm?.model).toBe("qwen3:14b");
    expect(claimed[0]?.llm?.system).toContain(FRAGMENT);
    expect((await jobRow(queued.id)).leaseLlm).toEqual({
      ...LEASE,
      model: "qwen3:14b",
      fragments: [FRAGMENT],
    });
    const kept = await jobRow(first.id);
    expect(kept.leaseLlm).toEqual(LEASE);
    expect(kept.leasePromptSha256).toBe(inFlight.leasePromptSha256);
  });

  test("with a stored model that has no valid capability fits stay queued and other jobs still lease", async () => {
    const queued = await lomanFit(await hartford());
    await db.insert(settings).values({
      key: "llmTasks",
      value: { qualify: { provider: "ollama", model: "hf.co/x/y" } },
    });
    await enqueue(db, "ping", { message: "hi" }, { now: t });

    const claimed = await lease([...LLM_CAPS, "llm:ollama:hf.co", "job:ping"], 5);
    expect(claimed.map((j) => j.type)).toEqual(["ping"]);
    expect((await jobRow(queued.id)).status).toBe("queued");
  });

  test("a higher-priority fit is leased before a lower-priority ping by a worker offering both", async () => {
    await enqueue(db, "ping", { message: "hi" }, { now: t, priority: 0 });
    await lomanFit(await hartford(), 50);
    const claimed = await lease([...LLM_CAPS, "job:ping"]);
    expect(claimed.map((j) => j.type)).toEqual(["qualify_fit"]);
  });

  test("a fit whose prompt cannot be built is failed at claim and left out of the lease, and the other fits are leased", async () => {
    const [broken] = await db
      .insert(jobs)
      .values({
        type: "qualify_fit",
        payload: { companyId: crypto.randomUUID(), serviceId: crypto.randomUUID() },
        requires: ["job:qualify_fit", "llm:qualify"],
        status: "queued",
        maxAttempts: 3,
        runAfter: t,
        priority: 10,
      })
      .returning();
    if (!broken) throw new Error("job not inserted");
    const good = await lomanFit(await hartford());

    const claimed = await lease(LLM_CAPS, 5);
    expect(claimed.map((j) => j.id)).toEqual([good.id]);
    expect(await jobRow(broken.id)).toMatchObject({
      status: "queued",
      attempts: 1,
      lastError: "prompt_build_failed",
      leaseToken: null,
    });
    expect((await jobRow(good.id)).leasePromptSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  test("the resolver leases the global setting's model with the default options and the prompt version", () => {
    const resolver = llmResolver(DEFAULT_LLM_SETTINGS);
    expect(resolver.leaseFor("qualify", LLM_CAPS)).toEqual(LEASE);
    expect(resolver.servableTasks(LLM_CAPS)).toEqual(["llm:qualify"]);
  });

  test("the resolver leases nothing to a session that does not offer the model", () => {
    const resolver = llmResolver(DEFAULT_LLM_SETTINGS);
    const other = ["llm:ollama:llama3.3:70b", "job:qualify_fit"];
    expect(resolver.leaseFor("qualify", other)).toBeNull();
    expect(resolver.servableTasks(other)).toEqual([]);
  });

  test("the resolver returns the global fragment, or none when it is blank", () => {
    const withFragment = (fragment: string) =>
      llmResolver({
        qualify: { provider: "ollama", model: "qwen3:32b", fragment },
        factsRemote: null,
        research: null,
      });
    expect(withFragment(FRAGMENT).leaseFor("qualify", LLM_CAPS)?.fragments).toEqual([FRAGMENT]);
    expect(withFragment("").leaseFor("qualify", LLM_CAPS)?.fragments).toEqual([]);
  });

  test("migration 0008 moves queued and leased fits to llm:qualify, drops the model from queued payloads only, and is idempotent", async () => {
    const serviceId = await hartford();
    const queued = await oldShapeFit("queued", "fit:old:queued", serviceId);
    const leased = await oldShapeFit("leased", "fit:old:leased", serviceId);

    await runMigration0008();
    const once = { queued: await jobRow(queued.id), leased: await jobRow(leased.id) };
    await runMigration0008();
    const twice = { queued: await jobRow(queued.id), leased: await jobRow(leased.id) };

    for (const row of [once.queued, once.leased]) {
      expect([...row.requires].sort()).toEqual(["job:qualify_fit", "llm:qualify"]);
    }
    for (const key of ["provider", "model", "promptVersion"]) {
      expect(once.queued.payload).not.toHaveProperty(key);
    }
    expect(once.queued.updatedAt).not.toEqual(queued.updatedAt);
    expect(once.leased.payload).toEqual(leased.payload);
    expect(once.leased.leaseToken).toBe(leased.leaseToken);
    expect(once.leased.updatedAt).toEqual(leased.updatedAt);
    expect(twice).toEqual(once);
  });

  test("a leased old-shape fit requeued by the reaper is leased by a worker with the resolved model and carries the llm request", async () => {
    const serviceId = await hartford();
    const leased = await oldShapeFit("leased", "fit:old:leased", serviceId);
    await runMigration0008();

    expect(await reapExpired(db, { now: new Date(t.getTime() + 120_000) })).toHaveLength(1);
    const later = new Date(t.getTime() + 3_600_000);
    const claimed = await claimFor(db, workerId, LLM_CAPS, 1, 60, { now: later });

    expect(claimed.map((j) => j.id)).toEqual([leased.id]);
    expect(claimed[0]?.llm).toMatchObject({ provider: "ollama", model: "qwen3:32b" });
  });

  test("with an OpenAI-compatible qualify model a session offering llm:openai:deepseek-chat leases the fit and the lease names provider openai", async () => {
    const qualify = { provider: "openai", model: "deepseek-chat", fragment: "" };
    expect((await send("PUT", "/settings/llm", { qualify })).status).toBe(200);
    const queued = await lomanFit(await hartford());
    const claimed = await lease(["llm:openai:deepseek-chat", "job:qualify_fit"]);
    expect(claimed.map((j) => j.id)).toEqual([queued.id]);
    expect(claimed[0]?.llm).toMatchObject({ provider: "openai", model: "deepseek-chat" });
    expect((await jobRow(queued.id)).leaseLlm).toMatchObject({
      provider: "openai",
      model: "deepseek-chat",
    });
  });

  test("a session offering only llm:openai or another openai model leases no fit for deepseek-chat", async () => {
    const qualify = { provider: "openai", model: "deepseek-chat", fragment: "" };
    expect((await send("PUT", "/settings/llm", { qualify })).status).toBe(200);
    await lomanFit(await hartford());
    for (const cap of ["llm:openai", "llm:openai:deepseek-reasoner", "llm:ollama:qwen3:32b"]) {
      expect(await lease([cap, "job:qualify_fit"])).toEqual([]);
    }
  });

  test("with a Gemini qualify model only a session offering that model leases the fit", async () => {
    const qualify = { provider: "gemini", model: "gemini-3.5-flash-lite", fragment: "" };
    expect((await send("PUT", "/settings/llm", { qualify })).status).toBe(200);
    const queued = await lomanFit(await hartford());
    expect(await lease(["llm:gemini:gemini-3.8-flash", "job:qualify_fit"])).toEqual([]);
    const claimed = await lease(["llm:gemini:gemini-3.5-flash-lite", "job:qualify_fit"]);
    expect(claimed.map((j) => j.id)).toEqual([queued.id]);
    expect(claimed[0]?.llm).toMatchObject({ provider: "gemini", model: "gemini-3.5-flash-lite" });
  });

  test("the status counts a session offering the OpenAI-compatible model as offering", async () => {
    const qualify = { provider: "openai", model: "deepseek-chat", fragment: "" };
    expect((await send("PUT", "/settings/llm", { qualify })).status).toBe(200);
    const status = async () =>
      (await (await send("GET", "/settings/llm/status")).json()) as LlmStatus;
    await sessionFor(db, workerId, ["llm:openai", "job:qualify_fit"]);
    await sessionFor(db, workerId, LLM_CAPS);
    expect((await status()).qualify).toMatchObject({ model: "deepseek-chat", offeredBy: 0 });
    await sessionFor(db, workerId, ["llm:openai:deepseek-chat", "job:qualify_fit"]);
    expect((await status()).qualify.offeredBy).toBe(1);
  });

  test("the status counts a session offering the model and reporting no prompt as offering", async () => {
    const serviceId = await hartford();
    await lomanFit(serviceId, 0, "loman.example");
    await lomanFit(serviceId, 0, "charley.example");
    const status = async () =>
      (await (await send("GET", "/settings/llm/status")).json()) as LlmStatus;

    expect(await status()).toEqual({
      qualify: { model: "qwen3:32b", queuedFits: 2, offeredBy: 0 },
    });

    await sessionFor(db, workerId, ["llm:ollama:llama3.3:70b", "job:qualify_fit"]);
    await sessionFor(db, workerId, ["llm:ollama:qwen3:32b"]);
    const ended = await sessionFor(db, workerId, LLM_CAPS);
    await closeSession(db, workerId, ended.id, new Date());
    expect((await status()).qualify.offeredBy).toBe(0);

    await sessionFor(db, workerId, LLM_CAPS);
    await sessionFor(db, workerId, LLM_CAPS);
    expect((await status()).qualify.offeredBy).toBe(2);
  });
});
