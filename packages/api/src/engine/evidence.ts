import type { EntityRef, UserFindingRequest } from "@willy/shared/engine";
import { eq } from "drizzle-orm";
import type { Db } from "../db/client";
import { evidence } from "../db/schema";
import { touch } from "../live/touch";

/** Stores a person's finding about the entity; returns its evidence id. */
export async function addUserFinding(
  db: Db,
  entity: EntityRef,
  finding: UserFindingRequest,
  userId: string,
  now: Date,
): Promise<string> {
  const [row] = await db
    .insert(evidence)
    .values({
      entityType: entity.type,
      entityId: entity.id,
      kind: finding.kind,
      value: finding.value,
      sourceUrl: finding.source?.url,
      sourceQuote: finding.source?.quote,
      seenAt: now,
      sourceKind: "user",
      userId,
      createdAt: now,
    })
    .returning({ id: evidence.id });
  if (!row) throw new Error("evidence insert returned no row");
  if (entity.type === "company") touch(db, { kind: "lead", companyId: entity.id });
  return row.id;
}

/** Flags or unflags a finding; false when it does not exist. */
export async function setFlag(db: Db, id: string, flagged: boolean): Promise<boolean> {
  const rows = await db
    .update(evidence)
    .set({ flagged })
    .where(eq(evidence.id, id))
    .returning({ entityType: evidence.entityType, entityId: evidence.entityId });
  for (const row of rows) {
    if (row.entityType === "company") touch(db, { kind: "lead", companyId: row.entityId });
  }
  return rows.length > 0;
}
