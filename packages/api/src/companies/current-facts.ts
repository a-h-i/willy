import type { EntityFacts, FactFinding } from "@willy/shared/engine";
import { and, desc, eq, inArray, lte, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { companies, evidence, users } from "../db/schema";
import { combines, currentView } from "../engine";
import { readUnder } from "./facts";

/** At most this many flagged findings are listed under a fact. */
const FLAGGED_PER_FACT = 10;

/** What is held about a company, one row per kind a fit reads, a derived kind in place of the kinds it is taken from: the current finding and the flagged ones; undefined when the company does not exist. */
export async function companyFacts(db: Db, companyId: string): Promise<EntityFacts | undefined> {
  const [company] = await db
    .select({ id: companies.id })
    .from(companies)
    .where(eq(companies.id, companyId));
  if (!company) return undefined;
  const { findings } = await currentView(db, { type: "company", id: companyId });
  const held = new Set(Object.keys(findings).flatMap((kind) => readUnder(kind) ?? []));
  const shown = [...held].flatMap((kind) => findings[kind]?.evidenceId ?? []);
  const stored =
    shown.length === 0
      ? []
      : await db
          .select({
            id: evidence.id,
            kind: evidence.kind,
            userId: users.id,
            userName: users.name,
          })
          .from(evidence)
          .leftJoin(users, eq(users.id, evidence.userId))
          .where(inArray(evidence.id, shown));
  const storedById = new Map(stored.map((row) => [row.id, row]));
  const ranked = db
    .select({
      id: evidence.id,
      kind: evidence.kind,
      value: evidence.value,
      sourceUrl: evidence.sourceUrl,
      sourceQuote: evidence.sourceQuote,
      seenAt: evidence.seenAt,
      sourceKind: evidence.sourceKind,
      userId: evidence.userId,
      rank: sql<number>`row_number() OVER (PARTITION BY ${evidence.kind}
        ORDER BY ${evidence.seenAt} DESC, ${evidence.createdAt} DESC, ${evidence.id})`.as("rank"),
    })
    .from(evidence)
    .where(
      and(
        eq(evidence.entityType, "company"),
        eq(evidence.entityId, companyId),
        eq(evidence.flagged, true),
      ),
    )
    .as("ranked");
  const flaggedRows = await db
    .select({
      id: ranked.id,
      kind: ranked.kind,
      value: ranked.value,
      sourceUrl: ranked.sourceUrl,
      sourceQuote: ranked.sourceQuote,
      seenAt: ranked.seenAt,
      sourceKind: ranked.sourceKind,
      userId: users.id,
      userName: users.name,
    })
    .from(ranked)
    .leftJoin(users, eq(users.id, ranked.userId))
    .where(lte(ranked.rank, FLAGGED_PER_FACT))
    .orderBy(desc(ranked.seenAt), ranked.rank, ranked.id);
  const flagged = new Map<string, FactFinding[]>();
  for (const row of flaggedRows) {
    const under = readUnder(row.kind);
    if (under === undefined) continue;
    const listed = flagged.get(under) ?? [];
    if (listed.length < FLAGGED_PER_FACT) {
      listed.push({
        evidenceId: row.id,
        kind: row.kind,
        value: row.value,
        source: {
          ...(row.sourceUrl === null ? {} : { url: row.sourceUrl }),
          ...(row.sourceQuote === null ? {} : { quote: row.sourceQuote }),
        },
        seenAt: row.seenAt.toISOString(),
        sourceKind: row.sourceKind,
        by: by(row),
      });
    }
    flagged.set(under, listed);
  }
  const rowKinds = [...new Set([...held, ...flagged.keys()])].sort();
  return {
    facts: rowKinds.map((kind) => {
      const finding = findings[kind];
      const row = finding && storedById.get(finding.evidenceId);
      return {
        kind,
        combined: combines(kind),
        current: finding ? { ...finding, kind: row?.kind ?? kind, by: row ? by(row) : null } : null,
        flagged: flagged.get(kind) ?? [],
      };
    }),
  };
}

const by = (row: { userId: string | null; userName: string | null }): FactFinding["by"] =>
  row.userId !== null && row.userName !== null ? { id: row.userId, name: row.userName } : null;
