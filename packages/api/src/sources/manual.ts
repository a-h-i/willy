import type { Candidate, ManualRefusal, ManualRefusalCode } from "@willy/shared";
import type { Logger } from "@willy/shared/log";
import { eq, TransactionRollbackError } from "drizzle-orm";
import { isBlocklisted } from "../companies/filters";
import { startFirstPass } from "../companies/first-pass";
import { mergeCompany, readBlocklist } from "../companies/merge";
import type { Db } from "../db/client";
import { companies, sourceRuns, sources } from "../db/schema";
import type { Tx } from "../jobs/queue";
import { touch } from "../live/touch";
import { HIGH_PRIORITY } from "../qualify/enqueue";

type ManualIssue = ManualRefusal["issues"][number];

export type ManualAddResult =
  | { added: true; runId: string; companyId: string }
  | { added: false; runId: string; issue: ManualIssue };

const BLOCKLISTED_MESSAGE = "On your domain blocklist.";

const manualCandidate = (domain: string): Candidate => ({
  name: domain,
  url: null,
  domain,
  sourceUrl: `https://${domain}`,
  facts: {},
  tenders: [],
});

/** The refusal for a domain that is already a company, naming the source that first found it and when. */
async function existsIssue(tx: Tx, domain: string): Promise<ManualIssue | null> {
  const [row] = await tx
    .select({ id: companies.id, firstSeenAt: companies.firstSeenAt, sourceName: sources.name })
    .from(companies)
    .leftJoin(sourceRuns, eq(sourceRuns.id, companies.sourceRunId))
    .leftJoin(sources, eq(sources.id, sourceRuns.sourceId))
    .where(eq(companies.domain, domain));
  if (!row) return null;
  const date = row.firstSeenAt.toISOString().slice(0, 10);
  const message = row.sourceName
    ? `Already found by ${row.sourceName} on ${date}.`
    : `Already found on ${date}.`;
  return { path: ["domain"], code: "exists", message, companyId: row.id };
}

/** Merges the domain as a new company in a savepoint; null, with the savepoint rolled back, when another writer inserted it first. */
async function insertCompany(
  tx: Tx,
  run: { id: string; sourceId: string },
  domain: string,
  now: Date,
  logger: Logger,
): Promise<string | null> {
  try {
    return await tx.transaction(async (sp) => {
      const company = await mergeCompany(
        sp,
        run,
        {
          candidate: manualCandidate(domain),
          domain,
        },
        false,
        now,
        logger,
        { enrichPriority: HIGH_PRIORITY },
      );
      if (!company.inserted) sp.rollback();
      return company.id;
    });
  } catch (err) {
    if (err instanceof TransactionRollbackError) return null;
    throw err;
  }
}

/** Adds one company by its registrable domain to the Manual source, recording the add as a run; refuses a blocklisted or known domain. */
export async function addManualCompany(
  db: Db,
  sourceId: string,
  domain: string,
  userId: string,
  now: Date,
  logger: Logger,
): Promise<ManualAddResult | "missing" | "not_manual"> {
  return db.transaction(async (tx) => {
    const [source] = await tx
      .select({ kind: sources.kind })
      .from(sources)
      .where(eq(sources.id, sourceId))
      .for("update");
    if (!source) return "missing";
    if (source.kind !== "manual") return "not_manual";

    const [run] = await tx
      .insert(sourceRuns)
      .values({
        sourceId,
        jobId: null,
        startedAt: now,
        finishedAt: now,
        found: 1,
        addedBy: userId,
        domain,
      })
      .returning({ id: sourceRuns.id });
    if (!run) throw new Error("manual run insert returned no row");

    const refuse = async (issue: ManualIssue): Promise<ManualAddResult> => {
      const code: ManualRefusalCode = issue.code;
      await tx
        .update(sourceRuns)
        .set({ dropped: 1, dropReasons: { [code]: 1 } })
        .where(eq(sourceRuns.id, run.id));
      touch(tx, { kind: "sources" });
      return { added: false, runId: run.id, issue };
    };

    if (isBlocklisted(manualCandidate(domain), await readBlocklist(tx))) {
      return refuse({ path: ["domain"], code: "blocklisted", message: BLOCKLISTED_MESSAGE });
    }
    const known = await existsIssue(tx, domain);
    if (known) return refuse(known);

    const companyId = await insertCompany(tx, { id: run.id, sourceId }, domain, now, logger);
    if (!companyId) {
      const raced = await existsIssue(tx, domain);
      if (!raced) throw new Error("company vanished after a conflicting insert");
      return refuse(raced);
    }
    await startFirstPass(tx, companyId, now);
    await tx.update(sourceRuns).set({ created: 1 }).where(eq(sourceRuns.id, run.id));
    touch(tx, { kind: "sources" });
    return { added: true, runId: run.id, companyId };
  });
}
