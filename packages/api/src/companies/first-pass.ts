import { and, eq, gte, inArray, isNotNull, sql } from "drizzle-orm";
import { companies, jobs, leads } from "../db/schema";
import type { Tx } from "../jobs/queue";
import { isProspect } from "../leads/prospect";
import { touch } from "../live/touch";
import { HIGH_PRIORITY } from "../qualify/enqueue";

/** Starts a manual add's first pass; the caller holds the company row lock. */
export async function startFirstPass(tx: Tx, companyId: string, now: Date): Promise<void> {
  await tx.update(companies).set({ firstPassAt: now }).where(eq(companies.id, companyId));
}

/** Ends the company's first pass and lowers its queued and leased flow steps to normal priority, skipping a leased row a landing holds; its fit jobs keep theirs. The caller holds the company row lock. */
export async function endFirstPass(tx: Tx, companyId: string): Promise<void> {
  const ended = await tx
    .update(companies)
    .set({ firstPassAt: null })
    .where(and(eq(companies.id, companyId), isNotNull(companies.firstPassAt)))
    .returning({ id: companies.id });
  if (ended.length === 0) return;
  const raised = and(
    eq(jobs.companyId, companyId),
    isNotNull(jobs.flowNode),
    gte(jobs.priority, HIGH_PRIORITY),
  );
  const queued = await tx
    .update(jobs)
    .set({ priority: 0 })
    .where(and(raised, eq(jobs.status, "queued")))
    .returning({ id: jobs.id });
  const leased = tx
    .select({ id: jobs.id })
    .from(jobs)
    .where(and(raised, eq(jobs.status, "leased")))
    .for("update", { skipLocked: true });
  await tx.update(jobs).set({ priority: 0 }).where(inArray(jobs.id, leased));
  if (queued.length > 0) touch(tx, { kind: "queue" });
}

/** True while the company's first pass runs and its lead is a prospect; ends the pass of a company whose lead is not one. The caller holds the company row lock. */
export async function inFirstPass(tx: Tx, companyId: string): Promise<boolean> {
  const [row] = await tx
    .select({ prospect: sql<boolean>`coalesce(${isProspect}, false)` })
    .from(companies)
    .leftJoin(leads, eq(leads.companyId, companies.id))
    .where(and(eq(companies.id, companyId), isNotNull(companies.firstPassAt)));
  if (!row) return false;
  if (row.prospect) return true;
  await endFirstPass(tx, companyId);
  return false;
}

/** Ends the company's first pass unless its lead is a prospect; the caller holds the company row lock. */
export async function endFirstPassUnlessProspect(tx: Tx, companyId: string): Promise<void> {
  await inFirstPass(tx, companyId);
}

/** The priority a landed flow step passes to its follow-ups: its own, or normal once the first pass whose tier it carries has ended. */
export function carriedPriority(priority: number, firstPassAt: Date | null): number {
  return priority >= HIGH_PRIORITY && firstPassAt === null ? 0 : priority;
}

/** `HIGH_PRIORITY` while the company's first pass runs, else `normal`; the caller holds the company row lock. */
export async function firstPassPriority(
  tx: Tx,
  companyId: string,
  normal: number,
): Promise<number> {
  return (await inFirstPass(tx, companyId)) ? HIGH_PRIORITY : normal;
}
