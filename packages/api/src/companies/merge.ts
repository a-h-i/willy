import { type Candidate, type CandidateFacts, companyFacts, JOBS } from "@willy/shared";
import { type Logger, silentLogger } from "@willy/shared/log";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import {
  companies,
  companySources,
  droppedCandidates,
  settings,
  sourceRuns,
  sources,
} from "../db/schema";
import { startEnrichment } from "../enrich/chain";
import type { AppliedJob } from "../jobs/appliers";
import type { Tx } from "../jobs/queue";
import { sameJson } from "../json";
import { ensureLead } from "../leads/lifecycle";
import { markFitsDue } from "../qualify/sweep";
import { requestReevaluation } from "../reevaluation/mark";
import { registrableDomain } from "./domain";
import { evaluate } from "./filters";

export interface SourceRunStats {
  found: number;
  dropped: number;
  created: number;
  merged: number;
  dropReasons: Record<string, number>;
}

interface Resolved {
  candidate: Candidate;
  domain: string;
}

const BlocklistSchema = z.array(z.string());

async function readBlocklist(tx: Tx): Promise<string[]> {
  const [row] = await tx
    .select({ value: settings.value })
    .from(settings)
    .where(eq(settings.key, "domainBlocklist"));
  const parsed = BlocklistSchema.safeParse(row?.value ?? []);
  return parsed.success ? parsed.data : [];
}

/** Whether swapping in one source's facts changes the company's merged facts. */
async function factsChange(
  tx: Tx,
  companyId: string,
  sourceId: string,
  facts: CandidateFacts,
): Promise<boolean> {
  const rows = await tx
    .select({ sourceId: companySources.sourceId, facts: companySources.facts })
    .from(companySources)
    .where(eq(companySources.companyId, companyId));
  const others = rows.filter((r) => r.sourceId !== sourceId);
  return !sameJson(companyFacts(rows), companyFacts([...others, { facts }]));
}

/** Upserts the company and its source link, stamps a new company with its run and gives it its lead, marking it for re-evaluation when its facts change or the link is new; returns whether the company row was inserted. */
async function mergeCompany(
  tx: Tx,
  run: { id: string; sourceId: string },
  { candidate, domain }: Resolved,
  hadDrop: boolean,
  now: Date,
  logger: Logger,
): Promise<boolean> {
  const { sourceId } = run;
  const [company] = await tx
    .insert(companies)
    .values({
      domain,
      name: candidate.name,
      firstSeenAt: now,
      lastSeenAt: now,
      sourceRunId: run.id,
    })
    .onConflictDoUpdate({ target: companies.domain, set: { lastSeenAt: now } })
    .returning({
      id: companies.id,
      domain: companies.domain,
      name: companies.name,
      inserted: sql<boolean>`xmax = 0`,
    });
  if (!company) throw new Error(`company upsert for ${domain} returned no row`);
  const factsChanged =
    !company.inserted && (await factsChange(tx, company.id, sourceId, candidate.facts));
  const [link] = await tx
    .insert(companySources)
    .values({
      companyId: company.id,
      sourceId,
      facts: candidate.facts,
      sourceUrl: candidate.sourceUrl,
      firstSeenAt: now,
      seenAt: now,
    })
    .onConflictDoUpdate({
      target: [companySources.companyId, companySources.sourceId],
      set: { facts: candidate.facts, sourceUrl: candidate.sourceUrl, seenAt: now },
    })
    .returning({ inserted: sql<boolean>`xmax = 0` });
  if (hadDrop) {
    await tx
      .delete(droppedCandidates)
      .where(and(eq(droppedCandidates.domain, domain), eq(droppedCandidates.sourceId, sourceId)));
  }
  if (company.inserted) {
    await ensureLead(tx, company.id, now);
    await startEnrichment(tx, company, now);
  }
  if (factsChanged) {
    await requestReevaluation(tx, company.id, now, { logger });
    await markFitsDue(tx, company.id);
  } else if (!company.inserted && link?.inserted) {
    await requestReevaluation(tx, company.id, now, { logger });
  }
  return company.inserted;
}

