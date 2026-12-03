import { type OutdatedReason, OutdatedReasonSchema } from "@willy/shared";
import { sql } from "drizzle-orm";
import type { DbOrTx } from "../jobs/queue";

type Flags = { id: string } & Record<OutdatedReason, boolean>;

/** The reasons each draft is outdated, in one statement; an empty list for a draft that is not outdated. */
export async function outdatedReasons(
  db: DbOrTx,
  draftIds: string[],
): Promise<Map<string, OutdatedReason[]>> {
  const out = new Map<string, OutdatedReason[]>(draftIds.map((id) => [id, []]));
  if (draftIds.length === 0) return out;
  const ids = sql.join(
    draftIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  const rows = await db.execute<Flags>(sql`
    SELECT d.id,
      (d.fit_seq IS NOT NULL AND EXISTS (
        SELECT 1 FROM fits f
        WHERE f.company_id = d.company_id AND f.service_id = d.service_id AND f.seq > d.fit_seq
          AND coalesce(f.snapshot->>'trigger', '') NOT IN ('signal_flagged', 'signal_unflagged')
      )) AS "newer_fit",
      (d.fit_seq IS NULL AND EXISTS (
        SELECT 1 FROM fits f
        WHERE f.company_id = d.company_id AND f.service_id = d.service_id
          AND coalesce(f.snapshot->>'trigger', '') NOT IN ('signal_flagged', 'signal_unflagged')
      )) AS "fit_arrived",
      coalesce((SELECT (s.value->>'updatedAt')::timestamptz > d.created_at
        FROM settings s WHERE s.key = 'whoWeAre'), false) AS "who_we_are_changed",
      EXISTS (
        SELECT 1 FROM customer_profiles p
        WHERE p.id = ANY (d.profile_ids) AND p.updated_at > d.created_at
      ) AS "profile_changed",
      (SELECT count(*) FROM customer_profiles p WHERE p.id = ANY (d.profile_ids))
        < cardinality(d.profile_ids) AS "profile_removed",
      EXISTS (
        SELECT 1 FROM customer_profile_services l
        WHERE l.service_id = d.service_id AND NOT (l.profile_id = ANY (d.profile_ids))
      ) AS "profile_linked",
      EXISTS (
        SELECT 1 FROM contacts c WHERE c.id = d.contact_id AND c.updated_at > d.created_at
      ) AS "contact_changed",
      EXISTS (
        SELECT 1 FROM contacts c WHERE c.id = d.contact_id AND c.hidden_at IS NOT NULL
      ) AS "contact_hidden"
    FROM drafts d
    WHERE d.id IN (${ids})
  `);
  for (const row of rows) {
    out.set(
      row.id,
      OutdatedReasonSchema.options.filter((reason) => row[reason]),
    );
  }
  return out;
}
