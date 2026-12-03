import type { ContactRole, ContactUrl, DraftChannels, PageKind } from "@willy/shared";
import { type SQL, sql } from "drizzle-orm";
import type { Db } from "../src/db/client";
import {
  companyIndustries,
  companyPages,
  contacts,
  drafts,
  industryAnchors,
  leadEntries,
  ruleResults,
  users,
} from "../src/db/schema";
import {
  type SeedSignal,
  seedContacts,
  seedFit,
  seedService,
  seedSignals,
  textOf,
} from "./mcp-helpers";

const SEED_NOW = new Date("2026-12-03T09:00:00.000Z");
const PAGE_KINDS: PageKind[] = ["home", "about", "team", "careers", "security"];
const ROLES: ContactRole[][] = [["founder"], ["technical"], ["founder"], ["technical"]];

const factSources = (domain: string) => [`https://${domain}/about`, "https://registry.example/"];

/** The template lead's 47 signals: 5 pages, 5 posts, 30 tech, 3 facts, 2 leaders and 2 job posts. */
function signalsOf(domain: string): SeedSignal[] {
  const pages = PAGE_KINDS.map(
    (kind, i): SeedSignal => ({
      step: "pages",
      signal: {
        type: "page",
        url: `https://${domain}/page-${i}`,
        value: { kind, title: `Page ${i}` },
      },
    }),
  );
  const posts = Array.from(
    { length: 5 },
    (_, i): SeedSignal => ({
      step: "posts",
      signal: {
        type: "post",
        url: `https://blog.${domain}/post-${i}`,
        value: { platform: "blog", title: `Post ${i}`, role: "founder" },
        evidence: textOf(`Post ${i} text. `, 500),
      },
    }),
  );
  const tech = Array.from(
    { length: 30 },
    (_, i): SeedSignal => ({
      step: "http",
      signal: {
        type: "tech",
        url: `https://${domain}/`,
        value: { name: `Tech ${i}` },
        evidence: `tech ${i} seen in a script tag`,
      },
    }),
  );
  const sources = factSources(domain);
  const facts: SeedSignal[] = [
    {
      step: "facts",
      signal: {
        type: "team_size",
        url: sources[0] as string,
        value: { count: 40, provider: "site", sources },
      },
    },
    {
      step: "facts",
      signal: {
        type: "headquarters",
        url: sources[0] as string,
        value: { country: "US", city: "Brooklyn", provider: "site", sources },
      },
    },
    {
      step: "facts",
      signal: {
        type: "founded",
        url: sources[0] as string,
        value: { year: 1949, provider: "site", sources },
      },
    },
    ...["Willy Loman", "Charley Weller"].map(
      (name, i): SeedSignal => ({
        step: "facts",
        signal: {
          type: "leader",
          url: sources[0] as string,
          value: { name, role: i === 0 ? "founder" : "cto", provider: "site", sources },
        },
      }),
    ),
  ];
  const jobs = ["Platform engineer", "Security engineer"].map(
    (title, i): SeedSignal => ({
      step: "jobs",
      signal: {
        type: "job_post",
        url: `https://jobs.example/${domain}/${i}`,
        value: { board: "greenhouse", title, keywords: ["kubernetes", "terraform", `skill ${i}`] },
      },
    }),
  );
  return [...pages, ...posts, ...tech, ...facts, ...jobs];
}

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
async function seedTemplate(db: Db, companyId: string, domain: string, author: string) {
  await seedSignals(db, companyId, signalsOf(domain));
  await db.insert(companyPages).values(
    PAGE_KINDS.map((kind, i) => ({
      companyId,
      url: `https://${domain}/page-${i}`,
      kind,
      text: textOf(`Page ${i} text. `, 2_000),
    })),
  );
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
    if (s >= 3) {
      await db.insert(ruleResults).values({
        companyId,
        serviceId,
        score: 10,
        passed: false,
        disqualified: false,
        matches: [],
        rulesUpdatedAt: SEED_NOW,
        evaluatedAt: SEED_NOW,
      });
      continue;
    }
    const cited = [0, 1, 2].map((c) => `tech:tech ${s * 3 + c}`);
    const fit = await seedFit(db, companyId, serviceId, 85 - s, cited);
    for (const role of ["founder", "technical"] as ContactRole[]) {
      rows.push({
        companyId,
        roleKind: role,
        serviceId,
        contactId: people.find((p) => p.roleKinds.includes(role))?.id as string,
        fitId: fit.id,
        fitSeq: fit.seq,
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
  const [anchor] = await db
    .insert(industryAnchors)
    .values({
      key: "sales",
      label: "Sales",
      description: "Selling goods",
      createdAt: SEED_NOW,
      updatedAt: SEED_NOW,
    })
    .returning({ id: industryAnchors.id });
  await db
    .insert(companyIndustries)
    .values({ companyId, anchorId: anchor?.id as string, score: 0.8 });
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

/** `count` Ready leads, each of the shape of `seedOrdinaryLead` plus facts, leaders, job posts, contact URLs, entries and an industry tag, inserted set-based. */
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
  await seedTemplate(db, template.id, template.domain, author.id);
  await db.execute(sql`
    INSERT INTO leads (company_id, status, status_at, score, top_service_id)
    SELECT c.id, 'ready', ${SEED_NOW.toISOString()}::timestamptz, 40 + (row_number() OVER (ORDER BY c.domain)) % 60,
      (SELECT id FROM services WHERE slug = 'vol-1')
    FROM companies c WHERE c.domain LIKE 'vol-%'`);
  for (const table of [
    "signals",
    "company_pages",
    "contacts",
    "rule_results",
    "fits",
    "lead_entries",
    "company_industries",
  ]) {
    await cloneRows(db, table, template.id);
  }
  const fitOf = (column: string) => sql`(SELECT nf.${sql.raw(column)} FROM fits nf
    JOIN fits tf ON tf.id = s.fit_id
    WHERE nf.company_id = c.id AND nf.service_id = tf.service_id AND nf.superseded_at IS NULL)`;
  await cloneRows(db, "drafts", template.id, {
    contact_id: sql`(SELECT nc.id FROM contacts nc JOIN contacts tc ON tc.id = s.contact_id
      WHERE nc.company_id = c.id AND nc.name_key = tc.name_key)`,
    fit_id: fitOf("id"),
    fit_seq: fitOf("seq"),
  });
}
