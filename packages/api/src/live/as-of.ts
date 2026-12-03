import { sql } from "drizzle-orm";
import { createMiddleware } from "hono/factory";
import type { Db } from "../db/client";
import type { DbOrTx } from "../jobs/queue";

export const AS_OF_HEADER = "X-Willy-As-Of";

/** The database clock as an ISO instant with milliseconds. */
export async function databaseNow(db: DbOrTx): Promise<string> {
  const [row] = await db.execute<{ at: string }>(
    sql`select to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as at`,
  );
  return row?.at as string;
}

/** Sets `X-Willy-As-Of` to the database clock before a GET handler reads. */
export const asOfHeader = (db: Db) =>
  createMiddleware(async (c, next) => {
    if (c.req.method !== "GET") return next();
    c.header(AS_OF_HEADER, await databaseNow(db));
    await next();
  });
