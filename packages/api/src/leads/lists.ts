import {
  type BoardList,
  boardKeyOf,
  type LeadCard,
  type LeadCardPage,
  type LeadStatus,
  type LeadSummary,
  type OlderInclude,
} from "@willy/shared";
import { and, asc, desc, eq, inArray, or, type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import {
  companies,
  companySources,
  leadEntries,
  leads,
  leadTransitionServices,
  leadTransitions,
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

/** What narrows the ready leads: ids one of which is a source of the company. */
export interface ReadyFilter {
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

async function selectCards(
  db: DbOrTx,
  now: Date,
  q: { where: SQL | undefined; order: SQL[]; limit?: number },
): Promise<LeadCard[]> {
  const { probablyColdDays } = await getLeadSettings(db);
  const query = db
    .select({
      companyId: leads.companyId,
      name: companies.name,
      domain: companies.domain,
      status: leads.status,
      statusAt: leads.statusAt,
      lastActivity: lastActivitySql,
      prospect: sql<boolean>`${isProspect}`,
      probablyCold: probablyColdSql(probablyColdDays, now),
      pitched: pitchedNames,
      latestEntry,
      firstSource,
      otherSources,
    })
    .from(leads)
    .innerJoin(companies, eq(companies.id, leads.companyId))
    .where(q.where)
    .orderBy(...q.order);
  const rows = await (q.limit === undefined ? query : query.limit(q.limit));
  return rows.map((r) => ({
    companyId: r.companyId,
    name: r.name,
    domain: r.domain,
    status: r.status,
    statusAt: r.statusAt.toISOString(),
    lastActivityAt: r.lastActivity.toISOString(),
    prospect: r.prospect,
    probablyCold: r.probablyCold,
    pitched: r.pitched,
    latestEntry: r.latestEntry,
    firstSource: r.firstSource,
    otherSources: r.otherSources,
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
  },
): Promise<LeadCardPage> {
  const cards = await selectCards(db, now, {
    where: and(list.filter, matches(query.q), query.cursor ? list.after(query.cursor) : undefined),
    order: list.order,
    limit: query.limit + 1,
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

const readyWhere = (f: ReadyFilter): SQL | undefined =>
  and(eq(leads.status, "ready"), readyMatches(f));

/** Ready leads, the newest status change first; `sources` keeps the matching ones. */
export function listReady(
  db: DbOrTx,
  q: ListQuery & ReadyFilter,
  now: Date,
): Promise<LeadCardPage> {
  return page(db, q, now, {
    kind: READY,
    board: "ready",
    filter: readyWhere(q),
    after: afterStatusAt(READY),
    order: byStatusAt,
  });
}

/** Every Ready card the board lists for the query, in the board's order. */
export function readyCards(
  db: DbOrTx,
  q: { q?: string } & ReadyFilter,
  now: Date,
): Promise<LeadCard[]> {
  return selectCards(db, now, { where: and(readyWhere(q), matches(q.q)), order: byStatusAt });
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

/** Closed leads, plus the disqualified or new leads asked for, the newest first. */
export function listOlder(
  db: DbOrTx,
  q: ListQuery & { include: OlderInclude[] },
  now: Date,
): Promise<LeadCardPage> {
  const parts = [inArray(leads.status, CLOSED_BY_DEFAULT)];
  if (q.include.includes("disqualified")) parts.push(inArray(leads.status, DISQUALIFIED_STATUSES));
  if (q.include.includes("fitting")) parts.push(eq(leads.status, "new"));
  return page(db, q, now, {
    kind: OLDER,
    board: "older",
    filter: or(...parts),
    after: afterStatusAt(OLDER),
    order: byStatusAt,
  });
}

const statusCount = (...statuses: LeadStatus[]) =>
  sql<number>`count(*) filter (where ${inArray(leads.status, statuses)})::int`;

/** The board's counts in one statement; `hidden` counts the matches of `q` that no list shows by default; `sources` narrows the ready counts. */
export async function leadSummary(
  db: DbOrTx,
  q: { q?: string; since?: Date } & ReadyFilter,
  now: Date,
): Promise<LeadSummary> {
  const readyTopped = sql`${leads.status} = 'ready' and ${readyMatches(q) ?? sql`true`}`;
  const sinceFilter = q.since
    ? sql<number>`count(*) filter (where ${readyTopped} and ${leads.statusAt} > ${q.since.toISOString()}::timestamptz)::int`
    : sql<number>`0`;
  const hidden = q.q
    ? sql<number>`count(*) filter (where ${leads.status} in ('new', 'disqualified', 'do_not_contact'))::int`
    : sql<number>`0`;
  const [row] = await db
    .select({
      ready: sql<number>`count(*) filter (where ${readyTopped})::int`,
      newlyReady: sinceFilter,
      contacted: statusCount("contacted"),
      inTalks: statusCount("replied", "talking"),
      older: statusCount(...CLOSED_BY_DEFAULT),
      fitting: statusCount("new"),
      disqualified: statusCount(...DISQUALIFIED_STATUSES),
      hidden,
    })
    .from(leads)
    .innerJoin(companies, eq(companies.id, leads.companyId))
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
