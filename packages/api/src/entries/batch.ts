import type { Entry } from "@willy/shared";
import { and, asc, desc, eq, inArray, isNull } from "drizzle-orm";
import { anyId } from "../db/any-id";
import { attachments, leadEntries, users } from "../db/schema";
import { groupBy } from "../group-by";
import type { DbOrTx } from "../jobs/queue";
import { toAttachment } from "./write";

/** Each lead's entries, newest first, with their author and attached files, in 2 statements; leads without entries are absent. */
export async function entriesOf(db: DbOrTx, ids: string[]): Promise<Map<string, Entry[]>> {
  const out = new Map<string, Entry[]>();
  if (ids.length === 0) return out;
  const ofLeads = db
    .select({ id: leadEntries.id })
    .from(leadEntries)
    .where(anyId(leadEntries.companyId, ids));
  const [rows, files] = await Promise.all([
    db
      .select({ entry: leadEntries, author: { id: users.id, name: users.name } })
      .from(leadEntries)
      .innerJoin(users, eq(users.id, leadEntries.userId))
      .where(anyId(leadEntries.companyId, ids))
      .orderBy(desc(leadEntries.createdAt), desc(leadEntries.id)),
    db
      .select()
      .from(attachments)
      .where(and(inArray(attachments.entryId, ofLeads), isNull(attachments.deletedAt)))
      .orderBy(asc(attachments.createdAt), asc(attachments.id)),
  ]);
  const filesOf = groupBy(files, (f) => f.entryId ?? "");
  for (const { entry, author } of rows) {
    const list = out.get(entry.companyId) ?? [];
    list.push({
      id: entry.id,
      text: entry.text,
      author,
      createdAt: entry.createdAt.toISOString(),
      attachments: (filesOf.get(entry.id) ?? []).map(toAttachment),
    });
    out.set(entry.companyId, list);
  }
  return out;
}
