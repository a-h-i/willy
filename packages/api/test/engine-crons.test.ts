import { beforeEach, describe, expect, test } from "bun:test";
import { silentLogger } from "@willy/shared/log";
import { eq, sql } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { issues } from "../src/db/schema";
import { issueRecorder } from "../src/issues/record";
import { startScheduler, tick } from "../src/scheduler";
import { edge, stepNode } from "./engine-fixtures";
import { testApp } from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];

const MINUTE = 60_000;
const start = new Date("2026-12-10T10:00:00Z");

let app: App;
let db: Db;
let t: Date;

beforeEach(async () => {
  t = start;
  ({ app, db } = await testApp({ now: () => t }));
});

const at = (minutes: number) => new Date(start.getTime() + minutes * MINUTE);

const send = (method: string, path: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const cron = (everyMinutes: number, enabled = true) => ({
  id: "daily",
  type: "cron",
  config: { everyMinutes, enabled },
});
const scheduled = (everyMinutes: number, enabled = true, tool = "alpha") => ({
  nodes: [cron(everyMinutes, enabled), stepNode("a", tool)],
  edges: [edge("daily", "a")],
});

async function create(doc: unknown): Promise<string> {
  const res = await send("POST", "/pipelines", { name: "Scheduled", doc });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

async function save(id: string, doc: unknown) {
  expect((await send("PUT", `/pipelines/${id}`, { name: "Scheduled", doc })).status).toBe(200);
}

/** How many runs the cron node fired, across versions. */
async function fired(id: string): Promise<number> {
  const { versions } = (await (await send("GET", `/pipelines/${id}`)).json()) as {
    versions: { version: number }[];
  };
  let total = 0;
  for (const { version } of versions) {
    const counts = (await (
      await send("GET", `/pipelines/${id}/counts?version=${version}`)
    ).json()) as {
      nodes: { nodeId: string; counts: { done: number } }[];
    };
    total += counts.nodes.find((n) => n.nodeId === "daily")?.counts.done ?? 0;
  }
  return total;
}

/** Runs `act` while every run insert for this pipeline raises. */
async function refusingRuns<T>(pipelineId: string, act: () => Promise<T>): Promise<T> {
  await db.execute(sql`CREATE FUNCTION refuse_run() RETURNS trigger AS $$
    BEGIN
      IF NEW.pipeline_id = ${sql.raw(`'${pipelineId}'`)} THEN RAISE EXCEPTION 'run refused'; END IF;
      RETURN NEW;
    END $$ LANGUAGE plpgsql`);
  await db.execute(
    sql`CREATE TRIGGER refuse_run BEFORE INSERT ON runs FOR EACH ROW EXECUTE FUNCTION refuse_run()`,
  );
  try {
    return await act();
  } finally {
    await db.execute(sql`DROP TRIGGER refuse_run ON runs`);
    await db.execute(sql`DROP FUNCTION refuse_run()`);
  }
}

/** Ends every running run so the next due cron can start one. */
const finishRuns = () => db.execute(sql`UPDATE runs SET state = 'done' WHERE state = 'running'`);

describe("cron triggers", () => {
  test("a due cron starts a run without an entity and is not due again until its interval passes", async () => {
    const id = await create(scheduled(60));

    await tick(db, at(59));
    expect(await fired(id)).toBe(0);
    await tick(db, at(60));
    expect(await fired(id)).toBe(1);
    await finishRuns();
    await tick(db, at(119));
    expect(await fired(id)).toBe(1);
    await tick(db, at(120));
    expect(await fired(id)).toBe(2);
  });

  test("a disabled cron never fires", async () => {
    const id = await create(scheduled(60, false));
    await tick(db, at(600));
    expect(await fired(id)).toBe(0);
  });

  test("a save changing only another node keeps the cron's time; one changing its interval restarts it", async () => {
    const id = await create(scheduled(60));
    t = at(30);
    await save(id, scheduled(60, true, "beta"));
    await tick(db, at(60));
    expect(await fired(id)).toBe(1);

    await finishRuns();
    t = at(90);
    await save(id, scheduled(45));
    await tick(db, at(120));
    expect(await fired(id)).toBe(1);
    await tick(db, at(135));
    expect(await fired(id)).toBe(2);
  });

  test("while a run is active the cron is skipped, and the next interval fires", async () => {
    const id = await create(scheduled(60));
    await tick(db, at(60));
    await tick(db, at(120));
    expect(await fired(id)).toBe(1);
    await finishRuns();
    await tick(db, at(179));
    expect(await fired(id)).toBe(1);
    await tick(db, at(180));
    expect(await fired(id)).toBe(2);
  });

  test("a cron whose start fails is reported and the next cron still fires", async () => {
    const failing = await create(scheduled(60));
    const healthy = await create(scheduled(61));
    const result = await refusingRuns(failing, () => tick(db, at(61)));
    expect(result.cronFailures).toEqual([
      { pipelineId: failing, nodeId: "daily", message: expect.stringContaining("run refused") },
    ]);
    expect(await fired(failing)).toBe(0);
    expect(await fired(healthy)).toBe(1);
  });

  test("the scheduler records a failed cron as a scheduler issue", async () => {
    const failing = await create(scheduled(60));
    const recorded = () => db.select().from(issues).where(eq(issues.kind, "scheduler"));
    await refusingRuns(failing, async () => {
      const scheduler = startScheduler(db, {
        intervalMs: 60_000,
        logger: silentLogger,
        issues: issueRecorder(db, silentLogger, () => at(60)),
        now: () => at(60),
      });
      try {
        for (let i = 0; i < 200 && (await recorded()).length < 1; i++) await Bun.sleep(5);
      } finally {
        scheduler.stop();
        await Bun.sleep(50);
      }
    });
    const [issue] = await recorded();
    expect(issue).toMatchObject({ source: "api", level: "error" });
    expect(issue?.lastMessage).toContain(`cron daily of pipeline ${failing}`);
  });
});
