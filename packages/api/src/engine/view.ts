import type { EntityRef, JsonValue } from "@willy/shared/engine";
import { and, desc, eq, sql } from "drizzle-orm";
import { evidence } from "../db/schema";
import type { DbOrTx } from "../jobs/queue";
import type { EntityView, ViewFinding } from "./types";

/** How a derived kind takes its value: the first present member, the union of the members' items, or the union of every row's items. */
export type ViewPolicy = { kind: string } & (
  | {
      firstOf: string[];
      /** Whether a member's value counts as present; every value does when left out. */
      present?: (value: JsonValue) => boolean;
    }
  | { unionOf: string[]; key: (item: JsonValue) => string; cap: number }
  | { unionRows: { keyFields: string[]; newestField: string; cap: number } }
);

const policies = new Map<string, ViewPolicy>();

/** Derives the view kind `kind` by its policy unless a person's finding of `kind` exists; throws when `kind` already has a policy. */
export function registerViewPolicy(policy: ViewPolicy): void {
  if (policies.has(policy.kind)) throw new Error(`view policy ${policy.kind} already registered`);
  policies.set(policy.kind, policy);
}

/** The kinds each derived kind is taken from, for every policy that names them. */
export function derivedFrom(): Map<string, string[]> {
  return new Map(
    [...policies.values()].flatMap((policy) =>
      "firstOf" in policy
        ? [[policy.kind, policy.firstOf]]
        : "unionOf" in policy
          ? [[policy.kind, policy.unionOf]]
          : [],
    ),
  );
}

/** Whether `kind`'s value is put together from several findings. */
export function combines(kind: string): boolean {
  const policy = policies.get(kind);
  return policy !== undefined && !("firstOf" in policy);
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
        source: sourceOf(url, quote),
        seenAt: seenAt.toISOString(),
        sourceKind,
      },
    ]),
  );
  const rowKinds = [...policies.values()].filter(hasUnionRows);
  const unions = rowKinds.length > 0 ? await unionRowFindings(db, entity, rowKinds) : {};
  for (const policy of policies.values()) {
    const { kind } = policy;
    if (findings[kind]?.sourceKind === "user") continue;
    const derived =
      "firstOf" in policy
        ? firstOf(policy, findings)
        : "unionOf" in policy
          ? unionOf(policy, findings)
          : unions[kind];
    if (derived) findings[kind] = derived;
    else delete findings[kind];
  }
  return { entity, findings };
}

/** A finding's source with only the parts it has. */
const sourceOf = (url: string | null, quote: string | null): ViewFinding["source"] => ({
  ...(url === null ? {} : { url }),
  ...(quote === null ? {} : { quote }),
});

const isObject = (value: JsonValue): value is { [key: string]: JsonValue } =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const itemsOf = (value: JsonValue): JsonValue[] => {
  const items = isObject(value) ? value.items : undefined;
  return Array.isArray(items) ? items : [];
};

function firstOf(
  { firstOf: members, present = () => true }: Extract<ViewPolicy, { firstOf: string[] }>,
  findings: Record<string, ViewFinding>,
): ViewFinding | undefined {
  return members.map((member) => findings[member]).find((f) => f !== undefined && present(f.value));
}

function unionOf(
  { unionOf: members, key, cap }: Extract<ViewPolicy, { unionOf: string[] }>,
  findings: Record<string, ViewFinding>,
): ViewFinding | undefined {
  const seen = new Set<string>();
  const items: JsonValue[] = [];
  let lead: ViewFinding | undefined;
  for (const member of members) {
    const finding = findings[member];
    if (!finding) continue;
    for (const item of itemsOf(finding.value)) {
      const id = key(item);
      if (seen.has(id)) continue;
      seen.add(id);
      items.push(
        isObject(item) && item.url === undefined && finding.source.url !== undefined
          ? { ...item, url: finding.source.url }
          : item,
      );
      lead ??= finding;
    }
  }
  return lead && { ...lead, value: { items: items.slice(0, cap) } };
}

type RowsPolicy = {
  kind: string;
  unionRows: { keyFields: string[]; newestField: string; cap: number };
};
const hasUnionRows = (policy: ViewPolicy): policy is RowsPolicy => "unionRows" in policy;

/** The union of every unflagged row's items per kind, one statement for all `policies`. */
async function unionRowFindings(
  db: DbOrTx,
  entity: EntityRef,
  policies: RowsPolicy[],
): Promise<Record<string, ViewFinding>> {
  const params = sql.join(
    policies.map(
      ({ kind, unionRows: { keyFields, newestField, cap } }) =>
        sql`(${kind}, ARRAY[${sql.join(
          keyFields.map((f) => sql`${f}`),
          sql`, `,
        )}]::text[], ${newestField}, ${cap}::int)`,
    ),
    sql`, `,
  );
  const rows = await db.execute<{
    kind: string;
    items: JsonValue[];
    evidence_id: string;
    url: string | null;
    quote: string | null;
    seen_at: Date;
    source_kind: "step" | "user";
  }>(sql`
    WITH p(kind, key_fields, newest_field, cap) AS (VALUES ${params}),
    src AS (
      SELECT e.*, p.key_fields, p.newest_field, p.cap
      FROM evidence e JOIN p ON p.kind = e.kind
      WHERE e.entity_type = ${entity.type} AND e.entity_id = ${entity.id}
        AND NOT e.flagged AND e.source_kind <> 'user'
    ),
    items AS (
      SELECT s.id, s.kind, s.cap, s.seen_at, s.created_at, i.item, i.ord,
        coalesce(i.item ->> s.newest_field, '') AS newest,
        (SELECT jsonb_agg(i.item -> f ORDER BY k.ord)
           FROM unnest(s.key_fields) WITH ORDINALITY AS k(f, ord)) AS key
      FROM src s
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(s.value -> 'items') = 'array' THEN s.value -> 'items' ELSE '[]'::jsonb END
      ) WITH ORDINALITY AS i(item, ord)
    ),
    deduped AS (
      SELECT DISTINCT ON (kind, key) *
      FROM items
      ORDER BY kind, key, newest DESC, seen_at DESC, created_at DESC, ord
    ),
    ranked AS (
      SELECT *, row_number() OVER (
        PARTITION BY kind ORDER BY newest DESC, seen_at DESC, created_at DESC, ord
      ) AS rn
      FROM deduped
    ),
    lead AS (
      SELECT DISTINCT ON (kind) kind, id, source_url, source_quote, seen_at, source_kind
      FROM src
      WHERE jsonb_array_length(
        CASE WHEN jsonb_typeof(value -> 'items') = 'array' THEN value -> 'items' ELSE '[]'::jsonb END
      ) > 0
      ORDER BY kind, seen_at DESC, created_at DESC
    )
    SELECT r.kind, jsonb_agg(r.item ORDER BY r.rn) AS items, l.id AS evidence_id,
      l.source_url AS url, l.source_quote AS quote, l.seen_at, l.source_kind
    FROM ranked r JOIN lead l ON l.kind = r.kind
    WHERE r.rn <= r.cap
    GROUP BY r.kind, l.id, l.source_url, l.source_quote, l.seen_at, l.source_kind
  `);
  return Object.fromEntries(
    rows.map((r) => [
      r.kind,
      {
        evidenceId: r.evidence_id,
        value: { items: r.items },
        source: sourceOf(r.url, r.quote),
        seenAt: new Date(r.seen_at).toISOString(),
        sourceKind: r.source_kind,
      },
    ]),
  );
}
