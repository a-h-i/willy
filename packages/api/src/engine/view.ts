import type { EntityRef, JsonValue } from "@willy/shared/engine";
import { and, desc, eq, sql } from "drizzle-orm";
import { evidence } from "../db/schema";
import type { DbOrTx } from "../jobs/queue";
import type { EntityView, ViewFinding } from "./types";

interface ViewPolicy {
  kind: string;
  firstOf: string[];
  /** Whether a member's value counts as present; every value does when left out. */
  present?: (value: JsonValue) => boolean;
}

const policies = new Map<string, ViewPolicy>();

/** Derives the view kind `kind` from the first of `firstOf` with a current finding that counts as present, unless a person's finding of `kind` exists; throws when `kind` already has a policy. */
export function registerViewPolicy(policy: ViewPolicy): void {
  if (policies.has(policy.kind)) throw new Error(`view policy ${policy.kind} already registered`);
  policies.set(policy.kind, policy);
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
  for (const { kind, firstOf, present = () => true } of policies.values()) {
    if (findings[kind]?.sourceKind === "user") continue;
    const source = firstOf
      .map((member) => findings[member])
      .find((f) => f !== undefined && present(f.value));
    if (source) findings[kind] = source;
    else delete findings[kind];
  }
  return { entity, findings };
}
