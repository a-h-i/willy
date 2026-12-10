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
const unofferedCapabilities = (now: Date, requires: SQL): SQL =>
  sql`ARRAY(SELECT req.cap FROM unnest(${requires}) AS req(cap)
    WHERE NOT ${liveSessionWhere(now, sql`req.cap = ANY(${workerSessions.capabilities})`)})`;

/** True when the text[] `requiresAny` is non-empty and no live session declares any of it. */
const noAlternativeOffered = (now: Date, requiresAny: SQL): SQL =>
  sql`(cardinality(${requiresAny}) > 0
    AND NOT ${liveSessionWhere(now, sql`${requiresAny} && ${workerSessions.capabilities}`)})`;

/** Why no live session could claim a job with these `requires` and `requiresAny` (text[] expressions), or NULL when one could. */
export const waitReason = (now: Date, requires: SQL, requiresAny: SQL): SQL =>
  sql`(CASE WHEN NOT ${liveSessionSatisfies(now, requires, requiresAny)} THEN coalesce(
    'no worker offers ' || nullif(array_to_string(
      ${unofferedCapabilities(now, requires)} || CASE WHEN ${noAlternativeOffered(now, requiresAny)}
        THEN ARRAY['any of ' || array_to_string(${requiresAny}, ', ')] ELSE '{}'::text[] END, ', '), ''),
    'no single worker offers ' || array_to_string(${requires} || CASE WHEN cardinality(${requiresAny}) > 0
      THEN ARRAY['one of ' || array_to_string(${requiresAny}, ', ')] ELSE '{}'::text[] END, ', ')) END)`;
