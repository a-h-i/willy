import { createLogger } from "@willy/shared/log";
import { loadConfig } from "../config";
import { createDb } from "../db/client";
import {
  type FlowCounts,
  REFRESH_FLOWS,
  type RefreshFlow,
  type RefreshOptions,
  refreshProspects,
} from "../leads/refresh-prospects";
import { startRefreshPublisher } from "../live/nats";

const USAGE = [
  "usage: bun run prospects:refresh -- [--signals] [--facts] [--fits [--version <v>]] [--runs] [--contacts]",
  "                                    [--research] [--all] [--limit <n>] [--dry-run]",
  "  at least one flow flag; --version needs --fits; --limit caps companies per flow (default 200)",
].join("\n");

const DEFAULT_LIMIT = 200;
const FLOW_FLAGS = new Map<string, RefreshFlow>(REFRESH_FLOWS.map((f) => [`--${f}`, f]));

/** The value after a flag: present, not empty and not another flag. */
function flagValue(args: string[], i: number): string | null {
  const value = args[i + 1];
  return value === undefined || value === "" || value.startsWith("--") ? null : value;
}

/** The refresh options the arguments ask for; null for a usage error. */
export function refreshArgs(argv: string[]): RefreshOptions | null {
  const args = argv.filter((arg) => arg !== "--");
  const flows = new Set<RefreshFlow>();
  let version: string | undefined;
  let limit: number | undefined;
  let dryRun = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    const flow = FLOW_FLAGS.get(arg);
    if (flow) flows.add(flow);
    else if (arg === "--all") for (const f of REFRESH_FLOWS) flows.add(f);
    else if (arg === "--dry-run") dryRun = true;
    else if (arg === "--version" || arg === "--limit") {
      const value = flagValue(args, i++);
      if (value === null) return null;
      if (arg === "--version") {
        if (version !== undefined) return null;
        version = value;
      } else {
        if (limit !== undefined || !/^[1-9]\d*$/.test(value)) return null;
        limit = Number(value);
      }
    } else return null;
  }
  if (flows.size === 0) return null;
  if (version !== undefined && !flows.has("fits")) return null;
  return {
    flows: REFRESH_FLOWS.filter((f) => flows.has(f)),
    ...(version === undefined ? {} : { version }),
    limit: limit ?? DEFAULT_LIMIT,
    dryRun,
  };
}

/** One line per flow with its counts, and one for research asked for while it is off. */
export function summaryLines(
  out: Partial<Record<RefreshFlow, FlowCounts>>,
  dryRun: boolean,
  flows: RefreshFlow[] = [],
): string[] {
  const off =
    flows.includes("research") && out.research === undefined
      ? ["research: off, no research model is set"]
      : [];
  const lines = Object.entries(out).map(([flow, c]) => {
    const queued = dryRun ? `${c.queued} would be queued` : `${c.queued} queued`;
    const deferred = c.deferred > 0 ? `, ${c.deferred} deferred` : "";
    const failed = c.failed > 0 ? `, ${c.failed} failed` : "";
    return `${flow}: ${queued}, ${c.alreadyQueued} already queued${deferred}, ${c.skipped} skipped${failed}`;
  });
  return [...off, ...lines];
}

if (import.meta.main) {
  const args = refreshArgs(process.argv.slice(2));
  if (!args) {
    console.error(USAGE);
    process.exit(2);
  }
  const config = loadConfig();
  const logger = createLogger({
    service: "willy-api",
    level: config.logLevel,
    pretty: config.logPretty,
  });
  const db = createDb(config.databaseUrl);
  const live = args.dryRun
    ? null
    : startRefreshPublisher(config.nats, logger, "willy-prospects-refresh");
  await live?.ready(5_000);
  const out = await refreshProspects(db, new Date(), args, logger);
  for (const [flow, counts] of Object.entries(out)) {
    logger.info({ flow, ...counts, limit: args.limit, dryRun: args.dryRun }, "prospects refreshed");
  }
  for (const line of summaryLines(out, args.dryRun, args.flows)) console.log(line);
  await live?.drain();
  const failed = Object.values(out).some((c) => c.failed > 0);
  process.exit(failed ? 1 : 0);
}
