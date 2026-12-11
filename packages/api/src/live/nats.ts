import {
  AuthorizationError,
  connect,
  jwtAuthenticator,
  type NatsConnection,
  UserAuthenticationExpiredError,
} from "@nats-io/transport-node";
import type { Logger } from "@willy/shared/log";
import type { NatsConfig } from "../config";
import { mintServiceCreds } from "./jwt";
import {
  droppingBroadcastPublisher,
  natsBroadcastPublisher,
  natsRefreshPublisher,
} from "./publisher";
import { noRefreshPublisher, setBroadcastPublisher, setRefreshPublisher } from "./touch";

const DRAIN_TIMEOUT_MS = 5_000;

/** A connection that keeps retrying until NATS answers (or `stopped` turns true) and then reconnects forever; resolves only once first connected. */
export async function connectNats(opts: {
  url: string;
  creds: { jwt: string; seed: Uint8Array };
  name: string;
  logger: Logger;
  onReconnect?: () => void;
  stopped?: () => boolean;
}): Promise<NatsConnection> {
  const { name, logger } = opts;
  let refusedLogged = false;
  const conn = await connect({
    servers: opts.url,
    name,
    authenticator: jwtAuthenticator(opts.creds.jwt, opts.creds.seed),
    waitOnFirstConnect: ({ server, error, attempts }) => {
      const refused =
        error instanceof AuthorizationError || error instanceof UserAuthenticationExpiredError;
      if (refused && !refusedLogged) {
        refusedLogged = true;
        logger.error({ name, server, err: error.message }, "nats refused the credentials");
      } else if (!refused && attempts === 1) {
        logger.info({ name, server }, "nats unreachable, retrying");
      }
      return !opts.stopped?.();
    },
    maxReconnectAttempts: -1,
  });
  logger.info({ name }, "nats connected");
  void (async () => {
    for await (const s of conn.status()) {
      if (s.type === "disconnect") {
        logger.info({ name }, "nats connection lost");
      } else if (s.type === "reconnect") {
        logger.info({ name }, "nats connected");
        opts.onReconnect?.();
      }
    }
  })();
  return conn;
}

export interface Publishing {
  /** Resolves true once the publishers are installed, false after `timeoutMs` (logged) or when NATS is not configured. */
  ready(timeoutMs: number): Promise<boolean>;
  /** Stops connecting, or flushes and closes the connection. */
  drain(): Promise<void>;
}

/** Publishes committed topics and broadcasts to NATS once it is reachable, without waiting for it; the first connect asks every tab to resync. */
export function startPublishers(nats: NatsConfig | null, logger: Logger, name: string): Publishing {
  if (!nats) {
    logger.info("live updates off: NATS not configured");
    setBroadcastPublisher(droppingBroadcastPublisher(logger, "nats not configured"));
    return { ready: async () => false, drain: async () => {} };
  }
  setBroadcastPublisher(droppingBroadcastPublisher(logger, "nats not connected yet"));
  let stopped = false;
  let conn: NatsConnection | undefined;
  const installed = mintServiceCreds(nats.signingSeed, nats.account, "publisher")
    .then((creds) => connectNats({ url: nats.url, creds, name, logger, stopped: () => stopped }))
    .then(async (connected) => {
      if (stopped) {
        await connected.close();
        return false;
      }
      conn = connected;
      const publisher = natsRefreshPublisher(connected, logger);
      setRefreshPublisher(publisher);
      setBroadcastPublisher(natsBroadcastPublisher(connected, logger));
      publisher.resync();
      return true;
    })
    .catch((err) => {
      if (!stopped) logger.error({ err }, "nats publisher failed to start");
      return false;
    });
  return {
    async ready(timeoutMs) {
      const ok = await Promise.race([installed, Bun.sleep(timeoutMs).then(() => false)]);
      if (!ok) logger.warn({ name, timeoutMs }, "live updates off for this run");
      return ok;
    },
    async drain() {
      stopped = true;
      setBroadcastPublisher(droppingBroadcastPublisher(logger, "nats drained"));
      if (!conn) return;
      setRefreshPublisher(noRefreshPublisher);
      await Promise.race([conn.drain(), Bun.sleep(DRAIN_TIMEOUT_MS)]).catch((err) =>
        logger.error({ err }, "nats drain failed"),
      );
    },
  };
}
