import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { workerSessions, workers } from "../src/db/schema";
import { ensureLocalWorkerToken } from "../src/dev-worker-token";
import { openSession } from "../src/workers/sessions";
import { authenticateWorker } from "../src/workers/tokens";
import { IDENTIFY, testApp } from "./helpers";

let db: Db;
let dir: string;
let envFile: string;

beforeEach(async () => {
  ({ db } = await testApp());
  dir = mkdtempSync(join(tmpdir(), "willy-dev-"));
  envFile = join(dir, ".env.local");
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

const localRows = () => db.select().from(workers).where(eq(workers.name, "local"));
const activeLocalRows = async () => (await localRows()).filter((row) => row.revokedAt === null);

describe("ensureLocalWorkerToken", () => {
  test("first run creates the local worker and stores its token", async () => {
    const token = await ensureLocalWorkerToken(db, envFile);
    expect(readFileSync(envFile, "utf8")).toContain(`WILLY_WORKER_TOKEN=${token}`);
    expect((await authenticateWorker(db, token))?.name).toBe("local");
  });

  test("a later run reuses the stored token", async () => {
    const first = await ensureLocalWorkerToken(db, envFile);
    expect(await ensureLocalWorkerToken(db, envFile)).toBe(first);
    expect(await localRows()).toHaveLength(1);
  });

  test("a missing env file with an existing local worker replaces it without conflict", async () => {
    const first = await ensureLocalWorkerToken(db, envFile);
    rmSync(envFile);
    const second = await ensureLocalWorkerToken(db, envFile);
    expect(second).not.toBe(first);
    expect(await authenticateWorker(db, first)).toBeNull();
    expect(await authenticateWorker(db, second)).not.toBeNull();
    expect(await activeLocalRows()).toHaveLength(1);
    expect(await localRows()).toHaveLength(2);
  });

  test("a stored token the database does not know is replaced and other settings are kept", async () => {
    writeFileSync(envFile, "OTHER=1\nWILLY_WORKER_TOKEN=wly_stale\n");
    const token = await ensureLocalWorkerToken(db, envFile);
    const content = readFileSync(envFile, "utf8");
    expect(content).toContain("OTHER=1");
    expect(content).toContain(`WILLY_WORKER_TOKEN=${token}`);
    expect(content).not.toContain("wly_stale");
  });

  test("the env file is readable by its owner only, even when it existed before", async () => {
    writeFileSync(envFile, "OTHER=1\n", { mode: 0o644 });
    await ensureLocalWorkerToken(db, envFile);
    expect(statSync(envFile).mode & 0o777).toBe(0o600);
  });

  test("replacing the local token ends the old token's sessions", async () => {
    const first = await ensureLocalWorkerToken(db, envFile);
    const worker = await authenticateWorker(db, first);
    if (!worker) throw new Error("local worker missing");
    await openSession(db, worker.id, IDENTIFY, new Date());
    rmSync(envFile);
    await ensureLocalWorkerToken(db, envFile);
    const rows = await db
      .select({ endedAt: workerSessions.endedAt, endReason: workerSessions.endReason })
      .from(workerSessions)
      .where(eq(workerSessions.workerId, worker.id));
    expect(rows).toEqual([{ endedAt: expect.any(Date), endReason: "revoked" }]);
  });

  test("a revoked local worker is replaced", async () => {
    const first = await ensureLocalWorkerToken(db, envFile);
    await db.update(workers).set({ revokedAt: new Date() }).where(eq(workers.name, "local"));
    const second = await ensureLocalWorkerToken(db, envFile);
    expect(second).not.toBe(first);
    expect(await authenticateWorker(db, second)).not.toBeNull();
  });
});
