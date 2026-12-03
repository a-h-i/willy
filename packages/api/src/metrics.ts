import {
  type CloudProvider,
  type FactKind,
  type FactsProviderName,
  type IssueLevel,
  type IssueSource,
  JOBS,
  type JobStatus,
  type JobType,
  LeadStatusSchema,
  type TenderSource as TenderSourceKind,
  TransitionActorSchema,
} from "@willy/shared";
import type { Logger } from "@willy/shared/log";
import { eq, sql } from "drizzle-orm";
import type { MiddlewareHandler } from "hono";
import { routePath } from "hono/route";
import { Counter, Gauge, Histogram, Registry } from "prom-client";
import type { Db } from "./db/client";
import { workerSessions, workers } from "./db/schema";
import { liveSession } from "./workers/live";
import type { SessionEndReason } from "./workers/sessions";

export const JobOutcome = {
  Done: "done",
  Retried: "retried",
  Failed: "failed",
  LeaseExpired: "lease_expired",
  Invalid: "invalid",
  Released: "released",
  Skipped: "skipped",
} as const;
export type JobOutcome = (typeof JobOutcome)[keyof typeof JobOutcome];

export const SignInOutcome = {
  Success: "success",
  Invalid: "invalid",
  Throttled: "throttled",
  Busy: "busy",
} as const;
export type SignInOutcome = (typeof SignInOutcome)[keyof typeof SignInOutcome];

export const EntryAction = { Created: "created", Deleted: "deleted" } as const;
export type EntryAction = (typeof EntryAction)[keyof typeof EntryAction];

export const ObjectDeleteOutcome = { Deleted: "deleted", Failed: "failed" } as const;
export type ObjectDeleteOutcome = (typeof ObjectDeleteOutcome)[keyof typeof ObjectDeleteOutcome];

export const AttachmentState = {
  Pending: "pending",
  Attached: "attached",
  Deleting: "deleting",
} as const;
export type AttachmentState = (typeof AttachmentState)[keyof typeof AttachmentState];

export const WorkerSessionEnd = {
  Closed: "closed",
  Revoked: "revoked",
  Expired: "expired",
} as const satisfies Record<string, SessionEndReason>;
export type WorkerSessionEnd = (typeof WorkerSessionEnd)[keyof typeof WorkerSessionEnd];

export const ProtocolRejection = {
  WrongPhase: "wrong_phase",
  UnsupportedVersion: "unsupported_version",
  UnknownSession: "unknown_session",
  SessionExpired: "session_expired",
  UndeclaredCapability: "undeclared_capability",
} as const;
export type ProtocolRejection = (typeof ProtocolRejection)[keyof typeof ProtocolRejection];

export const CloudRefreshOutcome = { Changed: "changed", Unchanged: "unchanged" } as const;
export type CloudRefreshOutcome = (typeof CloudRefreshOutcome)[keyof typeof CloudRefreshOutcome];

export const RefreshPublish = { Sent: "sent", Dropped: "dropped" } as const;
export type RefreshPublish = (typeof RefreshPublish)[keyof typeof RefreshPublish];

export const TenderSource = {
  Ted: "ted",
  UkFts: "uk_fts",
  UkCf: "uk_cf",
} as const satisfies Record<string, TenderSourceKind>;
export type TenderSource = (typeof TenderSource)[keyof typeof TenderSource];

export const NoticeOutcome = {
  Kept: "kept",
  Filtered: "filtered",
  NoDomain: "no_domain",
  SharedHost: "shared_host",
} as const;
export type NoticeOutcome = (typeof NoticeOutcome)[keyof typeof NoticeOutcome];

const GAUGED_STATUSES = ["queued", "leased"] as const satisfies readonly JobStatus[];

const registry = new Registry();

const httpRequests = new Counter({
  name: "willy_http_requests_total",
  help: "HTTP requests handled",
  labelNames: ["method", "route", "status"],
  registers: [registry],
});

