import { beforeEach, describe, expect, test } from "bun:test";
import { asc, eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { runNodes } from "../src/db/schema";
import { startRun } from "../src/engine";
import { createMcpToken } from "../src/users/mcp-tokens";
import { insertCompany, insertPipeline, portEdge, stepNode, waitNode } from "./engine-fixtures";
import { captureRefresh, testApp } from "./helpers";
import { callTool } from "./mcp-helpers";

type Setup = Awaited<ReturnType<typeof testApp>>;

const NOW = new Date("2026-12-03T09:00:00.000Z");
const QUESTION = "Send the intro to this company?";

let setup: Setup;
let db: Db;
let token: string;

beforeEach(async () => {
  setup = await testApp({ now: () => NOW });
  db = setup.db;
  const created = await createMcpToken(db, setup.user.id, "Claude Code", NOW);
  if (created === "name_taken") throw new Error("token name taken");
  token = created.token;
});

const call = (name: string, args: Record<string, unknown>) =>
  callTool(setup.anon, token, name, args);

async function heldRun(domain = "acme.example"): Promise<{ runId: string; pipelineId: string }> {
  const pipelineId = await insertPipeline(
    db,
    {
      nodes: [
        { id: "ok", type: "approval", config: { question: QUESTION } },
        stepNode("go", "send"),
      ],
      edges: [portEdge("ok", "approved", "go")],
    },
    "Outreach gate",
  );
  const entity = await insertCompany(db, domain);
  const started = await db.transaction((tx) =>
    startRun(
      tx,
      { pipelineId, entity, trigger: { kind: "click", userId: setup.user.id } },
      { now: NOW },
    ),
  );
  if (!("runId" in started)) throw new Error("run not started");
  return { runId: started.runId, pipelineId };
}

const nodesOf = (runId: string) =>
  db
    .select({ nodeId: runNodes.nodeId, state: runNodes.state, outcome: runNodes.outcome })
    .from(runNodes)
    .where(eq(runNodes.runId, runId))
    .orderBy(asc(runNodes.nodeId));

describe("list_approvals", () => {
  test("lists the pending approvals with their question and the total", async () => {
    const { runId, pipelineId } = await heldRun();
    const listed = await call("list_approvals", {});
    expect(listed.isError).toBe(false);
    expect(listed.body).toEqual({
      items: [
        {
          runId,
          nodeId: "ok",
          question: QUESTION,
          pipelineId,
          pipelineName: "Outreach gate",
          version: 1,
          entity: { type: "company", id: expect.any(String), name: "acme.example" },
          heldSince: NOW.toISOString(),
        },
      ],
      total: 1,
    });
  });
});

describe("decide_approval", () => {
  test("approves through mcp and the run goes on", async () => {
    const { runId } = await heldRun();
    const refresh = captureRefresh();
    try {
      const decided = await call("decide_approval", { runId, nodeId: "ok", decision: "approve" });
      expect(decided.isError).toBe(false);
      const outcome = {
        decision: "approve",
        note: null,
        by: setup.user.id,
        at: NOW.toISOString(),
        via: "mcp",
      };
      expect(decided.body).toEqual(outcome);
      expect(await nodesOf(runId)).toEqual([
        { nodeId: "go", state: "queued", outcome: null },
        { nodeId: "ok", state: "done", outcome },
      ]);
      expect(refresh.messages.map((m) => m.subject)).toContain("refresh.pipelines");
    } finally {
      refresh.restore();
    }
  });

  test("rejects with a note", async () => {
    const { runId } = await heldRun();
    const decided = await call("decide_approval", {
      runId,
      nodeId: "ok",
      decision: "reject",
      note: "not now",
    });
    expect(decided.body).toMatchObject({ decision: "reject", note: "not now", via: "mcp" });
  });

  test("a decided approval is refused with not_waiting and a node that is not an approval with not_found", async () => {
    const { runId } = await heldRun();
    await call("decide_approval", { runId, nodeId: "ok", decision: "approve" });
    const again = await call("decide_approval", { runId, nodeId: "ok", decision: "reject" });
    expect(again.isError).toBe(true);
    expect(again.body).toMatchObject({
      error: "not_waiting",
      hint: expect.stringContaining("list_approvals"),
    });
    const waitPipeline = await insertPipeline(db, { nodes: [waitNode("w")], edges: [] });
    const started = await db.transaction((tx) =>
      startRun(tx, {
        pipelineId: waitPipeline,
        entity: null,
        trigger: { kind: "click", userId: setup.user.id },
      }),
    );
    if (!("runId" in started)) throw new Error("run not started");
    const other = await call("decide_approval", {
      runId: started.runId,
      nodeId: "w",
      decision: "approve",
    });
    expect(other.isError).toBe(true);
    expect(other.body).toMatchObject({ error: "not_found" });
  });

  test("an unknown decision is refused as invalid", async () => {
    const { runId } = await heldRun();
    const refused = await call("decide_approval", { runId, nodeId: "ok", decision: "maybe" });
    expect(refused.isError).toBe(true);
    expect(refused.body).toMatchObject({ error: "invalid" });
    expect(await nodesOf(runId)).toMatchObject([{ nodeId: "go" }, { nodeId: "ok", state: "held" }]);
  });
});
