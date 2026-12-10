import type { EntityRef } from "@willy/shared/engine";
import { and, desc, eq, sql } from "drizzle-orm";
import { evidence } from "../db/schema";
import type { DbOrTx } from "../jobs/queue";
import type { EntityView } from "./types";

/** The entity's latest unflagged finding per kind, a person's finding before a step's. */
export async function currentView(db: DbOrTx, entity: EntityRef): Promise<EntityView> {
  const rows = await db
    .selectDistinctOn([evidence.kind], {
      kind: evidence.kind,
      evidenceId: evidence.id,
      value: evidence.value,
      url: evidence.sourceUrl,
      quote: evidence.sourceQuote,
      seenAt: evidence.seenAt,
      sourceKind: evidence.sourceKind,
    })
    .from(evidence)
    .where(
      and(
        eq(evidence.entityType, entity.type),
        eq(evidence.entityId, entity.id),
        eq(evidence.flagged, false),
      ),
    )
    .orderBy(
      evidence.kind,
      sql`(${evidence.sourceKind} = 'user') DESC`,
      desc(evidence.seenAt),
      desc(evidence.createdAt),
    );
  const findings = Object.fromEntries(
    rows.map(({ kind, evidenceId, value, url, quote, seenAt, sourceKind }) => [
      kind,
      {
        evidenceId,
        value,
        source: quote === null ? { url } : { url, quote },
        seenAt: seenAt.toISOString(),
        sourceKind,
      },
    ]),
  );
  return { entity, findings };
}