/** The run row of a source_run job, inserted at `now` or found when the job was applied before. */
async function startRun(tx: Tx, sourceId: string, jobId: string, now: Date): Promise<string> {
  const [inserted] = await tx
    .insert(sourceRuns)
    .values({ sourceId, jobId, startedAt: now })
    .onConflictDoNothing({ target: sourceRuns.jobId })
    .returning({ id: sourceRuns.id });
  if (inserted) return inserted.id;
  const [existing] = await tx
    .select({ id: sourceRuns.id })
    .from(sourceRuns)
    .where(eq(sourceRuns.jobId, jobId));
  if (!existing) throw new Error(`source run of job ${jobId} not found`);
  return existing.id;
}

/** Filters a source run's candidates, merges passing ones into companies and records the run. */
export async function applySourceRun(
  tx: Tx,
  job: AppliedJob,
  now: Date,
  logger: Logger = silentLogger,
): Promise<SourceRunStats> {
  const { sourceId } = JOBS.source_run.payload.parse(job.payload);
  const { candidates } = JOBS.source_run.result.parse(job.result);
  const stats: SourceRunStats = {
    found: candidates.length,
    dropped: 0,
    created: 0,
    merged: 0,
    dropReasons: {},
  };
  const drop = (reason: string) => {
    stats.dropped++;
    stats.dropReasons[reason] = (stats.dropReasons[reason] ?? 0) + 1;
  };

  const [source] = await tx.select().from(sources).where(eq(sources.id, sourceId)).for("update");
  if (!source) return stats;
  const blocklist = await readBlocklist(tx);

  const byDomain = new Map<string, Resolved>();
  for (const candidate of candidates) {
    const input = candidate.domain || candidate.url;
    const result = input ? registrableDomain(input) : { reason: "no_domain" as const };
    if ("reason" in result) drop(result.reason);
    else if (byDomain.has(result.domain)) drop("duplicate");
    else byDomain.set(result.domain, { candidate, domain: result.domain });
  }
  const resolved = [...byDomain.values()];

  const domains = [...byDomain.keys()];
  const priorDrops = new Map(
    domains.length === 0
      ? []
      : (
          await tx
            .select()
            .from(droppedCandidates)
            .where(
              and(
                eq(droppedCandidates.sourceId, sourceId),
                inArray(droppedCandidates.domain, domains),
              ),
            )
        ).map((row) => [row.domain, row]),
  );

  const passing: Resolved[] = [];
  for (const entry of resolved) {
    const prior = priorDrops.get(entry.domain);
    if (
      prior &&
      prior.reason !== "blocklisted" &&
      prior.filterVersion === source.filterVersion &&
      sameJson(prior.facts, entry.candidate.facts)
    ) {
      drop(prior.reason);
      continue;
    }
    const verdict = evaluate(entry.candidate, source.filters, blocklist, now);
    if (verdict.pass) {
      passing.push(entry);
      continue;
    }
    drop(verdict.reason);
    const record = {
      reason: verdict.reason,
      facts: entry.candidate.facts,
      filterVersion: source.filterVersion,
      droppedAt: now,
    };
    await tx
      .insert(droppedCandidates)
      .values({ domain: entry.domain, sourceId, ...record })
      .onConflictDoUpdate({
        target: [droppedCandidates.domain, droppedCandidates.sourceId],
        set: record,
      });
  }

  const known = new Set(
    passing.length === 0
      ? []
      : (
          await tx
            .select({ domain: companies.domain })
            .from(companies)
            .where(
              inArray(
                companies.domain,
                passing.map((p) => p.domain),
              ),
            )
        ).map((row) => row.domain),
  );
  let newCount = 0;
  const admitted: Resolved[] = [];
  for (const entry of passing) {
    if (!known.has(entry.domain)) {
      if (newCount >= source.maxNewPerRun) {
        drop("cap_reached");
        continue;
      }
      newCount++;
    }
    admitted.push(entry);
  }

  const run = { id: await startRun(tx, sourceId, job.id, now), sourceId };
  // Domain order keeps concurrent runs locking company rows in the same order.
  admitted.sort((a, b) => (a.domain < b.domain ? -1 : a.domain > b.domain ? 1 : 0));
  for (const entry of admitted) {
    const inserted = await mergeCompany(tx, run, entry, priorDrops.has(entry.domain), now, logger);
    if (inserted) stats.created++;
    else stats.merged++;
  }

  await tx
    .update(sourceRuns)
    .set({ finishedAt: now, ...stats })
    .where(eq(sourceRuns.id, run.id));
  await tx.update(sources).set({ lastRunAt: now }).where(eq(sources.id, sourceId));
  return stats;
}
