import type { Approval, ApprovalOutcome, Approvals, ApprovalsQuery } from "@willy/shared/engine";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../../db/client";
import { companies, pipelines, pipelineVersions, runNodes, runs } from "../../db/schema";
import type { Tx } from "../../jobs/queue";
import { registerNodeType } from "../registry";
import { advance, type EngineOptions } from "../run";

const APPROVAL = "approval";

/** At most this many pending approvals are listed. */
const APPROVALS_LIMIT = 100;

registerNodeType({
  type: APPROVAL,
  label: "Approval",
  configSchema: z.object({ question: z.string().trim().min(1).max(500) }),
  inPorts: ["in"],
  outPorts: () => ["approved", "rejected"],
  execution: "wait",
});

/** The node of the run's version, as `n`, for a query over `run_nodes` joined to `pipeline_versions`. */
const docNode = sql`jsonb_path_query_first(${pipelineVersions.doc}, '$.nodes[*] ? (@.id == $id)',
  jsonb_build_object('id', ${runNodes.nodeId}))`;

/** The oldest held approvals of running runs, of one run or node when asked, up to the limit, and how many there are. */
export async function listApprovals(db: Db, query: ApprovalsQuery = {}): Promise<Approvals> {
  const rows = await db
    .select({
      runId: runNodes.runId,
      nodeId: runNodes.nodeId,
      question: sql<string>`${docNode}->'config'->>'question'`,
      pipelineId: runs.pipelineId,
      pipelineName: pipelines.name,
      version: pipelineVersions.version,
      entityId: companies.id,
      entityName: companies.name,
      heldSince: sql<string>`to_char(${runNodes.startedAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
      total: sql<number>`(count(*) OVER ())::int`,
    })
    .from(runNodes)
    .innerJoin(runs, eq(runs.id, runNodes.runId))
    .innerJoin(pipelines, eq(pipelines.id, runs.pipelineId))
    .innerJoin(pipelineVersions, eq(pipelineVersions.id, runs.versionId))
    .leftJoin(companies, and(eq(runs.entityType, "company"), eq(companies.id, runs.entityId)))
    .where(
      and(
        eq(runNodes.state, "held"),
        isNotNull(runNodes.startedAt),
        eq(runs.state, "running"),
        sql`${docNode}->>'type' = ${APPROVAL}`,
        query.runId === undefined ? undefined : eq(runNodes.runId, query.runId),
        query.nodeId === undefined ? undefined : eq(runNodes.nodeId, query.nodeId),
      ),
    )
    .orderBy(runNodes.startedAt, runNodes.runId, runNodes.nodeId)
    .limit(APPROVALS_LIMIT);
  const items = rows.map(
    (r): Approval => ({
      runId: r.runId,
      nodeId: r.nodeId,
      question: r.question,
      pipelineId: r.pipelineId,
      pipelineName: r.pipelineName,
      version: r.version,
      entity:
        r.entityId && r.entityName !== null
          ? { type: "company", id: r.entityId, name: r.entityName }
          : null,
      heldSince: r.heldSince,
    }),
  );
  return { items, total: rows[0]?.total ?? 0 };
}

/** A person's decision on an approval node, and where it was made. */
export interface ApprovalDecision {
  runId: string;
  nodeId: string;
  decision: ApprovalOutcome["decision"];
  note?: string;
  userId: string;
  via: ApprovalOutcome["via"];
}

/** Decides a held approval node: approve takes `approved`, reject takes `rejected`; not found unless the run has an approval node of that id, not waiting unless it is held in a running run. */
export async function decideApproval(
  tx: Tx,
  input: ApprovalDecision,
  opts: EngineOptions = {},
): Promise<{ decided: ApprovalOutcome } | "not_found" | "not_waiting"> {
  const { runId, nodeId, decision } = input;
  const [row] = await tx
    .select({ type: sql<string | null>`${docNode}->>'type'` })
    .from(runNodes)
    .innerJoin(runs, eq(runs.id, runNodes.runId))
    .innerJoin(pipelineVersions, eq(pipelineVersions.id, runs.versionId))
    .where(and(eq(runNodes.runId, runId), eq(runNodes.nodeId, nodeId)));
  if (row?.type !== APPROVAL) return "not_found";
  const outcome: ApprovalOutcome = {
    decision,
    note: input.note || null,
    by: input.userId,
    at: (opts.now ?? new Date()).toISOString(),
    via: input.via,
  };
  const ports = [decision === "approve" ? "approved" : "rejected"];
  const applied = await advance(tx, runId, { nodeId, decided: { ports, outcome } }, opts);
  return applied ? { decided: outcome } : "not_waiting";
}
