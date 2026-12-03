import { createLogger } from "@willy/shared/log";
import { loadConfig } from "../config";
import { createDb } from "../db/client";
import { backfillRuns, countUnstarted } from "../flows/backfill";
import { startRefreshPublisher } from "../live/nats";
import { refitOldPromptFits } from "../qualify/refit";

const USAGE = [
  "usage: bun run m6:backfill -- runs --limit <n>",
  "       bun run m6:backfill -- fits --version <prompt version> [--limit <n>]",
].join("\n");

const DEFAULT_FITS_LIMIT = 200;

export type BackfillArgs =
  | { command: "runs"; limit: number }
  | { command: "fits"; version: string; limit: number };

/** A positive whole number, else null. */
function positive(raw: string | undefined): number | null {
  return raw !== undefined && /^[1-9]\d*$/.test(raw) ? Number(raw) : null;
}

/** The `--name value` options when each is allowed and given once with a value; null otherwise. */
function options(args: string[], allowed: string[]): Map<string, string> | null {
  const out = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const name = args[i] ?? "";
    const value = args[i + 1];
    if (!allowed.includes(name) || out.has(name)) return null;
    if (value === undefined || value === "" || value.startsWith("--")) return null;
    out.set(name, value);
  }
  return out;
}

/** The `runs --limit <n>` or `fits --version <v> [--limit <n>]` arguments; null for anything else. */
export function backfillArgs(argv: string[]): BackfillArgs | null {
  const [command, ...rest] = argv.filter((arg) => arg !== "--");
  if (command === "runs") {
    const opts = options(rest, ["--limit"]);
    const limit = positive(opts?.get("--limit"));
    return limit === null ? null : { command, limit };
  }
  if (command === "fits") {
    const opts = options(rest, ["--version", "--limit"]);
    const version = opts?.get("--version");
    if (!opts || version === undefined) return null;
    const limit = opts.has("--limit") ? positive(opts.get("--limit")) : DEFAULT_FITS_LIMIT;
    if (limit === null) return null;
    return { command, version, limit };
  }
  return null;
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
  const live = startRefreshPublisher(config.nats, logger, "willy-m6-backfill");
  await live.ready(5_000);
  if (args.command === "fits") {
    const created = await refitOldPromptFits(db, args.version, new Date(), args.limit);
    logger.info({ created, version: args.version, limit: args.limit }, "fits queued for refit");
    await live.drain();
    process.exit(0);
  }
  const eligible = await countUnstarted(db);
  logger.info(
    { eligible, limit: args.limit, maxCredits: Math.min(args.limit, eligible) },
    "backfilling facts runs, 1 Tavily credit each",
  );
  const outcome = await backfillRuns(db, new Date(), args.limit, logger);
  logger.info({ ...outcome, limit: args.limit }, "facts runs backfilled");
  await live.drain();
  process.exit(outcome.failed > 0 ? 1 : 0);
}
