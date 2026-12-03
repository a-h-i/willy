import {
  type Attachment,
  type AttachmentPage,
  type Entry,
  type LogItem,
  type LogPage,
  presentAttachment,
  type Transition,
} from "@willy/shared";
import { and, desc, eq, isNotNull, isNull, type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import { attachments } from "../db/schema";
import type { DbOrTx } from "../jobs/queue";
import { LeadNotFoundError } from "../leads/errors";
import { cursorDatetime, decodeCursor, takePage } from "../pagination";
import { toAttachment } from "./write";

const LOG = "lead.log";
const ATTACHMENTS = "lead.attachments";
const KeyShape = z.tuple([cursorDatetime, z.uuid()]);

const iso = (column: SQL) =>
  sql`to_char(${column} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

/** `(at, id) < cursor` for the named columns; true on the first page. */
function before(kind: string, cursor: string | undefined, at: SQL, id: SQL): SQL {
  if (!cursor) return sql`true`;
  const [cursorAt, cursorId] = decodeCursor(kind, cursor, KeyShape);
  return sql`(${at}, ${id}) < (${cursorAt}::timestamptz, ${cursorId}::uuid)`;
}

/** The lead's entry count; throws when the company has no lead row. */
async function countEntries(db: DbOrTx, companyId: string): Promise<number> {
  const [row] = await db.execute<{ n: number }>(sql`
    select (select count(*)::int from lead_entries where company_id = ${companyId}) as n
    from leads where company_id = ${companyId}
  `);
  if (!row) throw new LeadNotFoundError(companyId);
  return row.n;
}

type RawAttachment = Omit<Attachment, "preview" | "inline">;
type LogRow =
  | {
      kind: "entry";
      id: string;
      at: string;
      entry: Omit<Entry, "attachments"> & { attachments: RawAttachment[] };
    }
  | { kind: "status"; id: string; at: string; transition: Transition };

const presented = (raw: RawAttachment): Attachment => {
  const { preview, inline } = presentAttachment(raw.contentType);
  return { ...raw, preview, inline };
};

/** The log rows of the `page` CTE (kind, id, at), each with its entry or transition, newest first. */
async function logRows(db: DbOrTx, pageCte: SQL): Promise<LogRow[]> {
  const rows = await db.execute<LogRow>(sql`
    with page as (${pageCte})
    select p.kind, p.id, ${iso(sql`p.at`)} as at,
      (select json_build_object(
          'id', e.id,
          'text', e.text,
          'author', json_build_object('id', u.id, 'name', u.name),
          'createdAt', ${iso(sql`e.created_at`)},
          'attachments', coalesce(
            (select json_agg(json_build_object(
                'id', a.id,
                'entryId', a.entry_id,
                'filename', a.filename,
                'contentType', a.content_type,
                'size', a.size_bytes,
                'createdAt', ${iso(sql`a.created_at`)}
              ) order by a.created_at, a.id)
             from attachments a
             where a.entry_id = e.id and a.deleted_at is null),
            '[]'::json))
       from lead_entries e
       join users u on u.id = e.user_id
       where p.kind = 'entry' and e.id = p.id) as entry,
      (select json_build_object(
          'id', t.id,
          'from', t.from_status,
          'to', t.to_status,
          'actor', t.actor,
          'reason', t.reason,
          'verdict', t.verdict,
          'reset', t.reset,
          'services', coalesce(
            (select json_agg(json_build_object('slug', s.slug, 'name', lts.service_name) order by lts.service_name)
             from lead_transition_services lts
             left join services s on s.id = lts.service_id
             where lts.transition_id = t.id),
            '[]'::json),
          'at', ${iso(sql`t.at`)},
          'by', case when u.id is null then null else json_build_object('id', u.id, 'name', u.name) end)
       from lead_transitions t
       left join users u on u.id = t.user_id
       where p.kind = 'status' and t.id = p.id) as transition
    from page p
    order by p.at desc, p.id desc
  `);
  return [...rows];
}

const toLogItem = (r: LogRow): LogItem =>
  r.kind === "entry"
    ? {
        kind: "entry",
        at: r.at,
        entry: { ...r.entry, attachments: r.entry.attachments.map(presented) },
      }
    : { kind: "status", at: r.at, transition: r.transition };

/** A lead's entries and status rows in one list, newest first, each entry with its author and attached files, each status row with its services and the user who made it. */
export async function listLog(
  db: DbOrTx,
  companyId: string,
  q: { cursor?: string; limit: number },
): Promise<LogPage> {
  const afterEntry = before(LOG, q.cursor, sql`e.created_at`, sql`e.id`);
  const afterStatus = before(LOG, q.cursor, sql`t.at`, sql`t.id`);
  const entryCount = await countEntries(db, companyId);
  const rows = await logRows(
    db,
    sql`
      (select 'entry' as kind, e.id, e.created_at as at
       from lead_entries e
       where e.company_id = ${companyId} and ${afterEntry}
       order by e.created_at desc, e.id desc
       limit ${q.limit + 1})
      union all
      (select 'status' as kind, t.id, t.at
       from lead_transitions t
       where t.company_id = ${companyId} and ${afterStatus}
       order by t.at desc, t.id desc
       limit ${q.limit + 1})
      order by at desc, id desc
      limit ${q.limit + 1}
    `,
  );
  const { items, nextCursor } = takePage(rows, q.limit, LOG, (r) => [r.at, r.id]);
  return { items: items.map(toLogItem), nextCursor, entryCount };
}

/** The lead's entries and status rows with the given ids, newest first, and its entry count; ids it does not have are left out. */
export async function logItemsByIds(
  db: DbOrTx,
  companyId: string,
  ids: string[],
): Promise<{ items: LogItem[]; entryCount: number }> {
  const entryCount = await countEntries(db, companyId);
  if (ids.length === 0) return { items: [], entryCount };
  const idList = sql.join(
    ids.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  const rows = await logRows(
    db,
    sql`
      select 'entry' as kind, e.id, e.created_at as at
      from lead_entries e
      where e.company_id = ${companyId} and e.id in (${idList})
      union all
      select 'status' as kind, t.id, t.at
      from lead_transitions t
      where t.company_id = ${companyId} and t.id in (${idList})
    `,
  );
  return { items: rows.map(toLogItem), entryCount };
}

const attached = (companyId: string) =>
  and(
    eq(attachments.companyId, companyId),
    isNotNull(attachments.entryId),
    isNull(attachments.deletedAt),
  );

/** A lead's attached files, newest first, with their total. */
export async function listAttachments(
  db: DbOrTx,
  companyId: string,
  q: { cursor?: string; limit: number },
): Promise<AttachmentPage> {
  const after = before(
    ATTACHMENTS,
    q.cursor,
    sql`${attachments.createdAt}`,
    sql`${attachments.id}`,
  );
  const [lead] = await db.execute<{ total: number }>(sql`
    select (select count(*)::int from attachments
            where company_id = ${companyId} and entry_id is not null and deleted_at is null) as total
    from leads where company_id = ${companyId}
  `);
  if (!lead) throw new LeadNotFoundError(companyId);
  const rows = await db
    .select()
    .from(attachments)
    .where(and(attached(companyId), after))
    .orderBy(desc(attachments.createdAt), desc(attachments.id))
    .limit(q.limit + 1);
  const { items, nextCursor } = takePage(rows, q.limit, ATTACHMENTS, (r) => [
    r.createdAt.toISOString(),
    r.id,
  ]);
  return { items: items.map(toAttachment), nextCursor, total: lead.total };
}

/** An attached file's object key, name and declared type; null for any other row. */
export async function findAttached(
  db: DbOrTx,
  id: string,
): Promise<{ objectKey: string; filename: string; contentType: string } | null> {
  const [row] = await db
    .select({
      objectKey: attachments.objectKey,
      filename: attachments.filename,
      contentType: attachments.contentType,
    })
    .from(attachments)
    .where(
      and(eq(attachments.id, id), isNotNull(attachments.entryId), isNull(attachments.deletedAt)),
    );
  return row ?? null;
}

const FALLBACK_SAFE = /^[\x20-\x7e]$/;
const NOT_ATTR_CHAR = /[^A-Za-z0-9!#$&+\-.^_`|~]/gu;

/** A `Content-Disposition` value: an ASCII-only quoted name plus the full name as RFC 8187 `filename*`. */
export function contentDisposition(filename: string, inline: boolean): string {
  const fallback = [...filename]
    .map((ch) => (FALLBACK_SAFE.test(ch) && !`"\\/`.includes(ch) ? ch : "_"))
    .join("");
  const encoded = filename
    .toWellFormed()
    .replace(NOT_ATTR_CHAR, (ch) =>
      [...new TextEncoder().encode(ch)]
        .map((byte) => `%${byte.toString(16).toUpperCase().padStart(2, "0")}`)
        .join(""),
    );
  return `${inline ? "inline" : "attachment"}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}
