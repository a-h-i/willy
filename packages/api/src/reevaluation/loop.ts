import { type Logger, silentLogger } from "@willy/shared/log";
import { and, asc, eq, lt, or, sql } from "drizzle-orm";
import { lockCompany } from "../companies/lock";
import type { Db } from "../db/client";
import { companies, reevaluations } from "../db/schema";
import { errorMessage, type IssueRecorder, noIssues, recordSweepFailure } from "../issues/record";
import { type AfterCommit, type ApplyContext, runAfterCommit } from "../jobs/after-commit";
import { reevaluateCompany } from "./pass";

/** Most companies one round passes. */
const ROUND_LIMIT = 200;
const BACKOFF_BASE_S = 30;
const BACKOFF_MAX_S = 3_600;
/** The highest doubling counted; 30 s × 2^7 is past the cap. */
const BACKOFF_MAX_DOUBLINGS = 7;
const MAX_ERROR = 1_000;

const outstanding = lt(reevaluations.done, reevaluations.requested);

/** Passes up to `ROUND_LIMIT` outstanding companies not waiting out a backoff, first-pass companies then oldest mark first, one transaction each; a company another transaction holds is left for a later round. */
export async function reevaluateRound(
  db: Db,
  now: Date,
  ctx: { logger: Logger; issues: IssueRecorder },
  pass: typeof reevaluateCompany = reevaluateCompany,
): Promise<{ passed: number; failed: number }> {
  const due = await db
    .select({ id: reevaluations.companyId, domain: companies.domain })
    .from(reevaluations)
    .innerJoin(companies, eq(companies.id, reevaluations.companyId))
    .where(
      and(
        outstanding,
        or(
          sql`${reevaluations.retryAt} IS NULL`,
          sql`${reevaluations.retryAt} <= ${now.toISOString()}::timestamptz`,
        ),
      ),
    )
    .orderBy(
      sql`${companies.firstPassAt} IS NULL`,
      asc(reevaluations.requestedAt),
      asc(reevaluations.companyId),
    )
    .limit(ROUND_LIMIT);
  let passed = 0;
  let failed = 0;
  for (const { id, domain } of due) {
    const committed: AfterCommit[] = [];
    const passCtx: ApplyContext = { ...ctx, afterCommit: (fn) => committed.push(fn) };
    try {
      const ran = await db.transaction(async (tx) => {
        if (!(await lockCompany(tx, id, { skipLocked: true }))) return false;
        const [mark] = await tx
          .select({ id: reevaluations.companyId })
          .from(reevaluations)
          .where(and(eq(reevaluations.companyId, id), outstanding));
        if (!mark) return false;
        await pass(tx, id, now, passCtx);
        return true;
      });
      if (!ran) continue;
      passed += 1;
      await runAfterCommit(committed, ctx.logger, db);
    } catch (err) {
      failed += 1;
      try {
        await backOff(db, id, now, err);
      } catch (backOffErr) {
        ctx.logger.error({ err: backOffErr, companyId: id }, "re-evaluation backoff failed");
      }
      await recordSweepFailure(ctx.issues, "sweep:reevaluation", domain, err);
    }
  }
  return { passed, failed };
}

/** Counts a failed pass and sets when a still-outstanding company is next tried: 30 s, doubling per failure, at most an hour. */
async function backOff(db: Db, companyId: string, now: Date, err: unknown): Promise<void> {
  const doublings = sql`least(${reevaluations.attempts}, ${BACKOFF_MAX_DOUBLINGS})`;
  const wait = sql`least(${BACKOFF_BASE_S} * power(2, ${doublings}), ${BACKOFF_MAX_S})`;
  await db
    .update(reevaluations)
    .set({
      attempts: sql`${reevaluations.attempts} + 1`,
      lastError: errorMessage(err).slice(0, MAX_ERROR),
      retryAt: sql`${now.toISOString()}::timestamptz + ${wait} * interval '1 second'`,
    })
    .where(and(eq(reevaluations.companyId, companyId), outstanding));
}

/** Runs re-evaluation rounds back to back while they pass companies, sleeping `idleMs` after an idle or failed round, until stopped. */
export function startReevaluationLoop(
  db: Db,
  opts: { now?: () => Date; logger?: Logger; issues?: IssueRecorder; idleMs?: number } = {},
): { stop(): Promise<void> } {
  const { now = () => new Date(), logger = silentLogger, issues = noIssues, idleMs = 2_000 } = opts;
  let stopped = false;
  let wake = () => {};
  const run = async () => {
    logger.info("re-evaluation loop started");
    while (!stopped) {
      let passed = 0;
      try {
        ({ passed } = await reevaluateRound(db, now(), { logger, issues }));
      } catch (err) {
        await issues.record({
          level: "error",
          source: "api",
          kind: "reevaluation",
          message: errorMessage(err),
          err,
        });
      }
      if (passed > 0 || stopped) continue;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, idleMs);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
    logger.info("re-evaluation loop stopped");
  };
  const running = run();
  return {
    stop: async () => {
      stopped = true;
      wake();
      await running;
    },
  };
}
