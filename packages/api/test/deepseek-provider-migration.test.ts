import { beforeEach, describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import type { Db } from "../src/db/client";
import type { Tx } from "../src/jobs/queue";
import { createWorkerToken } from "../src/workers/tokens";
import { resetDb, sessionFor, testDb } from "./helpers";

let db: Db;

const DRIZZLE = join(import.meta.dir, "../drizzle");
const LEASE = "4f5c2a8e-9b1d-4c3e-8a7f-2d6e1b0c9a54";

/** Runs the statements of the deepseek_provider migration file. */
async function runMigration(tx: Tx) {
  const file = readdirSync(DRIZZLE).find((f) => f.endsWith("_deepseek_provider.sql"));
  if (!file) throw new Error("migration file missing");
  const text = await Bun.file(join(DRIZZLE, file)).text();
  for (const statement of text.split("--> statement-breakpoint")) {
    await tx.execute(sql.raw(statement));
  }
}

class RolledBack extends Error {}

/** Runs `body` in a transaction, then rolls it back. */
async function rolledBack(body: (tx: Tx) => Promise<void>) {
  const run = db.transaction(async (tx) => {
    await body(tx);
    throw new RolledBack();
  });
  await expect(run).rejects.toBeInstanceOf(RolledBack);
}

const model = (provider: string, name: string) => ({ provider, model: name });

/** Seeds the LLM settings and the jobs as they stood with DeepSeek reached as openai. */
async function seed(tx: Tx, sessionId: string) {
  const settings = {
    qualify: { provider: "openai", model: "gpt-x", fragment: "" },
    facts: model("ollama", "qwen3:32b"),
    factsRemote: model("openai", "deepseek-chat"),
    research: model("openai", "deepseek-flash"),
  };
  await tx.execute(sql`
    INSERT INTO settings (key, value) VALUES ('llmTasks', ${JSON.stringify(settings)}::jsonb)`);
  const job = (
    key: string,
    type: string,
    status: string,
    payloadModel: object,
    requires: string[],
    leased = false,
  ) => sql`(${type}, ${JSON.stringify({ model: payloadModel, other: key })}::jsonb,
    ${`{${requires.join(",")}}`}::text[], ${status}, 3, ${key},
    ${leased ? LEASE : null}::uuid, ${leased ? sessionId : null}::uuid,
    (${leased ? sql`now() + interval '1 minute'` : null})::timestamptz)`;
  const flash = model("openai", "deepseek-flash");
  const chat = { ...model("openai", "deepseek-chat"), options: { temperature: 0, numCtx: 16384 } };
  await tx.execute(sql`
    INSERT INTO jobs (type, payload, requires, status, max_attempts, idempotency_key, lease_token, leased_by_session, lease_expires_at)
    VALUES
      ${job("research-queued", "research", "queued", flash, ["job:research", "llm:openai:deepseek-flash:search", "net"])},
      ${job("traits-queued", "traits", "queued", flash, ["llm:openai:deepseek-flash", "job:traits"])},
      ${job("extract-queued", "llm_extract", "queued", chat, ["job:llm_extract", "llm:openai:deepseek-chat"])},
      ${job("research-leased", "research", "leased", flash, ["llm:openai:deepseek-flash:search", "job:research"], true)},
      ${job("traits-done", "traits", "done", flash, ["llm:openai:deepseek-flash", "job:traits"])},
      ${job("traits-failed", "traits", "failed", flash, ["llm:openai:deepseek-flash", "job:traits"])},
      ${job("extract-gpt", "llm_extract", "queued", model("openai", "gpt-x"), ["job:llm_extract", "llm:openai:gpt-x"])}`);
}

type JobRow = {
  key: string;
  payload: { model: { provider: string; model: string } };
  requires: string[];
  status: string;
  leaseToken: string | null;
};

async function snapshot(tx: Tx) {
  const [settings] = await tx.execute<{ value: Record<string, unknown> }>(
    sql`SELECT value FROM settings WHERE key = 'llmTasks'`,
  );
  const rows = await tx.execute<JobRow>(sql`
    SELECT idempotency_key AS key, payload, requires, status, lease_token AS "leaseToken"
    FROM jobs ORDER BY idempotency_key`);
  const jobs = Object.fromEntries(rows.map((r) => [r.key, r]));
  return { settings: settings?.value, jobs };
}

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
});

