import { loadConfig } from "../config";
import { mintConsumerCreds } from "../live/jwt";

const DEFAULT_DAYS = 365;
const MAX_DAYS = 3650;

/** The `--days` value of `args`, the default without arguments, or null unless `args` is exactly `--days <1..3650>`. */
export function daysOf(args: string[]): number | null {
  if (args.length === 0) return DEFAULT_DAYS;
  const [flag, value = ""] = args;
  if (args.length !== 2 || flag !== "--days" || !/^\d+$/.test(value)) return null;
  const days = Number(value);
  return days >= 1 && days <= MAX_DAYS ? days : null;
}

if (import.meta.main) {
  const days = daysOf(process.argv.slice(2).filter((arg) => arg !== "--"));
  if (days === null) {
    console.error(`usage: bun run nats:consumer-creds -- [--days 1..${MAX_DAYS}]`);
    process.exit(1);
  }
  const { nats } = loadConfig();
  if (!nats) {
    console.error(
      "NATS is not configured: set WILLY_NATS_URL, WILLY_NATS_WS_URL, WILLY_NATS_SIGNING_SEED and WILLY_NATS_ACCOUNT",
    );
    process.exit(1);
  }
  process.stdout.write(
    await mintConsumerCreds(nats.signingSeed, nats.account, { days, now: new Date() }),
  );
  process.exit(0);
}
