import {
  AckPolicy,
  type ConsumerMessages,
  DeliverPolicy,
  DiscardPolicy,
  type JetStreamManager,
  type JsMsg,
  jetstream,
  jetstreamManager,
  StorageType,
} from "@nats-io/jetstream";
import type { NatsConnection, Status } from "@nats-io/transport-node";
import { BEAT_EVERY_MS, LIVE } from "@willy/shared";
import type { Logger } from "@willy/shared/log";
import type { Db } from "../../db/client";
import { buildPayload } from "./builds";
import { refreshQueue } from "./queue";

const STREAM = "REFRESH";
const REQUEST_PREFIX = "refresh.";
const RETRY_MIN_MS = 250;
const RETRY_MAX_MS = 30_000;
const PULL_EXPIRES_MS = 5_000;

/** Creates the `REFRESH` stream, or leaves it as it is when it already exists with these limits. */
export async function ensureRefreshStream(jsm: JetStreamManager): Promise<void> {
  await jsm.streams.add({
    name: STREAM,
    subjects: [`${REQUEST_PREFIX}>`],
    storage: StorageType.Memory,
    max_bytes: 16_777_216,
    max_age: 5 * 60 * 1e9,
    discard: DiscardPolicy.Old,
  });
}

function itemIdsOf(m: JsMsg, logger: Logger): string[] {
  if (m.data.length === 0) return [];
  try {
    const ids: unknown = m.json();
    if (Array.isArray(ids) && ids.every((id) => typeof id === "string")) return ids;
  } catch {}
  logger.warn({ subject: m.subject }, "refresh request with an unreadable body");
  return [];
}

/** Sleeps that `wake` ends early, all of them at once. */
function sleeper() {
  const pending = new Set<() => void>();
  return {
    sleep: (ms: number | null) =>
      new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          pending.delete(done);
          resolve();
        };
        const timer = ms === null ? undefined : setTimeout(done, ms);
        pending.add(done);
      }),
    wake: () => {
      for (const done of [...pending]) done();
    },
  };
}

const backoff = (attempt: number) => Math.min(RETRY_MIN_MS * 2 ** attempt, RETRY_MAX_MS);

/** Pulls refresh requests from `REFRESH` into the queue and builds them one at a time, publishing each payload; every start, reconnect and recreated consumer asks tabs to resync. */
export function startBackgroundLoop(opts: {
  db: Db;
  nc: NatsConnection;
  logger: Logger;
  durable?: string;
  now?: () => number;
  beatEveryMs?: number;
}): { stop(): Promise<void> } {
  const { db, nc, logger } = opts;
  const durable = opts.durable ?? "background";
  const now = opts.now ?? Date.now;
  const queue = refreshQueue({ now });
  const idle = sleeper();
  const retry = sleeper();
  const statuses = nc.status() as AsyncIterable<Status> & { stop?: () => void };
  let stopped = false;
  let messages: ConsumerMessages | undefined;

  const resync = () => {
    try {
      nc.publish(LIVE.resync);
    } catch (err) {
      logger.error({ err }, "resync publish failed");
    }
  };

  const addConsumer = async (jsm: JetStreamManager) => {
    const config = {
      durable_name: durable,
      ack_policy: AckPolicy.Explicit,
      deliver_policy: DeliverPolicy.New,
    };
    try {
      await jsm.consumers.add(STREAM, config);
    } catch (err) {
      const exists = await jsm.consumers.info(STREAM, durable).then(
        () => true,
        () => false,
      );
      if (!exists) throw err;
      logger.warn({ err, durable }, "refresh consumer config changed: recreating it");
      await jsm.consumers.delete(STREAM, durable);
      await jsm.consumers.add(STREAM, config);
    }
  };

  /** Makes sure the stream and the durable consumer exist, retrying with backoff until they do or the loop stops. */
  const prepare = async (): Promise<boolean> => {
    for (let attempt = 0; !stopped && !nc.isClosed(); attempt++) {
      try {
        const jsm = await jetstreamManager(nc);
        await ensureRefreshStream(jsm);
        await addConsumer(jsm);
        logger.info({ durable }, "refresh stream and consumer ready");
        return true;
      } catch (err) {
        if (attempt === 0) logger.error({ err, durable }, "refresh stream setup failed");
        else logger.debug({ err, durable, attempt }, "refresh stream setup failed again");
        await retry.sleep(backoff(attempt));
      }
    }
    return false;
  };

  /** Consumes until the consumer is lost, then recreates it and consumes again, until stopped. */
  const consume = async () => {
    for (let losses = 0; !stopped && !nc.isClosed(); ) {
      if (!(await prepare())) return;
      let received = false;
      let lost: unknown;
      try {
        const consumer = await jetstream(nc).consumers.get(STREAM, durable);
        messages = await consumer.consume({
          expires: PULL_EXPIRES_MS,
          abort_on_missing_resource: true,
        });
        if (stopped) break;
        resync();
        for await (const m of messages) {
          received = true;
          const subject = m.subject.slice(REQUEST_PREFIX.length);
          queue.add(subject, itemIdsOf(m, logger));
          m.ack();
          logger.debug({ subject }, "refresh request queued");
          idle.wake();
        }
      } catch (err) {
        lost = err;
      }
      if (stopped || nc.isClosed()) break;
      logger.warn({ err: lost, durable }, "refresh consumer lost: recreating it");
      losses = received ? 0 : losses + 1;
      await retry.sleep(losses === 0 ? 0 : backoff(losses - 1));
    }
    messages?.stop();
  };

  const build = async () => {
    while (!stopped) {
      const entry = queue.next();
      if (!entry) {
        await idle.sleep(queue.waitMs());
        continue;
      }
      try {
        const payloads = await buildPayload(db, entry, {
          logger,
          now: () => new Date(now()),
        });
        for (const payload of payloads) nc.publish(payload.subject, payload.body);
        logger.debug({ subject: entry.subject, count: payloads.length }, "live payloads published");
      } catch (err) {
        logger.error({ err, subject: entry.subject }, "live build failed");
      }
    }
  };

  void (async () => {
    for await (const s of statuses) {
      if (stopped) break;
      if (s.type === "reconnect") resync();
    }
  })();

  const beat = () => {
    try {
      nc.publish(LIVE.beat);
    } catch (err) {
      logger.error({ err }, "beat publish failed");
    }
  };
  beat();
  const beating = setInterval(beat, opts.beatEveryMs ?? BEAT_EVERY_MS);

  const consuming = consume();
  const building = build();

  return {
    async stop() {
      stopped = true;
      clearInterval(beating);
      statuses.stop?.();
      idle.wake();
      retry.wake();
      messages?.stop();
      await Promise.all([building, consuming]);
    },
  };
}
