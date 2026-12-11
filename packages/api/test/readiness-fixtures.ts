import type { JsonValue, PipelineDoc } from "@willy/shared/engine";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { runs, services } from "../src/db/schema";
import { startRun } from "../src/engine";
import { insertPipeline } from "./engine-fixtures";

type Node = { id: string; type: string; config: JsonValue };

/** A service's score in a readiness run: rule points (1..100), or disqualified. */
export type ScoreSpec = number | "disqualified";

/** Inserts active services by slug; returns their ids by slug. */
export async function insertServices(
  db: Db,
  slugs: string[],
  active = true,
): Promise<Record<string, string>> {
  const rows = await db
    .insert(services)
    .values(slugs.map((slug) => ({ slug, name: `Service ${slug}`, pitch: slug, active })))
    .returning({ id: services.id, slug: services.slug });
  return Object.fromEntries(rows.map((r) => [r.slug, r.id]));
}

/** A rules, rank and readiness chain giving each named service its score; unnamed active services get no row. */
export function scoreDoc(scores: Record<string, ScoreSpec>): PipelineDoc {
  const rules = Object.entries(scores).map(
    ([slug, spec]): Node => ({
      id: `r_${slug}`,
      type: "rule",
      config: {
        label: slug,
        condition: "true",
        effect: (spec === "disqualified"
          ? { kind: "disqualify" }
          : { kind: "points", points: spec }) as JsonValue,
        service: slug,
      },
    }),
  );
  const nodes: Node[] = [
    ...rules,
    { id: "rank", type: "rank", config: {} },
    { id: "ready", type: "readiness", config: { services: "all" } },
  ];
  return {
    nodes,
    edges: nodes.slice(1).map((n, i) => ({
      from: { node: nodes[i]?.id ?? "", port: "out" },
      to: { node: n.id, port: "in" },
    })),
  } as PipelineDoc;
}

/** Runs a fresh rules, rank and readiness pipeline on the company at `now`; returns the pipeline id. */
export async function score(
  db: Db,
  userId: string,
  companyId: string,
  scores: Record<string, ScoreSpec>,
  now: Date,
): Promise<string> {
  const pipelineId = await insertPipeline(db, scoreDoc(scores), "Scores");
  await runOn(db, userId, pipelineId, companyId, now);
  return pipelineId;
}

/** Starts the pipeline on the company at `now`; returns the run id. */
export async function startOn(
  db: Db,
  userId: string,
  pipelineId: string,
  companyId: string,
  now: Date,
): Promise<string> {
  const started = await db.transaction((tx) =>
    startRun(
      tx,
      {
        pipelineId,
        entity: { type: "company", id: companyId },
        trigger: { kind: "click", userId },
      },
      { now },
    ),
  );
  if (!("runId" in started)) throw new Error(`run not started: ${started.skipped}`);
  return started.runId;
}

/** Runs the pipeline on the company at `now` and checks it ended done. */
export async function runOn(
  db: Db,
  userId: string,
  pipelineId: string,
  companyId: string,
  now: Date,
): Promise<void> {
  const runId = await startOn(db, userId, pipelineId, companyId, now);
  const [run] = await db.select({ state: runs.state }).from(runs).where(eq(runs.id, runId));
  if (run?.state !== "done") throw new Error(`run ended ${run?.state}`);
}
