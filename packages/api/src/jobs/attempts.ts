import type { IssueRecorder } from "../issues/record";
import { isJobType, JobOutcome, recordJobFinished } from "../metrics";
import type { EndedAttempt } from "./queue";

/** Counts an attempt that ended without a result and records it as a job issue (an error when the job failed, else a warning), plus its failure handler's error. */
export async function recordAttempt(
  issues: IssueRecorder,
  ended: EndedAttempt,
  worker: string,
  message = ended.error,
  outcome: JobOutcome = ended.failed ? JobOutcome.Failed : JobOutcome.Retried,
): Promise<void> {
  if (isJobType(ended.type)) recordJobFinished(ended.type, outcome);
  await issues.record({
    level: ended.failed ? "error" : "warning",
    source: "job",
    kind: ended.type,
    message,
    detail: { jobId: ended.id, worker },
  });
  await recordHandlerError(issues, ended, { worker });
}

/** Records the error a failure handler threw for this attempt, if any, as an `apply:<type>` issue. */
export async function recordHandlerError(
  issues: IssueRecorder,
  ended: EndedAttempt,
  detail: Record<string, string> = {},
): Promise<void> {
  if (ended.handlerError === undefined) return;
  await issues.record({
    level: "error",
    source: "api",
    kind: `apply:${ended.type}`,
    message: ended.handlerError,
    detail: { jobId: ended.id, ...detail },
  });
}
