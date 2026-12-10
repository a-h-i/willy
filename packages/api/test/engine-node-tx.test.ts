import { beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../src/db/client";
import { runNodes, runs, settings } from "../src/db/schema";
import { registerNodeType, startRun } from "../src/engine";
import { insertPipeline } from "./engine-fixtures";
import { testApp } from "./helpers";

registerNodeType(
  {
    type: "test.write",
    label: "Test write",
    configSchema: z.object({ key: z.string(), throws: z.boolean() }),
    inPorts: ["in"],
    outPorts: () => ["out"],
    execution: "inline",
  },
  async ({ tx, node }) => {
    await tx.insert(settings).values({ key: node.config.key, value: true });
    if (node.config.throws) throw new Error("write failed");
    return { ports: ["out"] };
  },
);

let db: Db;
let userId: string;

beforeEach(async () => {
  let user: { id: string };
  ({ db, user } = await testApp());
  userId = user.id;
});

async function runWrite(key: string, throws: boolean) {
  const pipelineId = await insertPipeline(db, {
    nodes: [{ id: "w", type: "test.write", config: { key, throws } }],
    edges: [],
  });
  const started = await db.transaction((tx) =>
    startRun(tx, { pipelineId, entity: null, trigger: { kind: "click", userId } }),
  );
  if (!("runId" in started)) throw new Error("run not started");
  const [run] = await db.select().from(runs).where(eq(runs.id, started.runId));
  const [node] = await db.select().from(runNodes).where(eq(runNodes.runId, started.runId));
  const rows = await db.select().from(settings).where(eq(settings.key, key));
  return { run, node, rows };
}

describe("an inline node's transaction", () => {
  test("keeps the node's writes when it succeeds", async () => {
    const { run, rows } = await runWrite("test.tx.kept", false);
    expect(run?.state).toBe("done");
    expect(rows).toHaveLength(1);
  });

  test("rolls the node's writes back when it throws and stops the run at it", async () => {
    const { run, node, rows } = await runWrite("test.tx.dropped", true);
    expect(run?.state).toBe("stopped");
    expect(node).toMatchObject({ nodeId: "w", state: "failed", error: "write failed" });
    expect(rows).toEqual([]);
  });
});
