import type { IssueLevel, IssueSource } from "@willy/shared";
import type { Logger } from "@willy/shared/log";
import { sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { issues } from "../db/schema";
import type { EndedAttempt } from "../jobs/queue";
import { touch } from "../live/touch";
import { isJobType, JobOutcome, recordIssueMetric, recordJobFinished } from "../metrics";
import { fingerprint, firstLine } from "./fingerprint";

const MAX_TITLE_LINE = 140;
const MAX_MESSAGE = 2000;

export interface IssueInput {
  level: IssueLevel;
  source: IssueSource;
  kind: string;
  message: string;
  scope?: string;
  detail?: Record<string, string>;
  count?: number;
  err?: unknown;
}

export interface IssueRecorder {
  record(input: IssueInput): Promise<void>;
}

/** A recorder that records nothing. */
export const noIssues: IssueRecorder = { record: async () => {} };

/** Records expired leases as one issue per job type and level, with the number of jobs. */
export async function recordExpiredLeases(
  recorder: IssueRecorder,
  expired: EndedAttempt[],
): Promise<void> {
  const groups = new Map<string, { type: string; failed: boolean; error: string; count: number }>();
  for (const attempt of expired) {
    if (isJobType(attempt.type)) recordJobFinished(attempt.type, JobOutcome.LeaseExpired);
    const key = `${attempt.type}:${attempt.failed}`;
    const group = groups.get(key);
    if (group) group.count++;
    else groups.set(key, { ...attempt, count: 1 });
  }
  for (const { type, failed, error, count } of groups.values()) {
    await recorder.record({
      level: failed ? "error" : "warning",
      source: "job",
      kind: type,
      message: error,
      count,
    });
  }
}

/** The message of the error's innermost cause, so a wrapped database error reads as the database's own message. */
export function errorMessage(err: unknown): string {
  let inner = err;
  while (inner instanceof Error && inner.cause instanceof Error) inner = inner.cause;
  return inner instanceof Error ? inner.message : String(inner);
}

/** Records a sweep's failure for one company, after that company's transaction rolled back. */
export function recordSweepFailure(
  recorder: IssueRecorder,
  kind:
    | "sweep:rules"
    | "sweep:fits"
    | "sweep:rank"
    | "sweep:posts"
    | "sweep:tenders"
    | "sweep:reevaluation",
  domain: string,
  err: unknown,
): Promise<void> {
  return recorder.record({
    level: "error",
    source: "api",
    kind,
    message: errorMessage(err),
    detail: { domain },
    err,
  });
}

/** Removes NUL characters, which Postgres text and jsonb reject, and the user info of URLs. */
const clean = (text: string) => text.replaceAll("\u0000", "").replace(/(\/\/)[^\s/@]+@/g, "$1");

/** Logs each issue (errors at error with their cause, warnings at debug) and upserts it by fingerprint in one statement on the pool; a failed write is logged, never thrown. */
export function issueRecorder(
  db: Db,
  logger: Logger,
  now: () => Date = () => new Date(),
): IssueRecorder {
  return {
    async record({
      level,
      source,
      kind,
      message: raw,
      scope = "",
      detail: rawDetail = {},
      count = 1,
      err,
    }) {
      const message = clean(raw);
      const detail = Object.fromEntries(Object.entries(rawDetail).map(([k, v]) => [k, clean(v)]));
      const issue = fingerprint(source, kind, scope, message);
      const fields = { ...detail, err, issue, source, kind };
      if (level === "error") logger.error(fields, message);
      else logger.debug(fields, message);
      try {
        const at = now();
        await db
          .insert(issues)
          .values({
            fingerprint: issue,
            level,
            source,
            kind,
            title: `${kind}: ${firstLine(message).slice(0, MAX_TITLE_LINE)}`,
            lastMessage: message.slice(0, MAX_MESSAGE),
            detail,
            count,
            firstSeenAt: at,
            lastSeenAt: at,
          })
          .onConflictDoUpdate({
            target: issues.fingerprint,
            set: {
              count: sql`${issues.count} + excluded.count`,
              level: sql`CASE WHEN ${issues.level} = 'error' THEN 'error' ELSE excluded.level END`,
              lastMessage: sql`excluded.last_message`,
              detail: sql`excluded.detail`,
              lastSeenAt: sql`greatest(${issues.lastSeenAt}, excluded.last_seen_at)`,
              resolvedAt: null,
            },
          });
        touch(db, { kind: "issues" });
        recordIssueMetric(level, source);
      } catch (err) {
        logger.error({ err, issue, source, kind }, "recording an issue failed");
      }
    },
  };
}
