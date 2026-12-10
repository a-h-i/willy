import type { ManualBatchResult, ManualRefusal } from "@willy/shared";
import { checkManualEntries } from "@willy/shared/manual";
import { eq, inArray } from "drizzle-orm";
import type { Db } from "../db/client";
import { companies, companySources, sourceRuns, sources } from "../db/schema";
import type { Tx } from "../jobs/queue";
import { ensureLead } from "../leads/lifecycle";
import { touch } from "../live/touch";
import { isBlocklisted, readBlocklist } from "./blocklist";

type ManualIssue = ManualRefusal["issues"][number];

export type ManualAddResult =
  | { added: true; runId: string; companyId: string }
  | { added: false; runId: string; issue: ManualIssue };

type Refused = "missing" | "not_manual";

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

/** Inserts the domain as a new company of the run with its source link and lead; null when the company already exists. */
async function insertCompany(
  tx: Tx,
  run: { id: string; sourceId: string },
  domain: string,
  now: Date,
): Promise<string | null> {
  const [company] = await tx
    .insert(companies)
    .values({ domain, name: domain, firstSeenAt: now, lastSeenAt: now, sourceRunId: run.id })
    .onConflictDoNothing({ target: companies.domain })
    .returning({ id: companies.id });
  if (!company) return null;
  await tx.insert(companySources).values({
    companyId: company.id,
    sourceId: run.sourceId,
    facts: {},
    sourceUrl: `https://${domain}`,
    firstSeenAt: now,
    seenAt: now,
  });
  await ensureLead(tx, company.id, now);
  return company.id;
}

/** Runs `add` in a transaction holding the Manual source's row lock; refuses a missing or non-manual source. */
async function withManualSource<T>(
  db: Db,
  sourceId: string,
  add: (tx: Tx) => Promise<T>,
): Promise<T | Refused> {
  return db.transaction(async (tx) => {
    const [source] = await tx
      .select({ kind: sources.kind })
      .from(sources)
      .where(eq(sources.id, sourceId))
      .for("update");
    if (!source) return "missing";
    if (source.kind !== "manual") return "not_manual";
    return add(tx);
  });
}

/** Adds each distinct domain as its own Manual run, refusing blocklisted and known ones. */
async function addDomains(
  tx: Tx,
  sourceId: string,
  domains: string[],
  userId: string,
  now: Date,
): Promise<Map<string, ManualAddResult>> {
  const outcomes = new Map<string, ManualAddResult>();
  if (domains.length === 0) return outcomes;
  const blocklist = await readBlocklist(tx);
  const refusals = new Map<string, ManualIssue>();
  for (const domain of domains) {
    if (isBlocklisted(domain, blocklist)) {
      refusals.set(domain, { path: ["domain"], code: "blocklisted", message: BLOCKLISTED_MESSAGE });
    }
  }
  const known = await knownIssues(
    tx,
    domains.filter((d) => !refusals.has(d)),
  );
  for (const [domain, issue] of known) refusals.set(domain, issue);

  const runs = await tx
    .insert(sourceRuns)
    .values(
      domains.map((domain) => {
        const issue = refusals.get(domain);
        return {
          sourceId,
          jobId: null,
          startedAt: now,
          finishedAt: now,
          found: 1,
          addedBy: userId,
          domain,
          ...(issue ? { dropped: 1, dropReasons: { [issue.code]: 1 } } : {}),
        };
      }),
    )
    .returning({ id: sourceRuns.id, domain: sourceRuns.domain });
  const runIds = new Map(runs.map((r) => [r.domain, r.id]));

  const created: string[] = [];
  for (const domain of domains) {
    const runId = runIds.get(domain);
    if (!runId) throw new Error("manual run insert returned no row");
    const refused = refusals.get(domain);
    if (refused) {
      outcomes.set(domain, { added: false, runId, issue: refused });
      continue;
    }
    const companyId = await insertCompany(tx, { id: runId, sourceId }, domain, now);
    if (!companyId) {
      const raced = (await knownIssues(tx, [domain])).get(domain);
      if (!raced) throw new Error("company vanished after a conflicting insert");
      await tx
        .update(sourceRuns)
        .set({ dropped: 1, dropReasons: { exists: 1 } })
        .where(eq(sourceRuns.id, runId));
      outcomes.set(domain, { added: false, runId, issue: raced });
      continue;
    }
    created.push(runId);
    outcomes.set(domain, { added: true, runId, companyId });
  }
  if (created.length > 0) {
    await tx.update(sourceRuns).set({ created: 1 }).where(inArray(sourceRuns.id, created));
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
): Promise<ManualAddResult | Refused> {
  return withManualSource(db, sourceId, async (tx) => {
    const outcome = (await addDomains(tx, sourceId, [domain], userId, now)).get(domain);
    if (!outcome) throw new Error("manual add gave no outcome");
    return outcome;
  });
}

/** Adds a batch of typed domains or URLs to the Manual source, each checked like a single add; reports every distinct entry. */
export async function addManualBatch(
  db: Db,
  sourceId: string,
  entries: string[],
  userId: string,
  now: Date,
): Promise<ManualBatchResult | Refused> {
  const checked = checkManualEntries(entries);
  const domains = checked.entries.flatMap((e) => ("domain" in e ? [e.domain] : []));
  return withManualSource(db, sourceId, async (tx) => {
    const outcomes = await addDomains(tx, sourceId, domains, userId, now);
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
