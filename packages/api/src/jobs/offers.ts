import { type SQL, sql } from "drizzle-orm";
import { workerSessions, workers } from "../db/schema";
import { liveSession } from "../workers/live";

/** True for a live session that offers the capability `cap`, exactly or as a segment prefix of one it declares. */
const sessionOffers = (now: Date, cap: SQL): SQL => sql`EXISTS (
  SELECT 1 FROM ${workerSessions} INNER JOIN ${workers} ON ${workers.id} = ${workerSessions.workerId}
  WHERE ${liveSession(now)}
    AND EXISTS (SELECT 1 FROM unnest(${workerSessions.capabilities}) AS declared(cap)
      WHERE declared.cap = ${cap} OR starts_with(declared.cap, ${cap} || ':')))`;

/** True when one live worker session offers every capability of the text[] `requires`, as a claim would. */
export const liveSessionSatisfies = (now: Date, requires: SQL): SQL => sql`EXISTS (
  SELECT 1 FROM ${workerSessions} INNER JOIN ${workers} ON ${workers.id} = ${workerSessions.workerId}
  WHERE ${liveSession(now)}
    AND NOT EXISTS (SELECT 1 FROM unnest(${requires}) AS req(cap)
      WHERE NOT EXISTS (SELECT 1 FROM unnest(${workerSessions.capabilities}) AS declared(cap)
        WHERE declared.cap = req.cap OR starts_with(declared.cap, req.cap || ':'))))`;

/** The capabilities of the text[] `requires` that no live session offers. */
export const unofferedCapabilities = (now: Date, requires: SQL): SQL =>
  sql`ARRAY(SELECT req.cap FROM unnest(${requires}) AS req(cap) WHERE NOT ${sessionOffers(now, sql`req.cap`)})`;