describe("deepseek_provider migration", () => {
  async function migrated(runs: number) {
    const worker = (await createWorkerToken(db, "w1")).id;
    const session = await sessionFor(db, worker, ["llm:openai:deepseek-flash:search"]);
    const snapshots: Awaited<ReturnType<typeof snapshot>>[] = [];
    await rolledBack(async (tx) => {
      await seed(tx, session.id);
      snapshots.push(await snapshot(tx));
      for (let i = 0; i < runs; i++) {
        await runMigration(tx);
        snapshots.push(await snapshot(tx));
      }
    });
    return snapshots;
  }

  test("settings naming openai with a deepseek model move to deepseek, others stay", async () => {
    const [, after] = await migrated(1);
    expect(after?.settings).toEqual({
      qualify: { provider: "openai", model: "gpt-x", fragment: "" },
      facts: model("ollama", "qwen3:32b"),
      factsRemote: model("deepseek", "deepseek-chat"),
      research: model("deepseek", "deepseek-flash"),
    });
  });

  test("qualify and facts naming openai with a deepseek model move to deepseek, keeping the fragment", async () => {
    const worker = (await createWorkerToken(db, "w1")).id;
    const session = await sessionFor(db, worker, ["llm:openai:deepseek-flash:search"]);
    await rolledBack(async (tx) => {
      await seed(tx, session.id);
      const settings = {
        qualify: { provider: "openai", model: "deepseek-chat", fragment: "New England only." },
        facts: model("openai", "deepseek-flash"),
        factsRemote: null,
        research: null,
      };
      await tx.execute(
        sql`UPDATE settings SET value = ${JSON.stringify(settings)}::jsonb WHERE key = 'llmTasks'`,
      );

      await runMigration(tx);

      expect((await snapshot(tx)).settings).toEqual({
        qualify: { provider: "deepseek", model: "deepseek-chat", fragment: "New England only." },
        facts: model("deepseek", "deepseek-flash"),
        factsRemote: null,
        research: null,
      });
    });
  });

  test("queued and leased research, traits and llm_extract jobs on openai deepseek models move payload and requirement", async () => {
    const [before, after] = await migrated(1);
    const jobs = after?.jobs ?? {};
    for (const key of ["research-queued", "traits-queued", "extract-queued", "research-leased"]) {
      expect(jobs[key]?.payload.model.provider).toBe("deepseek");
      expect(jobs[key]?.payload).toEqual({
        ...before?.jobs[key]?.payload,
        model: { ...before?.jobs[key]?.payload.model, provider: "deepseek" },
      } as JobRow["payload"]);
    }
    expect(jobs["research-queued"]?.requires).toEqual([
      "job:research",
      "llm:deepseek:deepseek-flash:search",
      "net",
    ]);
    expect(jobs["traits-queued"]?.requires).toEqual(["llm:deepseek:deepseek-flash", "job:traits"]);
    expect(jobs["extract-queued"]?.requires).toEqual([
      "job:llm_extract",
      "llm:deepseek:deepseek-chat",
    ]);
    expect(jobs["research-leased"]?.requires).toEqual([
      "llm:deepseek:deepseek-flash:search",
      "job:research",
    ]);
    expect(jobs["research-leased"]?.status).toBe("leased");
    expect(jobs["research-leased"]?.leaseToken).toBe(LEASE);
  });

  test("done, failed and non-deepseek jobs are untouched", async () => {
    const [before, after] = await migrated(1);
    for (const key of ["traits-done", "traits-failed", "extract-gpt"]) {
      expect(after?.jobs[key]).toEqual(before?.jobs[key] as JobRow);
    }
  });

  test("the migration run twice changes nothing", async () => {
    const [, once, twice] = await migrated(2);
    expect(twice).toEqual(once as Awaited<ReturnType<typeof snapshot>>);
  });
});
