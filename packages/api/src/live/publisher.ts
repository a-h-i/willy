import type { NatsConnection } from "@nats-io/transport-node";
import { LIVE } from "@willy/shared";
import type { Logger } from "@willy/shared/log";
import {
  BroadcastPublish,
  RefreshPublish,
  recordBroadcastPublish,
  recordRefreshPublish,
} from "../metrics";
import type { BroadcastPublisher, RefreshPublisher, Topic } from "./touch";

export interface RefreshMessage {
  subject: string;
  itemIds: string[];
}

function subjectOf(topic: Topic): string {
  switch (topic.kind) {
    case "lead":
    case "leadLog":
    case "card":
      return `refresh.${topic.kind}.${topic.companyId}`;
    default:
      return `refresh.${topic.kind}`;
  }
}

/** One message per subject, in first-touch order; a lead's log items share one message. */
export function refreshMessages(topics: Topic[]): RefreshMessage[] {
  const bySubject = new Map<string, Set<string>>();
  for (const topic of topics) {
    const subject = subjectOf(topic);
    const itemIds = bySubject.get(subject) ?? new Set<string>();
    if (topic.kind === "leadLog") itemIds.add(topic.itemId);
    bySubject.set(subject, itemIds);
  }
  return [...bySubject].map(([subject, itemIds]) => ({ subject, itemIds: [...itemIds] }));
}

/** Publishes refresh requests on `conn` while it is connected and drops them otherwise; every reconnect, and `resync`, asks every tab to resync. */
export function natsRefreshPublisher(
  conn: NatsConnection,
  logger: Logger,
): RefreshPublisher & { resync(): void } {
  let connected = true;
  const resync = () => {
    try {
      conn.publish(LIVE.resync);
    } catch (err) {
      logger.error({ err }, "resync publish failed");
    }
  };
  void (async () => {
    for await (const s of conn.status()) {
      if (s.type === "disconnect") connected = false;
      else if (s.type === "reconnect") {
        connected = true;
        resync();
      }
    }
  })();
  return {
    publish(topics) {
      const messages = refreshMessages(topics);
      if (!connected || conn.isClosed()) {
        logger.debug({ count: messages.length }, "refresh requests dropped: nats disconnected");
        recordRefreshPublish(RefreshPublish.Dropped, messages.length);
        return;
      }
      let sent = 0;
      try {
        for (const m of messages) {
          conn.publish(m.subject, JSON.stringify(m.itemIds));
          sent++;
        }
      } catch (err) {
        logger.error({ err }, "refresh publish failed");
      }
      recordRefreshPublish(RefreshPublish.Sent, sent);
      recordRefreshPublish(RefreshPublish.Dropped, messages.length - sent);
    },
    resync,
  };
}

/** Publishes broadcasts on `broadcast.<subject>` while `conn` is connected and drops them otherwise. */
export function natsBroadcastPublisher(conn: NatsConnection, logger: Logger): BroadcastPublisher {
  let connected = true;
  void (async () => {
    for await (const s of conn.status()) {
      if (s.type === "disconnect") connected = false;
      else if (s.type === "reconnect") connected = true;
    }
  })();
  return {
    publish(messages) {
      if (!connected || conn.isClosed()) {
        logger.debug({ count: messages.length, reason: "nats disconnected" }, "broadcasts dropped");
        recordBroadcastPublish(BroadcastPublish.Dropped, messages.length);
        return;
      }
      let sent = 0;
      let firstError: unknown;
      for (const m of messages) {
        try {
          conn.publish(`broadcast.${m.subject}`, JSON.stringify(m.data));
          sent++;
        } catch (err) {
          firstError ??= err;
        }
      }
      if (firstError !== undefined) {
        logger.error(
          { err: firstError, failed: messages.length - sent },
          "broadcast publish failed",
        );
      }
      recordBroadcastPublish(BroadcastPublish.Sent, sent);
      recordBroadcastPublish(BroadcastPublish.Dropped, messages.length - sent);
    },
  };
}

/** A publisher with no NATS connection: drops every broadcast, logging and counting them. */
export function droppingBroadcastPublisher(logger: Logger, reason: string): BroadcastPublisher {
  return {
    publish(messages) {
      logger.debug({ count: messages.length, reason }, "broadcasts dropped");
      recordBroadcastPublish(BroadcastPublish.Dropped, messages.length);
    },
  };
}

/** A publisher that keeps its messages in memory. */
export function memoryBus(): RefreshPublisher & { messages: RefreshMessage[] } {
  const messages: RefreshMessage[] = [];
  return {
    messages,
    publish(topics) {
      messages.push(...refreshMessages(topics));
    },
  };
}
