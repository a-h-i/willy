import { createLogger } from "@willy/shared/log";
import { and, asc, eq, sql } from "drizzle-orm";
import { lockCompany } from "../companies/lock";
import { loadConfig } from "../config";
import { mergeContacts } from "../contacts/merge";
import type { Db } from "../db/client";
import { createDb } from "../db/client";
import { companies, contacts, signals } from "../db/schema";
import { startRefreshPublisher } from "../live/nats";

const USAGE = "usage: bun run contacts:backfill [-- --limit <n>]";

/** True for a company with a `leader` fact and no contact. */
const waiting = and(
  sql`EXISTS (SELECT 1 FROM ${signals} WHERE ${signals.companyId} = ${companies.id}
    AND ${signals.step} = 'facts' AND ${signals.type} = 'leader')`,
  sql`NOT EXISTS (SELECT 1 FROM ${contacts} WHERE ${contacts.companyId} = ${companies.id})`,
);

/** Merges contacts for up to `limit` companies with leader facts and no contacts, in domain order, one transaction each. */
export async function backfillContacts(
  db: Db,
  now: Date,
  opts: { limit?: number } = {},
): Promise<{ companies: number; created: number; skipped: number }> {
  const query = db
    .select({ id: companies.id })
    .from(companies)
    .where(waiting)
    .orderBy(asc(companies.domain));
  const candidates = opts.limit === undefined ? await query : await query.limit(opts.limit);
  let done = 0;
  let created = 0;
  let skipped = 0;
  for (const { id } of candidates) {
    const merged = await db.transaction(async (tx) => {
      if (!(await lockCompany(tx, id))) return null;
      const [still] = await tx
        .select({ id: companies.id })
        .from(companies)
        .where(and(eq(companies.id, id), waiting));
      return still ? mergeContacts(tx, id, now) : null;
    });
    if (!merged) continue;
    done += 1;
    created += merged.created;
    skipped += merged.skipped;
  }
  return { companies: done, created, skipped };
}

/** `--limit <n>` when given once with a positive whole number, `{}` without it, null for anything else. */
export function backfillArgs(argv: string[]): { limit?: number } | null {
  const args = argv.filter((arg) => arg !== "--");
  if (args.length === 0) return {};
  const [name, value] = args;
  if (args.length !== 2 || name !== "--limit" || !value || !/^[1-9]\d*$/.test(value)) return null;
  return { limit: Number(value) };
}

if (import.meta.main) {
  const args = backfillArgs(process.argv.slice(2));
  if (!args) {
    console.error(USAGE);
    process.exit(1);
  }
  const config = loadConfig();
  const logger = createLogger({
    service: "willy-api",
    level: config.logLevel,
    pretty: config.logPretty,
  });
  const db = createDb(config.databaseUrl);
  const live = startRefreshPublisher(config.nats, logger, "willy-contacts-backfill");
  await live.ready(5_000);
  const outcome = await backfillContacts(db, new Date(), args);
  logger.info(outcome, "contacts backfilled");
  console.log(
    `${outcome.companies} companies, ${outcome.created} contacts created, ${outcome.skipped} leaders without a URL skipped`,
  );
  await live.drain();
  process.exit(0);
}
