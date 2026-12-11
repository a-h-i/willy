import type { ManualBatchResult, ManualRefusal } from "@willy/shared";
import { type Logger, silentLogger } from "@willy/shared/log";
import {
  checkManualEntries,
  type ManualBatchItem,
  type ManualRunInput,
} from "@willy/shared/manual";
import { and, eq, inArray, isNotNull } from "drizzle-orm";
import type { Db } from "../db/client";
import { companies, runNodes, runs } from "../db/schema";
import { type StartSkip, startRun } from "../engine/run";
import { seededPipelines } from "../engine/seed";
import type { DbOrTx, Tx } from "../jobs/queue";
import type { Admitted } from "./admit";
import { isBlocklisted, readBlocklist } from "./blocklist";
import { firstFoundBy } from "./sightings";

type ManualIssue = ManualRefusal["issues"][number];

export type ManualAddResult =
  | { added: true; runId: string; companyId: string }
  | { added: false; runId: string; issue: ManualIssue };

/** An add the Manual pipeline did not finish, and why. */
type Refused = { manualPipeline: string };

const BLOCKLISTED_MESSAGE = "On your domain blocklist.";

/** The refusal for each of these domains that is already a company, naming the pipeline that first found it and when. */
async function knownIssues(tx: DbOrTx, domains: string[]): Promise<Map<string, ManualIssue>> {
  if (domains.length === 0) return new Map();
  const rows = await tx
    .select({
      id: companies.id,
      domain: companies.domain,
      firstSeenAt: companies.firstSeenAt,
      foundBy: firstFoundBy(companies.id),
    })
    .from(companies)
    .where(inArray(companies.domain, domains));
  return new Map(
    rows.map((row) => {
      const date = row.firstSeenAt.toISOString().slice(0, 10);
      const message = row.foundBy
        ? `Already found by ${row.foundBy} on ${date}.`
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

/** Runs the Manual pipeline over the rows in this transaction and returns its run and what its admission came to; throws unless the run finished. */
async function runManualPipeline(
  tx: Tx,
  rows: ManualRunInput["rows"],
  userId: string,
  now: Date,
  logger: Logger,
): Promise<{ runId: string; admitted: Admitted }> {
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
    runId: started.runId,
    admitted: {
      created: admitted.flatMap((a) => a.admitted?.created ?? []),
      blocklisted: admitted.flatMap((a) => a.admitted?.blocklisted ?? []),
      known: admitted.reduce((n, a) => n + (a.admitted?.known ?? 0), 0),
    },
  };
}

/** Runs `add` in a transaction; refuses an add the Manual pipeline did not finish. */
async function inTransaction<T>(db: Db, add: (tx: Tx) => Promise<T>): Promise<T | Refused> {
  try {
    return await db.transaction(add);
  } catch (err) {
    if (err instanceof ManualPipelineError) return { manualPipeline: err.message };
    throw err;
  }
}

/** Adds the distinct rows in one run of the Manual pipeline, with the outcome its admission gave each. */
async function addDomains(
  tx: Tx,
  rows: ManualRunInput["rows"],
  userId: string,
  now: Date,
  logger: Logger,
): Promise<Map<string, ManualAddResult>> {
  const outcomes = new Map<string, ManualAddResult>();
  if (rows.length === 0) return outcomes;
  const { runId, admitted } = await runManualPipeline(tx, rows, userId, now, logger);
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

  for (const { domain } of rows) {
    const companyId = created.get(domain);
    const refused = refusals.get(domain);
    if (companyId) outcomes.set(domain, { added: true, runId, companyId });
    else if (refused) outcomes.set(domain, { added: false, runId, issue: refused });
    else throw new Error("a manual add has no outcome");
  }
  return outcomes;
}

/** Adds one company by its registrable domain through the Manual pipeline; refuses a blocklisted or known domain. */
export async function addManualCompany(
  db: Db,
  domain: string,
  userId: string,
  now: Date,
  logger: Logger = silentLogger,
): Promise<ManualAddResult | Refused> {
  return inTransaction(db, async (tx) => {
    const outcome = (await addDomains(tx, [{ domain }], userId, now, logger)).get(domain);
    if (!outcome) throw new Error("manual add gave no outcome");
    return outcome;
  });
}

/** What came of a domain, or, in a dry run, that it would be added. */
type BatchOutcome =
  | { added: true; companyId: string }
  | { added: false; issue: ManualIssue }
  | { added: false; addable: true };
type BatchOutcomes = Map<string, BatchOutcome>;

/** What each distinct domain would come to, without adding anything: known, blocklisted, or addable. */
async function previewDomains(db: Db, domains: string[]): Promise<BatchOutcomes> {
  const blocklist = await readBlocklist(db);
  const blocked = domains.filter((d) => isBlocklisted(d, blocklist));
  const known = await knownIssues(
    db,
    domains.filter((d) => !blocked.includes(d)),
  );
  const outcomes: BatchOutcomes = new Map();
  for (const domain of domains) {
    const issue: ManualIssue | undefined = blocked.includes(domain)
      ? { path: ["domain"], code: "blocklisted", message: BLOCKLISTED_MESSAGE }
      : known.get(domain);
    outcomes.set(domain, issue ? { added: false, issue } : { added: false, addable: true });
  }
  return outcomes;
}

/** Adds a batch of typed domains or URLs, some with names, in one Manual pipeline run, each checked like a single add; reports every distinct entry. With `dryRun` it adds nothing and reports what each would come to. */
export async function addManualBatch(
  db: Db,
  entries: ManualBatchItem[],
  userId: string,
  now: Date,
  logger: Logger = silentLogger,
  dryRun = false,
): Promise<ManualBatchResult | Refused> {
  const checked = checkManualEntries(entries);
  const rows = checked.entries.flatMap((e) =>
    "domain" in e
      ? [e.name === undefined ? { domain: e.domain } : { domain: e.domain, name: e.name }]
      : [],
  );
  const report = (outcomes: BatchOutcomes): ManualBatchResult => {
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
        ...("addable" in outcome
          ? { outcome: "addable" as const, message: null, companyId: null }
          : outcome.added
            ? { outcome: "added" as const, message: null, companyId: outcome.companyId }
            : {
                outcome: outcome.issue.code,
                message: outcome.issue.message,
                companyId: outcome.issue.companyId ?? null,
              }),
      };
    });
    return { results, duplicates: checked.duplicates };
  };
  if (dryRun) {
    return report(
      await previewDomains(
        db,
        rows.map((r) => r.domain),
      ),
    );
  }
  return inTransaction(db, async (tx) => report(await addDomains(tx, rows, userId, now, logger)));
}
