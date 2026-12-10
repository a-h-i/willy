import { errorMessage, type Logger, silentLogger } from "@willy/shared/log";
import { and, asc, eq, lte, sql } from "drizzle-orm";
import { pipelineCrons } from "../db/schema";
import type { Tx } from "../jobs/queue";
import { startRun } from "./run";

/** A due cron whose run could not be started. */
export interface CronFailure {
  pipelineId: string;
  nodeId: string;
  message: string;
}

/** Starts a run without an entity for each due cron, each in its own savepoint, and moves every due cron one interval past now. */
export async function fireDueCrons(
  tx: Tx,
  now: Date,
  logger: Logger = silentLogger,
): Promise<CronFailure[]> {
  const due = await tx
    .select({ pipelineId: pipelineCrons.pipelineId, nodeId: pipelineCrons.nodeId })
    .from(pipelineCrons)
    .where(lte(pipelineCrons.nextAt, now))
    .orderBy(asc(pipelineCrons.nextAt), asc(pipelineCrons.pipelineId), asc(pipelineCrons.nodeId));
  const failures: CronFailure[] = [];
  for (const { pipelineId, nodeId } of due) {
    try {
      const started = await tx.transaction((sp) =>
        startRun(
          sp,
          { pipelineId, entity: null, trigger: { kind: "cron", nodeId } },
          { now, logger },
        ),
      );
      logger.debug({ pipelineId, nodeId, started }, "cron fired");
    } catch (err) {
      failures.push({ pipelineId, nodeId, message: errorMessage(err) });
    }
    await tx
      .update(pipelineCrons)
      .set({
        nextAt: sql`${now.toISOString()}::timestamptz + ${pipelineCrons.everyMinutes} * interval '1 minute'`,
      })
      .where(and(eq(pipelineCrons.pipelineId, pipelineId), eq(pipelineCrons.nodeId, nodeId)));
  }
  return failures;
}
