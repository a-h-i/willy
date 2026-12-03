import type { FlowIssueKind } from "@willy/shared";
import { errorMessage } from "../issues/record";
import type { AfterCommit, ApplyContext } from "../jobs/appliers";
import type { Tx } from "../jobs/queue";

const FOLLOW_UP_FAILED: FlowIssueKind = "follow_up_failed";

/** Runs work in a savepoint, handing it a context whose after-commit work is kept only if the savepoint succeeds; a failure rolls back only the savepoint and records one Issue of `kind` after commit, which logs it at error. */
export async function followUp(
  tx: Tx,
  ctx: ApplyContext,
  where: Record<string, string>,
  fn: (sp: Tx, spCtx: ApplyContext) => Promise<void>,
  kind: FlowIssueKind = FOLLOW_UP_FAILED,
): Promise<void> {
  const pending: AfterCommit[] = [];
  const spCtx: ApplyContext = { ...ctx, afterCommit: (work) => pending.push(work) };
  try {
    await tx.transaction((sp) => fn(sp, spCtx));
    for (const work of pending) ctx.afterCommit(work);
  } catch (err) {
    ctx.afterCommit(() =>
      ctx.issues.record({
        level: "error",
        source: "api",
        kind,
        scope: "flow",
        message: errorMessage(err),
        detail: where,
        err,
      }),
    );
  }
}
