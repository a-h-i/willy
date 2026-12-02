import { sql } from "drizzle-orm";
import { leads, leadTransitions } from "../db/schema";

/** True when the lead has a transition to `contacted`. */
const everContacted = sql`EXISTS (
  SELECT 1 FROM ${leadTransitions}
  WHERE ${leadTransitions.companyId} = ${leads.companyId}
    AND ${leadTransitions.toStatus} = 'contacted'
)`;

/** True for a prospect: a lead in `new`, `ready` or `cold` that was never `contacted`. */
export const isProspect = sql`(${leads.status} IN ('new', 'ready', 'cold') AND NOT ${everContacted})`;

/** True for a prospect willy moves between `new` and `ready` as its fits change, whoever moved it last. */
export const willyMoves = sql`(${leads.status} IN ('new', 'ready') AND NOT ${everContacted})`;
