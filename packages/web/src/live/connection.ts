import { wsconnect } from "@nats-io/nats-core";

/** One open live connection: subscribe to subjects, learn when it closes, close it. */
export interface LiveConnection {
  subscribe(subject: string, onMessage: (data: Uint8Array) => void): () => void;
  closed: Promise<void>;
  close(): Promise<void>;
}

/** Opens a live connection to `url`; rejects when it cannot. */
export type Connect = (url: string) => Promise<LiveConnection>;

/** A NATS WebSocket authenticated by the httpOnly cookie; it never reconnects by itself. */
export const natsConnect: Connect = async (url) => {
  const nc = await wsconnect({ servers: url, reconnect: false });
  return {
    subscribe(subject, onMessage) {
      const sub = nc.subscribe(subject, {
        callback: (err, msg) => {
          if (!err) onMessage(msg.data);
        },
      });
      return () => sub.unsubscribe();
    },
    closed: nc.closed().then(() => undefined),
    close: () => nc.close(),
  };
};
