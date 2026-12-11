import { beforeEach, describe, expect, test } from "bun:test";
import type { QueueView } from "@willy/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { jobs } from "../src/db/schema";
import { claimLeases, enqueue } from "../src/jobs/queue";
import { createWorkerToken } from "../src/workers/tokens";
import { sessionFor, testApp } from "./helpers";

const T = new Date("2026-12-01T10:00:00Z");

let app: Awaited<ReturnType<typeof testApp>>["app"];
let db: Db;
let workerId: string;

beforeEach(async () => {
  ({ app, db } = await testApp({ now: () => T }));
  workerId = (await createWorkerToken(db, "w1")).id;
});

const queue = async () => (await (await app.request("/queue")).json()) as QueueView;
const ping = (requires: string[] = []) =>
  enqueue(db, "ping", { message: "hi" }, { now: T, requires });

describe("GET /queue", () => {
  test("reads queued and leased jobs as groups with waiting and running, most waiting first", async () => {
    await ping(["net"]);
    await ping(["cred:github"]);
    await ping(["cred:github"]);
    const session = await sessionFor(db, workerId, ["job:ping", "net"], { now: T });
    await claimLeases(db, session, ["net"], ["job:ping"], 1, 60, { now: T });
    expect(await queue()).toEqual({
      groups: [
        {
          type: "ping",
          requires: ["job:ping", "cred:github"],
          requiresAny: [],
          waiting: 2,
          running: 0,
          offered: false,
        },
        {
          type: "ping",
          requires: ["job:ping", "net"],
          requiresAny: [],
          waiting: 0,
          running: 1,
          offered: true,
        },
      ],
    });
  });

  test("a group no live session offers reads not offered, and offered once a session declaring it opens", async () => {
    await ping(["cred:github"]);
    expect((await queue()).groups[0]?.offered).toBe(false);
    await sessionFor(db, workerId, ["job:ping", "cred:github"], { now: T });
    expect((await queue()).groups[0]?.offered).toBe(true);
  });

  test("an any-of requirement set is one group", async () => {
    await ping();
    await ping();
    await db.update(jobs).set({ requires: [], requiresAny: ["llm:x:m", "llm:y:m"] });
    expect((await queue()).groups).toEqual([
      {
        type: "ping",
        requires: [],
        requiresAny: ["llm:x:m", "llm:y:m"],
        waiting: 2,
        running: 0,
        offered: false,
      },
    ]);
  });

  test("done and failed jobs are not counted", async () => {
    const done = await ping();
    const failed = await ping(["net"]);
    await db.update(jobs).set({ status: "done" }).where(eq(jobs.id, done.id));
    await db.update(jobs).set({ status: "failed" }).where(eq(jobs.id, failed.id));
    expect(await queue()).toEqual({ groups: [] });
  });

  test("carries the as-of header", async () => {
    const res = await app.request("/queue");
    expect(res.headers.get("x-willy-as-of")).not.toBeNull();
  });
});
