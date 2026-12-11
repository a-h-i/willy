import { loadConfig } from "../config";
import { mintConsumerCreds } from "../live/jwt";

const DEFAULT_DAYS = 365;
const MAX_DAYS = 3650;
const NAME = /^[a-z0-9_-]{1,40}$/;

/** The CLI's options. */
export interface ConsumerOptions {
  days: number;
  name?: string;
}

/** The options in `args`, each of `--days <1..3650>` and `--name <label>` at most once; null for anything else. */
export function optionsOf(args: string[]): ConsumerOptions | null {
  const options: ConsumerOptions = { days: DEFAULT_DAYS };
  const seen = new Set<string>();
  for (let i = 0; i < args.length; i += 2) {
    const [flag = "", value] = [args[i], args[i + 1]];
    if (value === undefined || seen.has(flag)) return null;
    seen.add(flag);
    if (flag === "--days") {
      const days = Number(value);
      if (!/^\d+$/.test(value) || days < 1 || days > MAX_DAYS) return null;
      options.days = days;
    } else if (flag === "--name") {
      if (!NAME.test(value)) return null;
      options.name = value;
    } else {
      return null;
    }
  }
  return options;
}

if (import.meta.main) {
  const options = optionsOf(process.argv.slice(2).filter((arg) => arg !== "--"));
  if (options === null) {
    console.error(
      `usage: bun run nats:consumer-creds -- [--days 1..${MAX_DAYS}] [--name <1 to 40 of a-z 0-9 _ ->]`,
    );
    process.exit(1);
  }
  const { nats } = loadConfig();
  if (!nats) {
    console.error(
      "NATS is not configured: set WILLY_NATS_URL, WILLY_NATS_WS_URL, WILLY_NATS_SIGNING_SEED and WILLY_NATS_ACCOUNT",
    );
    process.exit(1);
  }
  const minted = await mintConsumerCreds(nats.signingSeed, nats.account, {
    ...options,
    now: new Date(),
  });
  process.stdout.write(minted.creds);
  console.error(
    `consumer ${minted.name} ${minted.publicKey} expires ${minted.expiresAt.toISOString()}`,
  );
  process.exit(0);
}
