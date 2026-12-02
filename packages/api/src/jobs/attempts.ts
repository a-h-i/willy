import type { IssueRecorder } from "../issues/record";
import { isJobType, JobOutcome, recordJobFinished } from "../metrics";
import type { EndedAttempt } from "./queue";

/** Counts an attempt that ended without a result and records it as a job issue: an error when the job failed, else a warning. */
export function recordAttempt(
  issues: IssueRecorder,
  ended: EndedAttempt,
  worker: string,
  message = ended.error,
  outcome: JobOutcome = ended.failed ? JobOutcome.Failed : JobOutcome.Retried,
): Promise<void> {
  if (isJobType(ended.type)) recordJobFinished(ended.type, outcome);
  return issues.record({
    level: ended.failed ? "error" : "warning",
    source: "job",
    kind: ended.type,
    message,
    detail: { jobId: ended.id, worker },
  });
}
