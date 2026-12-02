import { signalKey } from "@willy/shared";
import { asc, isNull, sql } from "drizzle-orm";
import type { Db } from "./client";
import { signalFirstSeen, signals } from "./schema";

/** Keys every unkeyed signal, deleting later duplicates of a key within a company and step, and records first-seen for keys without one; returns the rows keyed. */
export async function backfillSignalKeys(db: Db): Promise<number> {
  return db.transaction(async (tx) => {
    const rows = await tx
      .select({
        id: signals.id,
        companyId: signals.companyId,
        step: signals.step,
        type: signals.type,
        value: signals.value,
        url: signals.url,
      })
      .from(signals)
      .where(isNull(signals.key))
      .orderBy(asc(signals.observedAt), asc(signals.id))
      .for("update");
    const seen = new Set<string>();
    const keyed: { id: string; key: string }[] = [];
    const duplicates: string[] = [];
    for (const row of rows) {
      const key = signalKey(row as Parameters<typeof signalKey>[0]);
      const slot = JSON.stringify([row.companyId, row.step, key]);
      if (seen.has(slot)) duplicates.push(row.id);
      else {
        seen.add(slot);
        keyed.push({ id: row.id, key });
      }
    }
    if (duplicates.length > 0) {
      await tx.execute(sql`
        DELETE FROM ${signals}
        WHERE ${signals.id} IN (SELECT jsonb_array_elements_text(${JSON.stringify(duplicates)}::jsonb)::uuid)
      `);
    }
    if (keyed.length > 0) {
      await tx.execute(sql`
        UPDATE ${signals} SET key = v.key
        FROM jsonb_to_recordset(${JSON.stringify(keyed)}::jsonb) AS v(id uuid, key text)
        WHERE ${signals.id} = v.id
      `);
    }
    await tx.execute(sql`
      INSERT INTO ${signalFirstSeen} (company_id, key, first_seen_at)
      SELECT ${signals.companyId}, ${signals.key}, min(${signals.observedAt}) FROM ${signals}
      WHERE ${signals.key} IS NOT NULL
      GROUP BY ${signals.companyId}, ${signals.key}
      ON CONFLICT DO NOTHING
    `);
    return keyed.length;
  });
}
