import { beforeEach, describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { JOBS } from "@willy/shared";
import { eq, sql } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { companyPages, jobs } from "../src/db/schema";
import type { DbOrTx, Tx } from "../src/jobs/queue";
import { createWorkerToken } from "../src/workers/tokens";
import { claimFor, resetDb, sessionFor, testApp, testDb, workerApi } from "./helpers";

let db: Db;

const DRIZZLE = join(import.meta.dir, "../drizzle");
const LEASE = "4f5c2a8e-9b1d-4c3e-8a7f-2d6e1b0c9a54";
const OLD_REQUIRES = "{net,search:tavily,job:search_tavily}";
const PAYLOAD = JSON.stringify({
  query: '"Loman Brothers" loman.example company employees headquarters founded',
  maxResults: 5,
  excludeDomains: ["loman.example"],
});

/** Runs the statements of the web_search_job migration file. */
async function runMigration(tx: DbOrTx) {
  const file = readdirSync(DRIZZLE).find((f) => f.endsWith("_web_search_job.sql"));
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

/** Inserts Loman Brothers and returns its id. */
async function company(tx: DbOrTx): Promise<string> {
  const [row] = await tx.execute<{ id: string }>(sql`
    INSERT INTO companies (domain, name) VALUES ('loman.example', 'Loman Brothers') RETURNING id`);
  return row?.id as string;
}

/** Seeds search_tavily rows of every status and a feed_fetch row as they stood before the rename. */
async function seed(tx: Tx, sessionId: string) {
  const id = await company(tx);
  await tx.execute(sql`
    INSERT INTO jobs (type, payload, requires, status, max_attempts, idempotency_key, flow_node, company_id, lease_token, leased_by_session)
    VALUES
      ('search_tavily', ${PAYLOAD}::jsonb, ${OLD_REQUIRES}, 'queued', 3, 'flow:search:loman.example', 'search', ${id}, NULL, NULL),
      ('search_tavily', ${PAYLOAD}::jsonb, ${OLD_REQUIRES}, 'leased', 3, 'flow:search_posts:loman.example', 'search_posts', ${id}, ${LEASE}, ${sessionId}),
      ('search_tavily', ${PAYLOAD}::jsonb, ${OLD_REQUIRES}, 'done', 3, 'flow:search:loman.example', 'search', ${id}, NULL, NULL),
      ('search_tavily', ${PAYLOAD}::jsonb, ${OLD_REQUIRES}, 'failed', 3, 'flow:search:loman.example', 'search', ${id}, NULL, NULL),
      ('feed_fetch', '{"urls":["https://loman.example/feed"]}', '{net}', 'queued', 3, 'flow:feeds:loman.example', 'feeds', ${id}, NULL, NULL)`);
}

async function snapshot(tx: DbOrTx) {
  const jobRows = await tx.execute<Record<string, unknown>>(sql`
    SELECT type, requires, status, payload, flow_node, idempotency_key, lease_token, leased_by_session
    FROM jobs ORDER BY type, status`);
  const sessions = await tx.execute<{ capabilities: string[] }>(
    sql`SELECT capabilities FROM worker_sessions ORDER BY id`,
  );
  return { jobs: [...jobRows], sessions: sessions.map((s) => s.capabilities) };
}

const hit = (url: string) => ({
  url,
  title: `About ${url}`,
  snippet: `Loman Brothers at ${url}`,
  text: `Loman Brothers employs 85 people. ${url}`,
  score: 0.5,
});

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
});

