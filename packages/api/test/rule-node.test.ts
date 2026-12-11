import { beforeEach, describe, expect, test } from "bun:test";
import type { JsonValue } from "@willy/shared/engine";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../src/db/client";
import { runNodes, runs } from "../src/db/schema";
import { type NodeResult, registerNodeType, startRun } from "../src/engine";
import { edge, insertCompany, insertPipeline } from "./engine-fixtures";
import { testApp } from "./helpers";

const seen = new Map<string, Record<string, NodeResult>>();

registerNodeType(
  {
    type: "test.rule_capture",
    label: "Test rule capture",
    configSchema: z.object({}),
    inPorts: ["in"],
    outPorts: () => ["out"],
    execution: "inline",
  },
  async ({ run, results }) => {
    seen.set(run.id, await results());
    return { ports: ["out"] };
  },
);

type App = Awaited<ReturnType<typeof testApp>>["app"];

let app: App;
let db: Db;
let userId: string;
let companyId: string;

const send = (method: string, path: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

beforeEach(async () => {
  let user: { id: string };
  ({ app, db, user } = await testApp());
  userId = user.id;
  companyId = (await insertCompany(db)).id;
  const res = await send("POST", `/entities/company/${companyId}/evidence`, {
    kind: "fact.team_size",
    value: { count: 250 },
    source: { url: "https://acme.example/about" },
  });
  expect(res.status).toBe(201);
});

const rule = (id: string, config: { [key: string]: JsonValue }) => ({ id, type: "rule", config });

async function run(nodes: ReturnType<typeof rule>[]) {
  const pipelineId = await insertPipeline(db, {
    nodes: [...nodes, { id: "c", type: "test.rule_capture", config: {} }],
    edges: nodes.map((n) => edge(n.id, "c")),
  });
  const started = await db.transaction((tx) =>
    startRun(tx, {
      pipelineId,
      entity: { type: "company", id: companyId },
      trigger: { kind: "click", userId },
    }),
  );
  if (!("runId" in started)) throw new Error("run not started");
  const [row] = await db.select().from(runs).where(eq(runs.id, started.runId));
  return { run: row, results: seen.get(started.runId) };
}

const issuePaths = async (res: Response) => {
  expect(res.status).toBe(400);
  const body = (await res.json()) as { error: string; issues: { path: (string | number)[] }[] };
  return body.issues.map((i) => i.path.join("."));
};

describe("the rule node", () => {
  test("a matching rule's points and disqualify outcomes reach a downstream node's results", async () => {
    const { run: done, results } = await run([
      rule("big", {
        label: "Big team",
        condition: 'view["fact.team_size"].count > 100',
        effect: { kind: "points", points: 20 },
      }),
      rule("huge", {
        label: "Too large for audits",
        condition: '"fact.team_size" in view && view["fact.team_size"].count > 200',
        effect: { kind: "disqualify" },
        service: "audit",
      }),
    ]);

    expect(done?.state).toBe("done");
    expect(results?.big).toMatchObject({
      type: "rule",
      ports: ["out"],
      outcome: {
        label: "Big team",
        matched: true,
        effect: { kind: "points", points: 20 },
        service: null,
      },
    });
    expect(results?.huge?.outcome).toEqual({
      label: "Too large for audits",
      matched: true,
      effect: { kind: "disqualify" },
      service: "audit",
    });
  });

  test("a rule whose condition is false has matched false", async () => {
    const { results } = await run([
      rule("small", {
        label: "Small team",
        condition: 'view["fact.team_size"].count < 10',
        effect: { kind: "points", points: 5 },
      }),
    ]);

    expect(results?.small?.outcome).toEqual({
      label: "Small team",
      matched: false,
      effect: { kind: "points", points: 5 },
      service: null,
    });
  });

  test("a condition that fails when it runs stops the run at the rule", async () => {
    const { run: stopped } = await run([
      rule("missing", {
        label: "Missing kind",
        condition: 'view["fact.founded"].year > 2000',
        effect: { kind: "disqualify" },
      }),
    ]);

    expect(stopped?.state).toBe("stopped");
    expect(stopped?.reason).toStartWith("missing: ");
    const nodes = await db
      .select({ nodeId: runNodes.nodeId, state: runNodes.state })
      .from(runNodes)
      .where(eq(runNodes.runId, stopped?.id ?? ""));
    expect(nodes).toContainEqual({ nodeId: "missing", state: "failed" });
  });

  test("a save refuses a bad condition, a bad effect and a service that is not a slug, under their config paths", async () => {
    const res = await send("POST", "/pipelines", {
      name: "Rules",
      doc: {
        nodes: [
          rule("a", { label: "Not bool", condition: "1 + 1", effect: { kind: "disqualify" } }),
          rule("b", {
            label: "Broken",
            condition: 'view["x"] >',
            effect: { kind: "points", points: 0 },
          }),
          rule("c", {
            label: "Bad slug",
            condition: "true",
            effect: { kind: "disqualify" },
            service: "Not A Slug",
          }),
        ],
        edges: [],
      },
    });

    expect(await issuePaths(res)).toEqual([
      "doc.nodes.0.config.condition",
      "doc.nodes.1.config.effect.points",
      "doc.nodes.1.config.condition",
      "doc.nodes.2.config.service",
    ]);
  });
});
