import {
  ROBOTS_KEEP_MS,
  ROBOTS_REVALIDATE_MS,
  ROBOTS_UNAVAILABLE_TTL_MS,
  type RobotsLookupResponse,
  type RobotsStoreRequest,
} from "@willy/shared";
import { and, eq, gt, lte, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { robotsCache } from "../db/schema";

const after = (now: Date, ms: number) => new Date(now.getTime() + ms);

/** The origin's cached robots.txt until it expires at `now`, else null. */
export async function lookupRobots(
  db: Db,
  origin: string,
  now: Date,
): Promise<RobotsLookupResponse["robots"]> {
  const [row] = await db
    .select()
    .from(robotsCache)
    .where(and(eq(robotsCache.origin, origin), gt(robotsCache.expiresAt, now)));
  if (!row) return null;
  return {
    ...row.result,
    ...(row.etag === null ? {} : { etag: row.etag }),
    ...(row.lastModified === null ? {} : { lastModified: row.lastModified }),
    revalidateAt: row.revalidateAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
  };
}

/** True for a row that holds read rules and has not expired at `now`. */
const liveRead = (now: Date) =>
  sql`${robotsCache.expiresAt} > ${now.toISOString()}::timestamptz
    AND coalesce((${robotsCache.result}->>'unavailable')::boolean, false) = false`;

/** Records what a fetch of the origin's robots.txt found at `now`. */
export async function storeRobots(db: Db, req: RobotsStoreRequest, now: Date): Promise<void> {
  if (req.outcome === "read") {
    const row = {
      result: req.robots,
      etag: req.etag ?? null,
      lastModified: req.lastModified ?? null,
      fetchedAt: now,
      revalidateAt: after(now, ROBOTS_REVALIDATE_MS),
      expiresAt: after(now, ROBOTS_KEEP_MS),
    };
    await db
      .insert(robotsCache)
      .values({ origin: req.origin, ...row })
      .onConflictDoUpdate({ target: robotsCache.origin, set: row });
    return;
  }
  if (req.outcome === "not_modified") {
    await db
      .update(robotsCache)
      .set({
        fetchedAt: now,
        revalidateAt: after(now, ROBOTS_REVALIDATE_MS),
        expiresAt: after(now, ROBOTS_KEEP_MS),
      })
      .where(and(eq(robotsCache.origin, req.origin), liveRead(now)));
    return;
  }
  const retry = after(now, ROBOTS_UNAVAILABLE_TTL_MS);
  const keep = liveRead(now);
  await db
    .insert(robotsCache)
    .values({
      origin: req.origin,
      result: req.robots,
      fetchedAt: now,
      revalidateAt: retry,
      expiresAt: retry,
    })
    .onConflictDoUpdate({
      target: robotsCache.origin,
      set: {
        result: sql`CASE WHEN ${keep} THEN ${robotsCache.result} ELSE excluded.result END`,
        etag: sql`CASE WHEN ${keep} THEN ${robotsCache.etag} END`,
        lastModified: sql`CASE WHEN ${keep} THEN ${robotsCache.lastModified} END`,
        fetchedAt: sql`CASE WHEN ${keep} THEN ${robotsCache.fetchedAt} ELSE excluded.fetched_at END`,
        revalidateAt: sql`CASE WHEN ${keep} THEN least(greatest(${robotsCache.revalidateAt}, excluded.revalidate_at), ${robotsCache.expiresAt}) ELSE excluded.revalidate_at END`,
        expiresAt: sql`CASE WHEN ${keep} THEN ${robotsCache.expiresAt} ELSE excluded.expires_at END`,
      },
    });
}

/** Deletes every entry expired at `now` and returns how many went. */
export async function sweepRobots(db: Db, now: Date): Promise<number> {
  const gone = await db
    .delete(robotsCache)
    .where(lte(robotsCache.expiresAt, now))
    .returning({ origin: robotsCache.origin });
  return gone.length;
}