const httpDuration = new Histogram({
  name: "willy_http_request_duration_seconds",
  help: "HTTP request duration",
  labelNames: ["method", "route"],
  registers: [registry],
});

const jobsFinished = new Counter({
  name: "willy_jobs_finished_total",
  help: "Job attempts that ended",
  labelNames: ["type", "outcome"],
  registers: [registry],
});

const jobsGauge = new Gauge({
  name: "willy_jobs",
  help: "Jobs waiting or running",
  labelNames: ["type", "status"],
  registers: [registry],
});

const leadTransitions = new Counter({
  name: "willy_lead_transitions_total",
  help: "Lead status changes recorded in the history",
  labelNames: ["to", "actor"],
  registers: [registry],
});

const issuesRecorded = new Counter({
  name: "willy_issues_recorded_total",
  help: "Issues recorded",
  labelNames: ["level", "source"],
  registers: [registry],
});

const refreshRequests = new Counter({
  name: "willy_live_refresh_requests_total",
  help: "Refresh requests sent to NATS or dropped",
  labelNames: ["result"],
  registers: [registry],
});

const signIns = new Counter({
  name: "willy_sign_ins_total",
  help: "Sign-in attempts by outcome",
  labelNames: ["outcome"],
  registers: [registry],
});

const entriesWritten = new Counter({
  name: "willy_entries_total",
  help: "Lead entries created and deleted",
  labelNames: ["action"],
  registers: [registry],
});

const objectsDeleted = new Counter({
  name: "willy_attachment_objects_deleted_total",
  help: "Attachment objects the purge deleted or failed to delete",
  labelNames: ["outcome"],
  registers: [registry],
});

const attachmentsGauge = new Gauge({
  name: "willy_attachments",
  help: "Attachment rows by state",
  labelNames: ["state"],
  registers: [registry],
});

const sessionsGauge = new Gauge({
  name: "willy_sessions",
  help: "Sessions that have not expired",
  registers: [registry],
});

const workerSessionsGauge = new Gauge({
  name: "willy_worker_sessions",
  help: "Live worker sessions",
  registers: [registry],
});

const workerSessionsEnded = new Counter({
  name: "willy_worker_sessions_ended_total",
  help: "Worker sessions that ended, by reason",
  labelNames: ["reason"],
  registers: [registry],
});

const protocolRejections = new Counter({
  name: "willy_worker_protocol_rejections_total",
  help: "Worker requests refused by the protocol, by reason",
  labelNames: ["reason"],
  registers: [registry],
});

const factsFound = new Counter({
  name: "willy_facts_found_total",
  help: "Fact signals a facts merge added, by kind and the tier that found them",
  labelNames: ["kind", "provider"],
  registers: [registry],
});

const cloudRefreshes = new Counter({
  name: "willy_cloud_ranges_refresh_total",
  help: "Cloud range refreshes applied, by provider and whether the ranges changed",
  labelNames: ["provider", "outcome"],
  registers: [registry],
});

export function recordCloudRefresh(provider: CloudProvider, outcome: CloudRefreshOutcome): void {
  cloudRefreshes.inc({ provider, outcome });
}

const tenderNotices = new Counter({
  name: "willy_tender_notices_total",
  help: "Tender records of source runs, by source and what became of them",
  labelNames: ["source", "outcome"],
  registers: [registry],
});

/** Counts tender records of a source run by outcome. */
export function recordTenderNotices(
  source: TenderSource,
  outcome: NoticeOutcome,
  count: number,
): void {
  tenderNotices.inc({ source, outcome }, count);
}

/** Counts a fact signal a merge added. */
export function recordFactsFound(kind: FactKind, provider: FactsProviderName): void {
  factsFound.inc({ kind, provider });
}

export const isJobType = (type: string): type is JobType => Object.hasOwn(JOBS, type);

/** Counts one ended job attempt. */
export function recordJobFinished(type: JobType, outcome: JobOutcome): void {
  jobsFinished.inc({ type, outcome });
}

