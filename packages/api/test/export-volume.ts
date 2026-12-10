import type { ContactRole, ContactUrl, DraftChannels } from "@willy/shared";
import { type SQL, sql } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { contacts, drafts, leadEntries, users } from "../src/db/schema";
import { seedContacts, seedService, textOf } from "./mcp-helpers";

const SEED_NOW = new Date("2026-12-03T09:00:00.000Z");
const ROLES: ContactRole[][] = [["founder"], ["technical"], ["founder"], ["technical"]];

const channelsOf = (label: string): DraftChannels => ({
  email: { subject: `${label}: a short subject line`, body: textOf(`${label} body. `, 2_000) },
  linkedinNote: "",
  linkedinFollowup: "",
});

const urlsOf = (i: number): ContactUrl[] =>
  ["linkedin.example/in", "github.example"].map((host) => ({
    url: `https://${host}/person-${i}`,
    sources: [
      { source: "leader_signal", ref: "leader:willy loman", seenAt: SEED_NOW.toISOString() },
    ],
    verified: false,
  }));

/** Seeds the first company with the full shape of an ordinary lead through the shared helpers. */
async function seedTemplate(db: Db, companyId: string, author: string) {
  const people = await seedContacts(db, companyId, ROLES);
  for (const [i, person] of people.entries()) {
    await db
      .update(contacts)
      .set({ urls: urlsOf(i) })
      .where(sql`${contacts.id} = ${person.id}`);
  }
  const rows: (typeof drafts.$inferInsert)[] = [];
  for (let s = 0; s < 5; s++) {
    const serviceId = await seedService(db, `vol-${s + 1}`);
    if (s >= 3) continue;
    for (const role of ["founder", "technical"] as ContactRole[]) {
      rows.push({
        companyId,
        roleKind: role,
        serviceId,
        contactId: people.find((p) => p.roleKinds.includes(role))?.id as string,
        authorId: author,
        via: "web",
        channels: channelsOf(`vol-${s + 1} ${role}`),
        createdAt: SEED_NOW,
      });
    }
  }
  await db.insert(drafts).values(rows);
  await db.insert(leadEntries).values(
    ["Called Howard.", "Sent the samples."].map((text, i) => ({
      companyId,
      userId: author,
      text,
      createdAt: new Date(SEED_NOW.getTime() - i * 60_000),
    })),
  );
}

/** Copies the template's rows of the table to every other volume company in one statement; `set` overrides columns. */
async function cloneRows(db: Db, table: string, template: string, set: Record<string, SQL> = {}) {
  const columns = await db.execute<{ column_name: string }>(sql`
    SELECT column_name FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = ${table}
      AND is_generated = 'NEVER' AND is_identity = 'NO' AND column_name <> 'id'
    ORDER BY ordinal_position`);
  const names = columns.map((c) => c.column_name);
  const values = names.map(
    (name) => set[name] ?? (name === "company_id" ? sql`c.id` : sql.raw(`s.${name}`)),
  );
  await db.execute(sql`
    INSERT INTO ${sql.raw(table)} (${sql.raw(names.join(", "))})
    SELECT ${sql.join(values, sql`, `)}
    FROM ${sql.raw(table)} s
    JOIN companies c ON c.domain LIKE 'vol-%' AND c.id <> ${template}
    WHERE s.company_id = ${template}`);
}

/** `count` Ready leads, each of the shape of `seedOrdinaryLead` plus contact URLs and entries, inserted set-based. */
export async function seedExportVolume(db: Db, count: number): Promise<void> {
  const [author] = await db.select({ id: users.id }).from(users).limit(1);
  if (!author) throw new Error("seed a user first");
  await db.execute(sql`
    INSERT INTO companies (domain, name)
    SELECT 'vol-' || lpad(i::text, 5, '0') || '.example', 'Volume Co ' || i
    FROM generate_series(1, ${count}) AS i`);
  const [template] = await db.execute<{ id: string; domain: string }>(
    sql`SELECT id, domain FROM companies WHERE domain = 'vol-00001.example'`,
  );
  if (!template) throw new Error("template company missing");
  await seedTemplate(db, template.id, author.id);
  await db.execute(sql`
    INSERT INTO leads (company_id, status, status_at)
    SELECT c.id, 'ready', ${SEED_NOW.toISOString()}::timestamptz
    FROM companies c WHERE c.domain LIKE 'vol-%'`);
  for (const table of ["contacts", "lead_entries"]) await cloneRows(db, table, template.id);
  await cloneRows(db, "drafts", template.id, {
    contact_id: sql`(SELECT nc.id FROM contacts nc JOIN contacts tc ON tc.id = s.contact_id
      WHERE nc.company_id = c.id AND nc.name_key = tc.name_key)`,
  });
}
