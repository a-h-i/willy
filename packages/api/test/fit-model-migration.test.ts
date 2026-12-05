import { beforeEach, describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import type { Db } from "../src/db/client";
import type { Tx } from "../src/jobs/queue";
import { resetDb, testDb } from "./helpers";

let db: Db;

const DRIZZLE = join(import.meta.dir, "../drizzle");

/** Runs the statements of the fit_model_setting migration file. */
async function runMigration(tx: Tx) {
  const file = readdirSync(DRIZZLE).find((f) => f.endsWith("_fit_model_setting.sql"));
  if (!file) throw new Error("migration file missing");
  const text = await Bun.file(join(DRIZZLE, file)).text();
  for (const statement of text.split("--> statement-breakpoint")) {
    if (statement.trim()) await tx.execute(sql.raw(statement));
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

async function store(tx: Tx, key: string, value: unknown) {
  await tx.execute(
    sql`INSERT INTO settings (key, value) VALUES (${key}, ${JSON.stringify(value)}::jsonb)`,
  );
}

async function stored(tx: Tx, key: string) {
  const [row] = await tx.execute<{ value: unknown }>(
    sql`SELECT value FROM settings WHERE key = ${key}`,
  );
  return row?.value;
}

const model = (provider: string, name: string) => ({ provider, model: name });
const QUALIFY = { provider: "deepseek", model: "deepseek-chat", fragment: "New England only." };

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
});

describe("fit_model_setting migration", () => {
  test("a saved qualify setting becomes the fit setting, keeping the other keys", async () => {
    await rolledBack(async (tx) => {
      await store(tx, "llmTasks", {
        qualify: QUALIFY,
        facts: model("ollama", "qwen3:32b"),
        factsRemote: null,
        research: model("anthropic", "claude-sonnet-5-5"),
      });

      await runMigration(tx);

      expect(await stored(tx, "llmTasks")).toEqual({
        fit: QUALIFY,
        facts: model("ollama", "qwen3:32b"),
        factsRemote: null,
        research: model("anthropic", "claude-sonnet-5-5"),
      });
    });
  });

  test("a row already using fit keeps its fit and loses a stray qualify", async () => {
    await rolledBack(async (tx) => {
      const fit = { provider: "ollama", model: "gemma3:27b", fragment: "" };
      await store(tx, "llmTasks", { fit, qualify: QUALIFY, research: null });

      await runMigration(tx);
      const once = await stored(tx, "llmTasks");
      await runMigration(tx);

      expect(once).toEqual({ fit, research: null });
      expect(await stored(tx, "llmTasks")).toEqual(once);
    });
  });

  test("a row using only fit is left alone", async () => {
    await rolledBack(async (tx) => {
      const fit = { provider: "ollama", model: "gemma3:27b", fragment: "" };
      await store(tx, "llmTasks", { fit, research: null });

      await runMigration(tx);

      expect(await stored(tx, "llmTasks")).toEqual({ fit, research: null });
    });
  });

  test("other settings rows are untouched and no LLM row is created", async () => {
    await rolledBack(async (tx) => {
      await store(tx, "leadSettings", { qualify: 1 });

      await runMigration(tx);

      expect(await stored(tx, "leadSettings")).toEqual({ qualify: 1 });
      expect(await stored(tx, "llmTasks")).toBeUndefined();
    });
  });

  test("the migration run twice changes nothing", async () => {
    await rolledBack(async (tx) => {
      await store(tx, "llmTasks", { qualify: QUALIFY, research: null });

      await runMigration(tx);
      const once = await stored(tx, "llmTasks");
      await runMigration(tx);

      expect(once).toEqual({ fit: QUALIFY, research: null });
      expect(await stored(tx, "llmTasks")).toEqual(once);
    });
  });
});
