import type { EntityRef } from "@willy/shared/engine";
import { and, desc, eq, sql } from "drizzle-orm";
import { evidence } from "../db/schema";
import type { DbOrTx } from "../jobs/queue";
import type { EntityView, ViewFinding } from "./types";

const policies = new Map<string, string[]>();

/** Derives the view kind `kind` from the first of `firstOf` with a current finding, unless a person's finding of `kind` exists; throws when `kind` already has a policy. */
export function registerViewPolicy({ kind, firstOf }: { kind: string; firstOf: string[] }): void {
  if (policies.has(kind)) throw new Error(`view policy ${kind} already registered`);
  policies.set(kind, firstOf);
}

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
  const findings: Record<string, ViewFinding> = Object.fromEntries(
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
  for (const [kind, firstOf] of policies) {
    if (findings[kind]?.sourceKind === "user") continue;
    const from = firstOf.find((member) => findings[member]);
    const source = from ? findings[from] : undefined;
    if (from && source) findings[kind] = { ...source, from };
    else delete findings[kind];
  }
  return { entity, findings };
}
