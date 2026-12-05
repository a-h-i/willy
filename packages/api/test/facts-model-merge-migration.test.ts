import { beforeEach, describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { companies, jobs, settings } from "../src/db/schema";
import { enrichActive, factsActive } from "../src/qualify/sweep";
import { createWorkerToken } from "../src/workers/tokens";
import { resetDb, sessionFor, testDb } from "./helpers";

let db: Db;

const DRIZZLE = join(import.meta.dir, "../drizzle");
const t = new Date("2026-12-01T10:00:00.000Z");

/** Runs the statements of the facts_model_merge migration file. */
async function runMigration() {
  const file = readdirSync(DRIZZLE).find((f) => f.endsWith("_facts_model_merge.sql"));
  if (!file) throw new Error("migration file missing");
  const text = await Bun.file(join(DRIZZLE, file)).text();
  for (const statement of text.split("--> statement-breakpoint")) {
    if (statement.trim()) await db.execute(sql.raw(statement));
  }
}

async function store(key: string, value: unknown) {
  await db.insert(settings).values({ key, value });
}

async function stored(key: string) {
  const [row] = await db
    .select({ value: settings.value })
    .from(settings)
    .where(eq(settings.key, key));
  return row?.value;
}

const model = (provider: string, name: string) => ({ provider, model: name });
const FIT = { provider: "ollama", model: "qwen3:32b", fragment: "" };

/** Inserts a facts step of the company in this status, leased by a live session when leased. */
async function step(
  companyId: string,
  node: string,
  status: "queued" | "leased" | "done",
  sessionId: string | null = null,
) {
  const [row] = await db
    .insert(jobs)
    .values({
      type: "llm_extract",
      payload: { documents: [] },
      requires: ["job:llm_extract", "llm:gemini:gemini-3.5-flash-lite"],
      status,
      maxAttempts: 3,
      idempotencyKey: `flow:${node}:${companyId}:${status}`,
      flowNode: node,
      companyId,
      createdAt: t,
      updatedAt: t,
      ...(status === "leased"
        ? {
            leaseToken: crypto.randomUUID(),
            leaseExpiresAt: new Date(t.getTime() + 3_600_000),
            leasedBySession: sessionId,
          }
        : {}),
    })
    .returning();
  if (!row) throw new Error("step not inserted");
  return row;
}

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
});

describe("facts_model_merge migration", () => {
  test("the remote facts model is dropped and the other keys are kept", async () => {
    await store("llmTasks", {
      fit: FIT,
      facts: model("deepseek", "deepseek-flash"),
      factsRemote: model("gemini", "gemini-3.5-flash-lite"),
      research: null,
    });

    await runMigration();

    expect(await stored("llmTasks")).toEqual({
      fit: FIT,
      facts: model("deepseek", "deepseek-flash"),
      research: null,
    });
  });

  test("a null remote model is dropped too, and other settings rows are untouched", async () => {
    await store("llmTasks", { fit: FIT, factsRemote: null });
    await store("leadSettings", { factsRemote: 1 });

    await runMigration();

    expect(await stored("llmTasks")).toEqual({ fit: FIT });
    expect(await stored("leadSettings")).toEqual({ factsRemote: 1 });
  });

  test("queued and leased search-remote steps end done with no result or lease and stop holding fits; other steps are untouched", async () => {
    const [loman] = await db
      .insert(companies)
      .values({ domain: "loman.example", name: "Loman" })
      .returning();
    if (!loman) throw new Error("company not inserted");
    const workerId = (await createWorkerToken(db, "w1")).id;
    const session = await sessionFor(db, workerId, ["llm:gemini:gemini-3.5-flash-lite"], {
      now: t,
    });
    const queued = await step(loman.id, "search-remote", "queued");
    const leased = await step(loman.id, "search-remote", "leased", session.id);
    const local = await step(loman.id, "search-local", "queued");
    const done = await step(loman.id, "search-remote", "done");

    await runMigration();
    const after = new Map((await db.select().from(jobs)).map((j) => [j.id, j]));

    for (const id of [queued.id, leased.id]) {
      expect(after.get(id)).toMatchObject({
        status: "done",
        result: null,
        leaseToken: null,
        leaseExpiresAt: null,
        leasedBySession: null,
      });
      expect(after.get(id)?.updatedAt.getTime()).toBeGreaterThan(t.getTime());
    }
    expect(after.get(local.id)).toEqual(local);
    expect(after.get(done.id)).toEqual(done);

    await db.delete(jobs).where(eq(jobs.id, local.id));
    const [row] = await db.execute<{ facts: boolean; enrich: boolean }>(
      sql`SELECT ${factsActive(sql`${loman.id}::uuid`, t)} AS facts, ${enrichActive(sql`${loman.id}::uuid`, t)} AS enrich`,
    );
    expect(row).toEqual({ facts: false, enrich: false });
  });

  test("the migration run twice changes nothing", async () => {
    await store("llmTasks", { fit: FIT, factsRemote: model("gemini", "gemini-3.5-flash-lite") });
    const [loman] = await db
      .insert(companies)
      .values({ domain: "loman.example", name: "Loman" })
      .returning();
    if (!loman) throw new Error("company not inserted");
    await step(loman.id, "search-remote", "queued");

    await runMigration();
    const settingsOnce = await stored("llmTasks");
    const jobsOnce = await db.select().from(jobs);
    await runMigration();

    expect(await stored("llmTasks")).toEqual(settingsOnce);
    expect(await db.select().from(jobs)).toEqual(jobsOnce);
  });
});
