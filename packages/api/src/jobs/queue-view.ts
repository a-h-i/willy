import type { QueueView } from "@willy/shared";
import { asc, desc, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { jobs } from "../db/schema";
import { waitReason } from "./offers";

/** The queued and leased jobs grouped by type and requirement set, with whether a live session at `now` offers each group. */
export async function queueView(db: Db, now: Date): Promise<QueueView> {
  const waiting = sql<number>`count(*) FILTER (WHERE ${jobs.status} = 'queued')::int`;
  const rows = await db
    .select({
      type: jobs.type,
      requires: jobs.requires,
      requiresAny: jobs.requiresAny,
      waiting,
      running: sql<number>`count(*) FILTER (WHERE ${jobs.status} = 'leased')::int`,
      offered: sql<boolean>`${waitReason(now, sql`${jobs.requires}`, sql`${jobs.requiresAny}`)} IS NULL`,
    })
    .from(jobs)
    .where(sql`${jobs.status} IN ('queued', 'leased')`)
    .groupBy(jobs.type, jobs.requires, jobs.requiresAny)
    .orderBy(desc(waiting), asc(jobs.type), asc(jobs.requires), asc(jobs.requiresAny));
  return { groups: rows };
}