export function recordSignIn(outcome: SignInOutcome): void {
  signIns.inc({ outcome });
}

export function recordEntry(action: EntryAction): void {
  entriesWritten.inc({ action });
}

export function recordObjectDeletes(outcome: ObjectDeleteOutcome, count: number): void {
  if (count > 0) objectsDeleted.inc({ outcome }, count);
}

export function recordRefreshPublish(result: RefreshPublish, count: number): void {
  if (count > 0) refreshRequests.inc({ result }, count);
}

export function recordWorkerSessionsEnded(reason: WorkerSessionEnd, count: number): void {
  if (count > 0) workerSessionsEnded.inc({ reason }, count);
}

export function recordProtocolRejection(reason: ProtocolRejection): void {
  protocolRejections.inc({ reason });
}

export function recordIssueMetric(level: IssueLevel, source: IssueSource): void {
  issuesRecorded.inc({ level, source });
}

/** Counts each request and times it, labelled by method, route pattern and status. */
export function metricsMiddleware(): MiddlewareHandler {
  return async (c, next) => {
    const started = performance.now();
    await next();
    const method = c.req.method;
    const route = routePath(c);
    httpRequests.inc({ method, route, status: String(c.res.status) });
    httpDuration.observe({ method, route }, (performance.now() - started) / 1000);
  };
}

/** The Prometheus text exposition, with the jobs gauge and the transition counts read from grouped queries. */
export async function metricsText(db: Db, logger: Logger): Promise<string> {
  const rows = await db.execute<{ type: string; status: string; count: number }>(sql`
    SELECT type, status, count(*)::int AS count FROM jobs
    WHERE status IN ('queued', 'leased') GROUP BY type, status`);
  const transitions = await db.execute<{ to: string; actor: string; count: number }>(sql`
    SELECT to_status AS "to", actor, count(*)::int AS count FROM lead_transitions
    GROUP BY to_status, actor`);
  leadTransitions.reset();
  let skipped = 0;
  for (const row of transitions) {
    const to = LeadStatusSchema.safeParse(row.to);
    const actor = TransitionActorSchema.safeParse(row.actor);
    if (to.success && actor.success) {
      leadTransitions.inc({ to: to.data, actor: actor.data }, row.count);
    } else {
      skipped++;
    }
  }
  if (skipped > 0) logger.warn({ skipped }, "metrics skipped unknown lead transition labels");
  jobsGauge.reset();
  for (const type of Object.keys(JOBS)) {
    for (const status of GAUGED_STATUSES) jobsGauge.set({ type, status }, 0);
  }
  for (const { type, status, count } of rows) {
    if (isJobType(type)) jobsGauge.set({ type, status }, count);
  }
  const attachmentRows = await db.execute<{ state: string; count: number }>(sql`
    SELECT CASE WHEN deleted_at IS NOT NULL THEN 'deleting'
                WHEN entry_id IS NULL THEN 'pending'
                ELSE 'attached' END AS state,
           count(*)::int AS count
    FROM attachments GROUP BY 1`);
  attachmentsGauge.reset();
  for (const state of Object.values(AttachmentState)) attachmentsGauge.set({ state }, 0);
  for (const { state, count } of attachmentRows) {
    const known = Object.values(AttachmentState).find((value) => value === state);
    if (known) attachmentsGauge.set({ state: known }, count);
  }
  const [live] = await db.execute<{ count: number }>(sql`
    SELECT count(*)::int AS count FROM sessions WHERE expires_at > now()`);
  sessionsGauge.set(live?.count ?? 0);
  const [liveWorkers] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(workerSessions)
    .innerJoin(workers, eq(workers.id, workerSessions.workerId))
    .where(liveSession(new Date()));
  workerSessionsGauge.set(liveWorkers?.count ?? 0);
  return registry.metrics();
}

export const metricsContentType = registry.contentType;
