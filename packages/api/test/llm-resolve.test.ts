import { beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { DEFAULT_LLM_SETTINGS, type LlmStatus, type ResolvedLlmTask } from "@willy/shared";
import { eq, sql } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { companies, jobs, services, settings, workers } from "../src/db/schema";
import { claim, enqueue, reapExpired } from "../src/jobs/queue";
import { llmResolver } from "../src/llm/resolve";
import { enqueueFit } from "../src/qualify/enqueue";
import { createWorkerToken } from "../src/workers/tokens";
import { QUALIFY_PROMPT, testApp } from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];

let app: App;
let db: Db;
let workerId: string;

const t = new Date("2026-12-01T10:00:00Z");
const LLM_CAPS = ["llm:ollama:qwen3:32b", "job:qualify_fit"];
const RESOLVED: ResolvedLlmTask = {
  provider: "ollama",
  model: "qwen3:32b",
  fragments: [],
  options: { temperature: 0, numCtx: 16384 },
};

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
    enqueueFit(tx, company.id, serviceId, t, { priority, expedite: false }),
  );
}

async function jobRow(id: string) {
  const [row] = await db.select().from(jobs).where(eq(jobs.id, id));
  if (!row) throw new Error("job missing");
  return row;
}

const lease = (caps: string[], max = 1, prompts = [QUALIFY_PROMPT]) =>
  claim(db, workerId, caps, max, 60, { now: t, prompts });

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
      company: { name: "Loman Brothers", domain: "loman.example" },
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
          leasedBy: workerId,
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

  test("a worker with the qualify model leases a fit and the lease carries the resolved config", async () => {
    await lomanFit(await hartford());
    const claimed = await lease(LLM_CAPS);
    expect(claimed).toHaveLength(1);
    expect(claimed[0]?.llm).toEqual(RESOLVED);
  });

  test("a worker with the qualify model but no qualify prompt leases no fit", async () => {
    const queued = await lomanFit(await hartford());
    expect(await lease(LLM_CAPS, 1, [])).toEqual([]);
    expect(await lease(LLM_CAPS, 1, [{ ...QUALIFY_PROMPT, task: "outreach" }])).toEqual([]);
    expect(await jobRow(queued.id)).toMatchObject({ status: "queued", attempts: 0 });
  });

  test("a lease of a non-LLM job carries no llm config", async () => {
    await enqueue(db, "ping", { message: "attention must be paid" }, { now: t });
    const claimed = await lease(["job:ping"]);
    expect(claimed).toHaveLength(1);
    expect(claimed[0]?.llm).toBeUndefined();
  });

  test("a worker with only another model does not lease a fit", async () => {
    await lomanFit(await hartford());
    expect(await lease(["llm:ollama:llama3.3:70b", "job:qualify_fit"])).toEqual([]);
  });

  test("a worker offering llm:qualify, llm:qualify:x, llm:ollama or llm without the model does not lease a fit", async () => {
    await lomanFit(await hartford());
    for (const cap of ["llm:qualify", "llm:qualify:x", "llm:ollama", "llm"]) {
      expect(await lease([cap, "job:qualify_fit"])).toEqual([]);
    }
  });

  test("a settings change applies on the next lease and leaves queued jobs untouched", async () => {
    const queued = await lomanFit(await hartford());
    const before = await jobRow(queued.id);

    const res = await send("PUT", "/settings/llm", {
      qualify: { provider: "ollama", model: "qwen3:14b" },
    });
    expect(res.status).toBe(200);

    const after = await jobRow(queued.id);
    expect(after.requires).toEqual(before.requires);
    expect(after.payload).toEqual(before.payload);
    expect(after.updatedAt).toEqual(before.updatedAt);
    expect(await lease(LLM_CAPS)).toEqual([]);
    const claimed = await lease(["llm:ollama:qwen3:14b", "job:qualify_fit"]);
    expect(claimed[0]?.llm?.model).toBe("qwen3:14b");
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

  test("a leased fit without a service id is failed and left out of the lease", async () => {
    const [row] = await db
      .insert(jobs)
      .values({
        type: "qualify_fit",
        payload: { companyId: crypto.randomUUID() },
        requires: ["job:qualify_fit", "llm:qualify"],
        status: "queued",
        maxAttempts: 3,
        runAfter: t,
      })
      .returning();
    if (!row) throw new Error("job not inserted");

    expect(await lease(LLM_CAPS)).toEqual([]);
    expect(await jobRow(row.id)).toMatchObject({
      status: "queued",
      lastError: "llm_context_missing",
      leaseToken: null,
    });
  });

  test("the resolver hands the global setting for any service", () => {
    const resolver = llmResolver(DEFAULT_LLM_SETTINGS);
    const a = crypto.randomUUID();
    const b = crypto.randomUUID();
    expect(resolver.resolve("qualify", { serviceId: a })).toEqual(RESOLVED);
    expect(resolver.resolve("qualify", { serviceId: a })).toEqual(
      resolver.resolve("qualify", { serviceId: b }),
    );
  });

  test("the resolver returns the global fragment, or none when it is blank", () => {
    const withFragment = (fragment: string) =>
      llmResolver({ qualify: { provider: "ollama", model: "qwen3:32b", fragment } });
    const ctx = { serviceId: crypto.randomUUID() };
    expect(
      withFragment("Willy's territory is New England.").resolve("qualify", ctx).fragments,
    ).toEqual(["Willy's territory is New England."]);
    expect(withFragment("").resolve("qualify", ctx).fragments).toEqual([]);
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

  test("a leased old-shape fit requeued by the reaper is leased by a worker with the resolved model and carries llm config", async () => {
    const serviceId = await hartford();
    const leased = await oldShapeFit("leased", "fit:old:leased", serviceId);
    await runMigration0008();

    expect(await reapExpired(db, { now: new Date(t.getTime() + 120_000) })).toHaveLength(1);
    const later = new Date(t.getTime() + 3_600_000);
    const claimed = await claim(db, workerId, LLM_CAPS, 1, 60, {
      now: later,
      prompts: [QUALIFY_PROMPT],
    });

    expect(claimed.map((j) => j.id)).toEqual([leased.id]);
    expect(claimed[0]?.llm).toEqual(RESOLVED);
  });

  test("llm status counts queued fits and active workers offering the model with its prompt", async () => {
    const serviceId = await hartford();
    await lomanFit(serviceId, 0, "loman.example");
    await lomanFit(serviceId, 0, "charley.example");
    const other = await createWorkerToken(db, "other-model");
    await db
      .update(workers)
      .set({ capabilities: ["llm:ollama:llama3.3:70b", "job:qualify_fit"], lastSeenAt: new Date() })
      .where(eq(workers.id, other.id));
    const status = async () =>
      (await (await send("GET", "/settings/llm/status")).json()) as LlmStatus;

    expect(await status()).toEqual({
      qualify: { model: "qwen3:32b", queuedFits: 2, offeredBy: 0 },
    });

    const happy = await createWorkerToken(db, "happy");
    const noPrompt = await send(
      "POST",
      "/jobs/claim",
      { capabilities: LLM_CAPS, max: 1, waitSeconds: 0 },
      happy.token,
    );
    expect(noPrompt.status).toBe(200);
    expect(await noPrompt.json()).toEqual([]);
    expect((await status()).qualify.offeredBy).toBe(0);

    const biff = await createWorkerToken(db, "biff");
    const res = await send(
      "POST",
      "/jobs/claim",
      { capabilities: ["llm:ollama:qwen3:32b"], max: 1, waitSeconds: 0, prompts: [QUALIFY_PROMPT] },
      biff.token,
    );
    expect(res.status).toBe(200);
    expect((await status()).qualify.offeredBy).toBe(1);

    const revoked = await createWorkerToken(db, "revoked");
    const stale = await createWorkerToken(db, "stale");
    await db
      .update(workers)
      .set({
        capabilities: LLM_CAPS,
        prompts: [QUALIFY_PROMPT],
        lastSeenAt: new Date(),
        revokedAt: new Date(),
      })
      .where(eq(workers.id, revoked.id));
    await db
      .update(workers)
      .set({
        capabilities: LLM_CAPS,
        prompts: [QUALIFY_PROMPT],
        lastSeenAt: new Date(Date.now() - 11 * 60_000),
      })
      .where(eq(workers.id, stale.id));
    expect((await status()).qualify.offeredBy).toBe(1);
  });
});