describe("web_search_job migration", () => {
  test("search_tavily jobs of every status become web_search with the new requires; other jobs and worker sessions stay", async () => {
    const worker = (await createWorkerToken(db, "w1")).id;
    const session = await sessionFor(db, worker, ["net", "search:tavily", "job:search_tavily"]);
    await rolledBack(async (tx) => {
      await seed(tx, session.id);
      await runMigration(tx);
      const { jobs: rows, sessions } = await snapshot(tx);
      const searches = rows.filter((r) => r.flow_node !== "feeds");
      expect(searches.map((r) => r.status)).toEqual(["done", "failed", "leased", "queued"]);
      for (const row of searches) {
        expect(row.type).toBe("web_search");
        expect(row.requires).toEqual([...JOBS.web_search.requires]);
        expect(row.payload).toEqual(JSON.parse(PAYLOAD));
      }
      expect(searches.map((r) => [r.idempotency_key, r.lease_token, r.leased_by_session])).toEqual([
        ["flow:search:loman.example", null, null],
        ["flow:search:loman.example", null, null],
        ["flow:search_posts:loman.example", LEASE, session.id],
        ["flow:search:loman.example", null, null],
      ]);
      expect(rows.filter((r) => r.flow_node === "feeds")).toEqual([
        {
          type: "feed_fetch",
          requires: ["net"],
          status: "queued",
          payload: { urls: ["https://loman.example/feed"] },
          flow_node: "feeds",
          idempotency_key: "flow:feeds:loman.example",
          lease_token: null,
          leased_by_session: null,
        },
      ]);
      expect(sessions).toEqual([["net", "search:tavily", "job:search_tavily"]]);
    });
  });

  test("a search an old worker leased before the API started completes through its session after the migration and lands its page", async () => {
    const { anon, db: appDb } = await testApp();
    db = appDb;
    const { token } = await createWorkerToken(db, "old");
    const old = workerApi(anon, token, {
      capabilities: ["net", "search:tavily", "job:search_tavily"],
    });
    const id = await company(db);
    await db.execute(sql`
      INSERT INTO jobs (type, payload, requires, status, max_attempts, idempotency_key, flow_node, company_id)
      VALUES ('search_tavily', ${PAYLOAD}::jsonb, ${OLD_REQUIRES}, 'queued', 3, 'flow:search:loman.example', 'search', ${id})`);
    const claim = await old.claim();
    expect(claim.status).toBe(200);
    const claimed = (await claim.json()) as { id: string; type: string; leaseToken: string }[];
    expect(claimed).toMatchObject([{ type: "search_tavily" }]);
    const job = claimed[0] as { id: string; leaseToken: string };

    await runMigration(db);
    const done = await old.complete(job.id, job.leaseToken, {
      results: [hit("https://news.example/loman")],
      credits: 1,
    });

    expect(done.status).toBe(204);
    const [row] = await db.select().from(jobs).where(eq(jobs.id, job.id));
    expect(row).toMatchObject({ type: "web_search", status: "done" });
    expect(row?.result).toMatchObject({ provider: "tavily" });
    const pages = await db
      .select({ url: companyPages.url, source: companyPages.source })
      .from(companyPages)
      .where(eq(companyPages.companyId, id));
    expect(pages).toEqual([{ url: "https://news.example/loman", source: "search" }]);
  });

  test("a queued search renamed by the migration is claimed by a worker offering search:web", async () => {
    const id = await company(db);
    await db.execute(sql`
      INSERT INTO jobs (type, payload, requires, status, max_attempts, idempotency_key, flow_node, company_id)
      VALUES ('search_tavily', ${PAYLOAD}::jsonb, '{net,search:tavily}', 'queued', 3, 'flow:search:loman.example', 'search', ${id})`);
    await runMigration(db);
    const worker = (await createWorkerToken(db, "new")).id;

    const claimed = await claimFor(db, worker, [...JOBS.web_search.requires]);

    expect(claimed).toMatchObject([{ type: "web_search" }]);
  });

  test("running the migration twice changes nothing more", async () => {
    const worker = (await createWorkerToken(db, "w1")).id;
    const session = await sessionFor(db, worker, ["net", "search:tavily"]);
    await rolledBack(async (tx) => {
      await seed(tx, session.id);
      await runMigration(tx);
      const once = await snapshot(tx);
      await runMigration(tx);
      expect(await snapshot(tx)).toEqual(once);
    });
  });
});
