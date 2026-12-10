import type { ManualBatchResult, ManualRefusal } from "@willy/shared";
import { type Logger, silentLogger } from "@willy/shared/log";
import {
  checkManualEntries,
  type ManualBatchItem,
  type ManualRunInput,
} from "@willy/shared/manual";
import { and, eq, inArray, isNotNull } from "drizzle-orm";
import type { Admitted } from "../companies/admit";
import type { Db } from "../db/client";
import { companies, companySources, runNodes, runs, sourceRuns, sources } from "../db/schema";
import { type StartSkip, startRun } from "../engine/run";
import { seededPipelines } from "../engine/seed";
import type { Tx } from "../jobs/queue";
import { touch } from "../live/touch";

type ManualIssue = ManualRefusal["issues"][number];

export type ManualAddResult =
  | { added: true; runId: string; companyId: string }
  | { added: false; runId: string; issue: ManualIssue };

type Refused = "missing" | "not_manual" | { manualPipeline: string };

const BLOCKLISTED_MESSAGE = "On your domain blocklist.";

/** The refusal for each of these domains that is already a company, naming the source that first found it and when. */
async function knownIssues(tx: Tx, domains: string[]): Promise<Map<string, ManualIssue>> {
  if (domains.length === 0) return new Map();
  const rows = await tx
    .select({
      id: companies.id,
      domain: companies.domain,
      firstSeenAt: companies.firstSeenAt,
      sourceName: sources.name,
    })
    .from(companies)
    .leftJoin(sourceRuns, eq(sourceRuns.id, companies.sourceRunId))
    .leftJoin(sources, eq(sources.id, sourceRuns.sourceId))
    .where(inArray(companies.domain, domains));
  return new Map(
    rows.map((row) => {
      const date = row.firstSeenAt.toISOString().slice(0, 10);
      const message = row.sourceName
        ? `Already found by ${row.sourceName} on ${date}.`
        : `Already found on ${date}.`;
      return [row.domain, { path: ["domain"], code: "exists", message, companyId: row.id }];
    }),
  );
}

const SKIPPED: Record<StartSkip, string> = {
  active_run: "the Manual pipeline is already running",
  no_trigger: "the Manual pipeline has no click trigger",
  unknown_pipeline: "the Manual pipeline no longer exists",
};

/** Thrown inside an add when the Manual pipeline's run does not finish it; the add rolls back. */
class ManualPipelineError extends Error {}

/** Runs the Manual pipeline over the rows in this transaction and returns what its admission came to; throws unless the run finished. */
async function runManualPipeline(
  tx: Tx,
  rows: ManualRunInput["rows"],
  userId: string,
  now: Date,
  logger: Logger,
): Promise<Admitted> {
  const pipelineId = (await seededPipelines(tx)).manual;
  if (!pipelineId) throw new ManualPipelineError("the Manual pipeline is not seeded");
  const input = { rows };
  const started = await startRun(
    tx,
    { pipelineId, entity: null, trigger: { kind: "click", userId, input } },
    { now, logger },
  );
  if (!("runId" in started)) throw new ManualPipelineError(SKIPPED[started.skipped]);
  const [run] = await tx
    .select({ state: runs.state, reason: runs.reason })
    .from(runs)
    .where(eq(runs.id, started.runId));
  if (run?.state === "stopped") {
    throw new ManualPipelineError(`the Manual pipeline stopped: ${run.reason}`);
  }
  if (run?.state !== "done") {
    throw new ManualPipelineError("the Manual pipeline did not finish in the request");
  }
  const admitted = await tx
    .select({ admitted: runNodes.admitted })
    .from(runNodes)
    .where(and(eq(runNodes.runId, started.runId), isNotNull(runNodes.admitted)));
  if (admitted.length === 0) throw new ManualPipelineError("the Manual pipeline admitted nothing");
  return {
    created: admitted.flatMap((a) => a.admitted?.created ?? []),
    blocklisted: admitted.flatMap((a) => a.admitted?.blocklisted ?? []),
    known: admitted.reduce((n, a) => n + (a.admitted?.known ?? 0), 0),
  };
}

/** Runs `add` in a transaction holding the Manual source's row lock; refuses a missing or non-manual source, and an add the Manual pipeline did not finish. */
async function withManualSource<T>(
  db: Db,
  sourceId: string,
  add: (tx: Tx) => Promise<T>,
): Promise<T | Refused> {
  try {
    return await db.transaction(async (tx) => {
      const [source] = await tx
        .select({ kind: sources.kind })
        .from(sources)
        .where(eq(sources.id, sourceId))
        .for("update");
      if (!source) return "missing";
      if (source.kind !== "manual") return "not_manual";
      return add(tx);
    });
  } catch (err) {
    if (err instanceof ManualPipelineError) return { manualPipeline: err.message };
    throw err;
  }
}

