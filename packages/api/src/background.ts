import type { NatsConnection } from "@nats-io/transport-node";
import { createLogger } from "@willy/shared/log";
import { loadConfig } from "./config";
import { createDb } from "./db/client";
import { startBackgroundLoop } from "./live/background/loop";
import { mintServiceCreds } from "./live/jwt";
import { connectNats } from "./live/nats";

const NAME = "willy-background";
const DRAIN_TIMEOUT_MS = 5_000;

const config = loadConfig();
const logger = createLogger({ service: NAME, level: config.logLevel, pretty: config.logPretty });
const nats = config.nats;
if (!nats) {
  logger.error("NATS not configured: run bun run nats:up, which writes WILLY_NATS_* to .env.local");
  process.exit(1);
}
const db = createDb(config.databaseUrl, { max: 2 });
let stopping = false;
let conn: NatsConnection | undefined;
let loop: { stop(): Promise<void> } | undefined;

async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  logger.info({ signal }, "background worker stopping");
  await loop?.stop();
  if (conn) {
    await Promise.race([conn.drain(), Bun.sleep(DRAIN_TIMEOUT_MS)]).catch((err) =>
      logger.error({ err }, "nats drain failed"),
    );
  }
  await db.$client.end();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

try {
  const creds = await mintServiceCreds(nats.signingSeed, nats.account, "background");
  conn = await connectNats({ url: nats.url, creds, name: NAME, logger, stopped: () => stopping });
} catch (err) {
  if (!stopping) {
    logger.error({ err }, "background worker could not connect to nats");
    process.exit(1);
  }
}
if (conn && !stopping) {
  loop = startBackgroundLoop({ db, nc: conn, logger });
  logger.info("background worker started");
}
