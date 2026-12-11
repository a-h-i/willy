import {
  type BoardList,
  boardKeyOf,
  type CardReadiness,
  type LeadCard,
  type LeadCardPage,
  type LeadStatus,
  type LeadSummary,
  type OlderInclude,
  READY_CUTOFF_DEFAULT,
} from "@willy/shared";
import { and, asc, desc, eq, inArray, or, type SQL, sql } from "drizzle-orm";
import { QueryBuilder } from "drizzle-orm/pg-core";
import { z } from "zod";
import {
  companies,
  companySources,
  leadEntries,
  leads,
  leadTransitionServices,
  leadTransitions,
  readiness,
  services,
  sources,
  users,
} from "../db/schema";
import type { DbOrTx } from "../jobs/queue";
import { cursorDatetime, decodeCursor, takePage } from "../pagination";
import { getLeadSettings } from "../settings/repo";
import { isProspect } from "./prospect";

const DAY_MS = 86_400_000;

export interface ListQuery {
  q?: string;
  cursor?: string;
  limit: number;
}

/** What picks the ready leads: the score a new lead needs, and ids one of which is a source of the company. */
export interface ReadyFilter {
  cutoff: number;
  sources?: string[] | undefined;
}

const COLD_STATUSES: LeadStatus[] = ["ready", "contacted", "replied", "talking"];
const CLOSED_BY_DEFAULT: LeadStatus[] = ["won", "lost", "cold"];
const DISQUALIFIED_STATUSES: LeadStatus[] = ["disqualified", "do_not_contact"];

/** The later of the lead's last status change and its last entry. */
export const lastActivitySql = sql`greatest(${leads.statusAt}, ${leads.lastEntryAt})`.mapWith(
  leads.statusAt,
);

/** Whether a lead on the board has had no status change or entry for more than `days` days at `now`. */
export const probablyColdSql = (days: number, now: Date) => {
  const coldBefore = new Date(now.getTime() - days * DAY_MS).toISOString();
  return sql<boolean>`(${inArray(leads.status, COLD_STATUSES)} and ${lastActivitySql} < ${coldBefore}::timestamptz)`;
};

const READY = "leads.ready";
const CONTACTED = "leads.contacted";
const IN_TALKS = "leads.in_talks";
const OLDER = "leads.older";

const TimedShape = z.tuple([cursorDatetime, z.uuid()]);
const ScoredShape = z.tuple([z.number().int().min(-1).max(100), z.uuid()]);
const InTalksShape = z.tuple([z.number().int().min(0).max(1), cursorDatetime, z.uuid()]);

const escapeLike = (value: string) => value.replace(/[\\%_]/g, (ch) => `\\${ch}`);

function matches(q: string | undefined): SQL | undefined {
  if (!q) return undefined;
  const pattern = `%${escapeLike(q)}%`;
  return sql`(${companies.name} ILIKE ${pattern} ESCAPE '\\' OR ${companies.domain} ILIKE ${pattern} ESCAPE '\\'
    OR EXISTS (SELECT 1 FROM ${leadEntries} e WHERE e.company_id = ${leads.companyId} AND e.text ILIKE ${pattern} ESCAPE '\\'))`;
}

const talking = sql`(${leads.status} = 'talking')::int`;

/** The newest entry with text: its first 280 characters, author and time. */
const latestEntry = sql<LeadCard["latestEntry"]>`(
  select json_build_object(
    'text', left(e.text, 280),
    'author', json_build_object('id', u.id, 'name', u.name),
    'at', to_char(e.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  )
  from ${leadEntries} e
  join ${users} u on u.id = e.user_id
  where e.company_id = ${leads.companyId} and e.text <> ''
  order by e.created_at desc, e.id desc
  limit 1
)`;

/** The services of the lead's latest move to contacted, by name. */
const pitchedNames = sql<string[]>`coalesce((
  select array_agg(lts.service_name order by lts.service_name)
  from ${leadTransitionServices} lts
  where lts.transition_id = (
    select t.id from ${leadTransitions} t
    where t.company_id = ${leads.companyId} and t.to_status = 'contacted'
    order by t.at desc, t.id desc limit 1
  )
), '{}')`;

/** The company's sources, the one that saw it first (ties by name) leading. */
const firstSource = sql<
  string | null
>`(select s.name from ${companySources} cs join ${sources} s on s.id = cs.source_id where cs.company_id = ${leads.companyId} order by cs.first_seen_at, s.name limit 1)`;
const otherSources = sql<number>`greatest((select count(*) from ${companySources} cs where cs.company_id = ${leads.companyId}) - 1, 0)::int`;

/** The lead's latest readiness row per active service. */
const latestRows = sql`(
  select distinct on (r.service_id) r.score, r.disqualified, s.slug, s.name
  from ${readiness} r
  join ${services} s on s.id = r.service_id and s.active
  where r.company_id = ${leads.companyId}
  order by r.service_id, r.created_at desc, r.id desc
) latest`;