/** Adds the distinct rows through the Manual pipeline and records each as its own Manual run, with the outcome its admission gave. */
async function addDomains(
  tx: Tx,
  sourceId: string,
  rows: ManualRunInput["rows"],
  userId: string,
  now: Date,
  logger: Logger,
): Promise<Map<string, ManualAddResult>> {
  const outcomes = new Map<string, ManualAddResult>();
  if (rows.length === 0) return outcomes;
  const admitted = await runManualPipeline(tx, rows, userId, now, logger);
  const created = new Map(admitted.created.map((c) => [c.domain, c.id]));
  const refusals = new Map<string, ManualIssue>();
  for (const domain of admitted.blocklisted) {
    refusals.set(domain, { path: ["domain"], code: "blocklisted", message: BLOCKLISTED_MESSAGE });
  }
  const known = await knownIssues(
    tx,
    rows.map((r) => r.domain).filter((d) => !created.has(d) && !refusals.has(d)),
  );
  for (const [domain, issue] of known) refusals.set(domain, issue);

  const runRows = await tx
    .insert(sourceRuns)
    .values(
      rows.map(({ domain }) => {
        const issue = refusals.get(domain);
        return {
          sourceId,
          jobId: null,
          startedAt: now,
          finishedAt: now,
          found: 1,
          addedBy: userId,
          domain,
          ...(issue ? { dropped: 1, dropReasons: { [issue.code]: 1 } } : { created: 1 }),
        };
      }),
    )
    .returning({ id: sourceRuns.id, domain: sourceRuns.domain });

  for (const { id: runId, domain } of runRows) {
    if (domain === null) throw new Error("manual run insert returned no domain");
    const companyId = created.get(domain);
    const refused = refusals.get(domain);
    if (companyId) {
      await tx.update(companies).set({ sourceRunId: runId }).where(eq(companies.id, companyId));
      await tx.insert(companySources).values({
        companyId,
        sourceId,
        facts: {},
        sourceUrl: `https://${domain}`,
        firstSeenAt: now,
        seenAt: now,
      });
      outcomes.set(domain, { added: true, runId, companyId });
    } else if (refused) {
      outcomes.set(domain, { added: false, runId, issue: refused });
    } else {
      throw new Error("a manual add has no outcome");
    }
  }
  touch(tx, { kind: "sources" });
  return outcomes;
}

/** Adds one company by its registrable domain to the Manual source, recording the add as a run; refuses a blocklisted or known domain. */
export async function addManualCompany(
  db: Db,
  sourceId: string,
  domain: string,
  userId: string,
  now: Date,
  logger: Logger = silentLogger,
): Promise<ManualAddResult | Refused> {
  return withManualSource(db, sourceId, async (tx) => {
    const outcome = (await addDomains(tx, sourceId, [{ domain }], userId, now, logger)).get(domain);
    if (!outcome) throw new Error("manual add gave no outcome");
    return outcome;
  });
}

/** Adds a batch of typed domains or URLs, some with names, to the Manual source, each checked like a single add; reports every distinct entry. */
export async function addManualBatch(
  db: Db,
  sourceId: string,
  entries: ManualBatchItem[],
  userId: string,
  now: Date,
  logger: Logger = silentLogger,
): Promise<ManualBatchResult | Refused> {
  const checked = checkManualEntries(entries);
  const rows = checked.entries.flatMap((e) =>
    "domain" in e
      ? [e.name === undefined ? { domain: e.domain } : { domain: e.domain, name: e.name }]
      : [],
  );
  return withManualSource(db, sourceId, async (tx) => {
    const outcomes = await addDomains(tx, sourceId, rows, userId, now, logger);
    const results = checked.entries.map((entry) => {
      if (!("domain" in entry)) {
        return {
          input: entry.input,
          domain: null,
          outcome: "invalid" as const,
          message: entry.error,
          companyId: null,
        };
      }
      const outcome = outcomes.get(entry.domain);
      if (!outcome) throw new Error("manual batch entry gave no outcome");
      return {
        input: entry.input,
        domain: entry.domain,
        outcome: outcome.added ? ("added" as const) : outcome.issue.code,
        message: outcome.added ? null : outcome.issue.message,
        companyId: outcome.added ? outcome.companyId : (outcome.issue.companyId ?? null),
      };
    });
    return { results, duplicates: checked.duplicates };
  });
}
