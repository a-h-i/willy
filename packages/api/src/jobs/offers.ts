import { type SQL, sql } from "drizzle-orm";
import { workerSessions, workers } from "../db/schema";
import { liveSession } from "../workers/live";

/** True when a live session matching `condition` exists. */
const liveSessionWhere = (now: Date, condition: SQL): SQL => sql`EXISTS (
  SELECT 1 FROM ${workerSessions} INNER JOIN ${workers} ON ${workers.id} = ${workerSessions.workerId}
  WHERE ${liveSession(now)} AND ${condition})`;

/** True when one live session declares every capability of the text[] `requires` and, when `requiresAny` is non-empty, one of it, as a claim would. */
export const liveSessionSatisfies = (now: Date, requires: SQL, requiresAny: SQL): SQL =>
  liveSessionWhere(
    now,
    sql`${requires} <@ ${workerSessions.capabilities}
      AND (cardinality(${requiresAny}) = 0 OR ${requiresAny} && ${workerSessions.capabilities})`,
  );

/** The capabilities of the text[] `requires` that no live session declares. */
export const unofferedCapabilities = (now: Date, requires: SQL): SQL =>
  sql`ARRAY(SELECT req.cap FROM unnest(${requires}) AS req(cap)
    WHERE NOT ${liveSessionWhere(now, sql`req.cap = ANY(${workerSessions.capabilities})`)})`;

/** True when the text[] `requiresAny` is non-empty and no live session declares any of it. */
export const noAlternativeOffered = (now: Date, requiresAny: SQL): SQL =>
  sql`(cardinality(${requiresAny}) > 0
    AND NOT ${liveSessionWhere(now, sql`${requiresAny} && ${workerSessions.capabilities}`)})`;