/** Per lead, joined laterally: its best score not disqualified (-1 with none) and its card readiness, the best first. */
const fit = new QueryBuilder()
  .select({
    best: sql<number>`coalesce(max(latest.score) filter (where not latest.disqualified), -1)::int`.as(
      "best",
    ),
    readiness: sql<CardReadiness[]>`coalesce(json_agg(json_build_object(
      'service', json_build_object('slug', latest.slug, 'name', latest.name),
      'score', latest.score,
      'disqualified', latest.disqualified
    ) order by latest.disqualified, latest.score desc, latest.slug), '[]'::json)`.as("readiness"),
  })
  .from(latestRows)
  .as("fit");

/** A new lead whose best score reaches the cutoff. */
const readyByScore = (cutoff: number) =>
  sql`(${leads.status} = 'new' and ${fit.best} >= ${cutoff})`;

/** When a lead became Ready: its move to ready, or its first readiness row at or above the cutoff. */
const readySince = (
  cutoff: number,
) => sql`case when ${leads.status} = 'ready' then ${leads.statusAt} else (
  select min(r.created_at) from ${readiness} r
  join ${services} s on s.id = r.service_id and s.active
  where r.company_id = ${leads.companyId} and not r.disqualified and r.score >= ${cutoff}
) end`;

async function selectCards(
  db: DbOrTx,
  now: Date,
  q: { where: SQL | undefined; order: SQL[]; limit?: number; cutoff?: number },
): Promise<LeadCard[]> {
  const { probablyColdDays } = await getLeadSettings(db);
  const query = db
    .select({
      companyId: leads.companyId,
      name: companies.name,
      domain: companies.domain,
      status: leads.status,
      statusAt: leads.statusAt,
      readyAt: sql<
        string | null
      >`${readySince(q.cutoff ?? READY_CUTOFF_DEFAULT)}::timestamptz`.mapWith((v) =>
        v === null ? null : new Date(v),
      ),
      lastActivity: lastActivitySql,
      prospect: sql<boolean>`${isProspect}`,
      probablyCold: probablyColdSql(probablyColdDays, now),
      pitched: pitchedNames,
      latestEntry,
      firstSource,
      otherSources,
      readiness: fit.readiness,
    })
    .from(leads)
    .innerJoin(companies, eq(companies.id, leads.companyId))
    .leftJoinLateral(fit, sql`true`)
    .where(q.where)
    .orderBy(...q.order);
  const rows = await (q.limit === undefined ? query : query.limit(q.limit));
  return rows.map((r) => ({
    companyId: r.companyId,
    name: r.name,
    domain: r.domain,
    status: r.status,
    statusAt: r.statusAt.toISOString(),
    readyAt: r.readyAt?.toISOString() ?? null,
    lastActivityAt: r.lastActivity.toISOString(),
    prospect: r.prospect,
    probablyCold: r.probablyCold,
    pitched: r.pitched,
    latestEntry: r.latestEntry,
    firstSource: r.firstSource,
    otherSources: r.otherSources,
    readiness: r.readiness,
  }));
}

async function page(
  db: DbOrTx,
  query: ListQuery,
  now: Date,
  list: {
    kind: string;
    board: BoardList;
    filter: SQL | undefined;
    after: (cursor: string) => SQL;
    order: SQL[];
    cutoff?: number;
  },
): Promise<LeadCardPage> {
  const cards = await selectCards(db, now, {
    where: and(list.filter, matches(query.q), query.cursor ? list.after(query.cursor) : undefined),
    order: list.order,
    limit: query.limit + 1,
    cutoff: list.cutoff,
  });
  const { items, nextCursor } = takePage(cards, query.limit, list.kind, (card) =>
    boardKeyOf(list.board, card),
  );
  return { items, nextCursor };
}

/** Cards of any status for the given companies, in the order given; unknown ids are left out. */
export async function leadCards(db: DbOrTx, companyIds: string[], now: Date): Promise<LeadCard[]> {
  if (companyIds.length === 0) return [];
  const cards = await selectCards(db, now, {
    where: inArray(leads.companyId, companyIds),
    order: [asc(leads.companyId)],
  });
  const byId = new Map(cards.map((card) => [card.companyId, card]));
  return companyIds.flatMap((id) => byId.get(id) ?? []);
}

const byStatusAt = [desc(leads.statusAt), desc(leads.companyId)];

const afterStatusAt = (kind: string) => (cursor: string) => {
  const [at, id] = decodeCursor(kind, cursor, TimedShape);
  return sql`(${leads.statusAt}, ${leads.companyId}) < (${at}::timestamptz, ${id}::uuid)`;
};

const readyMatches = (f: ReadyFilter): SQL | undefined =>
  f.sources
    ? sql`exists (select 1 from ${companySources} cs where cs.company_id = ${leads.companyId} and ${inArray(sql`cs.source_id`, f.sources)})`
    : undefined;

/** The Ready predicate, as `isReady` in shared states it, narrowed by `sources`. */
const readyWhere = (f: ReadyFilter): SQL | undefined =>
  and(or(eq(leads.status, "ready"), readyByScore(f.cutoff)), readyMatches(f));

