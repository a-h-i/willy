import { createLogger } from "@willy/shared/log";
import { loadConfig } from "../config";
import { createDb } from "../db/client";
import { backfillRuns, countUnstarted } from "../flows/backfill";

const USAGE = "usage: bun run m6:backfill -- runs --limit <n>";

/** The `runs --limit <n>` arguments with a positive whole limit; null for anything else. */
export function backfillArgs(argv: string[]): { limit: number } | null {
  const args = argv.filter((arg) => arg !== "--");
  if (args.length !== 3 || args[0] !== "runs" || args[1] !== "--limit") return null;
  const raw = args[2] ?? "";
  if (!/^[1-9]\d*$/.test(raw)) return null;
  return { limit: Number(raw) };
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
  const eligible = await countUnstarted(db);
  logger.info(
    { eligible, limit: args.limit, maxCredits: Math.min(args.limit, eligible) },
    "backfilling facts runs, 1 Tavily credit each",
  );
  const outcome = await backfillRuns(db, new Date(), args.limit, logger);
  logger.info({ ...outcome, limit: args.limit }, "facts runs backfilled");
  process.exit(outcome.failed > 0 ? 1 : 0);
}
