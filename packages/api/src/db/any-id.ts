import { type SQL, type SQLWrapper, sql } from "drizzle-orm";

/** `column = any(ids)`, with the ids bound as one uuid[] parameter whatever their count. */
export const anyId = (column: SQLWrapper, ids: string[]): SQL =>
  sql`${column} = any(${sql.param(ids)}::uuid[])`;
