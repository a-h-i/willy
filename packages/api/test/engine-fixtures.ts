import type { EntityRef, PipelineDoc } from "@willy/shared/engine";
import { z } from "zod";
import type { Db } from "../src/db/client";
import { companies, pipelines, pipelineVersions } from "../src/db/schema";
import { registerNodeType } from "../src/engine";

registerNodeType(
  {
    type: "test.step",
    label: "Test step",
    configSchema: z.object({ tool: z.string(), buildThrows: z.boolean().optional() }),
    inPorts: ["in"],
    outPorts: () => ["out"],
    execution: "step",
  },
  async ({ node }) => {
    if (node.config.buildThrows) throw new Error("build failed");
    return { kind: "tool", tool: node.config.tool, input: {} };
  },
);

registerNodeType({
  type: "test.wait",
  label: "Test wait",
  configSchema: z.object({}),
  inPorts: ["in"],
  outPorts: () => ["yes", "no"],
  execution: "wait",
});

/** A `test.wait` node, held until a decision takes `yes` or `no`. */
export const waitNode = (id: string) => ({ id, type: "test.wait", config: {} });

/** An edge from `from`'s `port` to `to`'s `in` port. */
export const portEdge = (from: string, port: string, to: string) => ({
  from: { node: from, port },
  to: { node: to, port: "in" },
});

/** A `test.step` node calling `tool`. */
export const stepNode = (id: string, tool: string, buildThrows = false) => ({
  id,
  type: "test.step",
  config: { tool, buildThrows },
});

/** An edge from `from`'s `out` port to `to`'s `in` port. */
export const edge = (from: string, to: string) => ({
  from: { node: from, port: "out" },
  to: { node: to, port: "in" },
});

/** Inserts a pipeline with one version holding `doc`; returns the pipeline id. */
export async function insertPipeline(db: Db, doc: PipelineDoc, name = "Test"): Promise<string> {
  const [pipeline] = await db.insert(pipelines).values({ name }).returning();
  if (!pipeline) throw new Error("pipeline insert returned no row");
  await db.insert(pipelineVersions).values({ pipelineId: pipeline.id, version: 1, doc });
  return pipeline.id;
}

/** Inserts a company and returns it as an entity. */
export async function insertCompany(db: Db, domain = "acme.example"): Promise<EntityRef> {
  const [row] = await db.insert(companies).values({ domain, name: domain }).returning();
  if (!row) throw new Error("company insert returned no row");
  return { type: "company", id: row.id };
}

/** A step result with one finding of `kind`. */
export const findingResult = (kind: string, value: unknown, url = "https://acme.example/") => ({
  findings: [{ kind, value, source: { url }, seenAt: "2026-12-01T00:00:00Z" }],
});
