import { sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { leads, leadTransitions } from "../db/schema";

const contacted = alias(leadTransitions, "contacted_move");
const reset = alias(leadTransitions, "reset_move");

/** True when the lead has a transition to `contacted` after its latest reset, or any when it was never reset. */
const contactedSinceReset = sql`EXISTS (
  SELECT 1 FROM ${leadTransitions} AS "contacted_move"
  WHERE ${contacted.companyId} = ${leads.companyId}
    AND ${contacted.toStatus} = 'contacted'
    AND ${contacted.at} > COALESCE(
      (SELECT max(${reset.at}) FROM ${leadTransitions} AS "reset_move"
        WHERE ${reset.companyId} = ${leads.companyId} AND ${reset.reset}),
      '-infinity'::timestamptz
    )
)`;

/** True for a prospect: a lead in `new`, `ready` or `cold` not `contacted` since it was last reset. */
export const isProspect = sql`(${leads.status} IN ('new', 'ready', 'cold') AND NOT ${contactedSinceReset})`;

/** True for a prospect willy moves between `new` and `ready` as its fits change, whoever moved it last. */
export const willyMoves = sql`(${leads.status} IN ('new', 'ready') AND NOT ${contactedSinceReset})`;