const byScore = [desc(fit.best), desc(leads.companyId)];

/** Ready leads, the best score first; `sources` keeps the matching ones. */
export function listReady(
  db: DbOrTx,
  q: ListQuery & ReadyFilter,
  now: Date,
): Promise<LeadCardPage> {
  return page(db, q, now, {
    kind: READY,
    board: "ready",
    filter: readyWhere(q),
    after: (cursor) => {
      const [score, id] = decodeCursor(READY, cursor, ScoredShape);
      return sql`(${fit.best}, ${leads.companyId}) < (${score}::int, ${id}::uuid)`;
    },
    order: byScore,
    cutoff: q.cutoff,
  });
}

/** Every Ready card the board lists for the query, in the board's order. */
export function readyCards(
  db: DbOrTx,
  q: { q?: string } & ReadyFilter,
  now: Date,
): Promise<LeadCard[]> {
  return selectCards(db, now, {
    where: and(readyWhere(q), matches(q.q)),
    order: byScore,
    cutoff: q.cutoff,
  });
}

/** Contacted leads, the newest status change first. */
export function listContacted(db: DbOrTx, q: ListQuery, now: Date): Promise<LeadCardPage> {
  return page(db, q, now, {
    kind: CONTACTED,
    board: "contacted",
    filter: eq(leads.status, "contacted"),
    after: afterStatusAt(CONTACTED),
    order: byStatusAt,
  });
}

/** Talking leads, then replied ones, each the latest activity (status change or entry) first. */
export function listInTalks(db: DbOrTx, q: ListQuery, now: Date): Promise<LeadCardPage> {
  return page(db, q, now, {
    kind: IN_TALKS,
    board: "inTalks",
    filter: inArray(leads.status, ["replied", "talking"]),
    after: (cursor) => {
      const [flag, at, id] = decodeCursor(IN_TALKS, cursor, InTalksShape);
      return sql`(${talking}, ${lastActivitySql}, ${leads.companyId}) < (${flag}::int, ${at}::timestamptz, ${id}::uuid)`;
    },
    order: [desc(talking), desc(lastActivitySql), desc(leads.companyId)],
  });
}

/** A new lead that is not Ready by score. */
const fittingWhere = (cutoff: number) => sql`(${leads.status} = 'new' and ${fit.best} < ${cutoff})`;

/** Closed leads, plus the disqualified or still-fitting new leads asked for, the newest first. */
export function listOlder(
  db: DbOrTx,
  q: ListQuery & { include: OlderInclude[]; cutoff: number },
  now: Date,
): Promise<LeadCardPage> {
  const parts = [inArray(leads.status, CLOSED_BY_DEFAULT)];
  if (q.include.includes("disqualified")) parts.push(inArray(leads.status, DISQUALIFIED_STATUSES));
  if (q.include.includes("fitting")) parts.push(fittingWhere(q.cutoff));
  return page(db, q, now, {
    kind: OLDER,
    board: "older",
    filter: or(...parts),
    after: afterStatusAt(OLDER),
    order: byStatusAt,
    cutoff: q.cutoff,
  });
}

const statusCount = (...statuses: LeadStatus[]) =>
  sql<number>`count(*) filter (where ${inArray(leads.status, statuses)})::int`;

/** The board's counts in one statement; `hidden` counts the matches of `q` that no list shows by default; `cutoff` and `sources` pick the ready counts. */
export async function leadSummary(
  db: DbOrTx,
  q: { q?: string; since?: Date } & ReadyFilter,
  now: Date,
): Promise<LeadSummary> {
  const readyTopped = readyWhere(q) as SQL;
  const sinceFilter = q.since
    ? sql<number>`count(*) filter (where ${readyTopped} and ${readySince(q.cutoff)} > ${q.since.toISOString()}::timestamptz)::int`
    : sql<number>`0`;
  const fitting = fittingWhere(q.cutoff);
  const hidden = q.q
    ? sql<number>`count(*) filter (where ${fitting} or ${inArray(leads.status, DISQUALIFIED_STATUSES)})::int`
    : sql<number>`0`;
  const [row] = await db
    .select({
      ready: sql<number>`count(*) filter (where ${readyTopped})::int`,
      newlyReady: sinceFilter,
      contacted: statusCount("contacted"),
      inTalks: statusCount("replied", "talking"),
      older: statusCount(...CLOSED_BY_DEFAULT),
      fitting: sql<number>`count(*) filter (where ${fitting})::int`,
      disqualified: statusCount(...DISQUALIFIED_STATUSES),
      hidden,
    })
    .from(leads)
    .innerJoin(companies, eq(companies.id, leads.companyId))
    .leftJoinLateral(fit, sql`true`)
    .where(matches(q.q));
  const counts = row as NonNullable<typeof row>;
  return {
    asOf: now.toISOString(),
    ready: counts.ready,
    newlyReady: counts.newlyReady,
    contacted: counts.contacted,
    inTalks: counts.inTalks,
    older: counts.older,
    fitting: counts.fitting,
    disqualified: counts.disqualified,
    hidden: counts.hidden,
  };
}
