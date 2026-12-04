import { type Logger, silentLogger } from "@willy/shared/log";
import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client";
import { jobs } from "../db/schema";
import { prepareStep } from "../flows/steps";
import { prepareQualifyFit } from "../qualify/prepare";
import type { AppliedJob } from "./appliers";
import { complete, type EndedAttempt, fail, type LeaseGuard, release, type Tx } from "./queue";

/** What a completion's result gives its applier, or why the attempt ends without applying it. */
async function prepare(
  db: Db,
  id: string,
  leaseToken: string,
  result: unknown,
  logger: Logger,
): Promise<{ prepared?: unknown } | { release: string } | { invalid: string } | "lost"> {
  const [job] = await db
    .select({
      id: jobs.id,
      type: jobs.type,
      flowNode: jobs.flowNode,
      payload: jobs.payload,
      leaseLlm: jobs.leaseLlm,
      leasePromptSha256: jobs.leasePromptSha256,
      lastError: jobs.lastError,
    })
    .from(jobs)
    .where(and(eq(jobs.id, id), eq(jobs.leaseToken, leaseToken)));
  if (!job) return "lost";
  if (job.type !== "qualify_fit") return { prepared: prepareStep(job, result) };
  const fit = prepareQualifyFit(job, result, (trimmed) =>
    logger.debug({ jobId: id, trimmed }, "fit citations trimmed"),
  );
  return "release" in fit || "invalid" in fit ? fit : { prepared: fit };
}

/** Completes a leased job: prepares its result from the job read once, unlocked, then applies it in `complete()`; a fit whose prompt changed in the lease is released, or ends the attempt when its previous lease ended so too; an output its schema refuses ends the attempt. */
export async function completeLeased(
  db: Db,
  id: string,
  leaseToken: string,
  result: unknown,
  apply: (tx: Tx, job: AppliedJob, now: Date) => Promise<void>,
  opts: LeaseGuard = {},
  logger: Logger = silentLogger,
): Promise<"ok" | "lost" | { invalid: EndedAttempt } | { released: string }> {
  const prepared = await prepare(db, id, leaseToken, result, logger);
  if (prepared === "lost") return "lost";
  if ("release" in prepared) {
    const released = await release(db, id, leaseToken, prepared.release, opts);
    return released === "lost" ? "lost" : { released: prepared.release };
  }
  if ("invalid" in prepared) {
    const ended = await fail(db, id, leaseToken, prepared.invalid, opts);
    return ended === "lost" ? "lost" : { invalid: ended };
  }
  return complete(
    db,
    id,
    leaseToken,
    result,
    (tx, job, now) => apply(tx, { ...job, prepared: prepared.prepared }, now),
    opts,
  );
}
