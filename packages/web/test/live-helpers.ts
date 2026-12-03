import { act } from "@testing-library/react";
import type { Connect, LiveConnection } from "../src/live/connection";
import type { Live } from "../src/live/subscriptions";

export interface FakeConnection {
  url: string;
  open: boolean;
  /** Whether the server answers a check; false makes it fail. */
  answers: boolean;
  /** Subjects subscribed on this connection and not yet unsubscribed, once per subscription. */
  subjects: string[];
  /** Ends the connection as the server would. */
  drop(): void;
}

/** A fake `Connect` that records connections and subscriptions, delivers envelopes and closes on demand. */
export function fakeLive() {
  const connections: FakeConnection[] = [];
  const handlers = new Map<FakeConnection, Map<number, [string, (data: Uint8Array) => void]>>();
  let refuse = false;
  let refusals = 0;
  let attempts = 0;
  let nextId = 0;

  const connect: Connect = async (url) => {
    attempts++;
    if (refusals > 0) {
      refusals--;
      throw new Error("connection refused");
    }
    if (refuse) throw new Error("connection refused");
    let ended = () => {};
    const closed = new Promise<void>((resolve) => {
      ended = resolve;
    });
    const subs = new Map<number, [string, (data: Uint8Array) => void]>();
    const fake: FakeConnection = {
      url,
      open: true,
      answers: true,
      get subjects() {
        return [...subs.values()].map(([subject]) => subject);
      },
      drop() {
        fake.open = false;
        subs.clear();
        ended();
      },
    };
    handlers.set(fake, subs);
    connections.push(fake);
    const conn: LiveConnection = {
      subscribe(subject, onMessage) {
        const id = nextId++;
        subs.set(id, [subject, onMessage]);
        return () => subs.delete(id);
      },
      closed,
      check: () => (fake.answers ? Promise.resolve() : Promise.reject(new Error("no answer"))),
      close: async () => fake.drop(),
    };
    return conn;
  };

  return {
    connect,
    connections,
    /** The newest connection, open or not. */
    get current(): FakeConnection | undefined {
      return connections.at(-1);
    },
    /** Connections still open. */
    get open(): FakeConnection[] {
      return connections.filter((c) => c.open);
    },
    /** Every connect tried, refused ones included. */
    get attempts(): number {
      return attempts;
    },
    /** Makes the next `count` connects fail. */
    refuseNext(count: number) {
      refusals = count;
    },
    /** Makes every following connect fail (true) or succeed again (false). */
    refuse(on: boolean) {
      refuse = on;
    },
    /** Sends `envelope` as JSON on `subject` to every open connection's subscribers. */
    deliver(subject: string, envelope: unknown) {
      const data = new TextEncoder().encode(JSON.stringify(envelope));
      for (const subs of handlers.values()) {
        for (const [s, onMessage] of [...subs.values()]) if (s === subject) onMessage(data);
      }
    },
  };
}

/** A `Live` that delivers to the handlers of the subject it is given, to render a view under without a connection. */
export function liveHub(state: "live" | "reconnecting" | "off" = "live") {
  const handlers = new Map<string, Set<(data: Uint8Array) => void>>();
  const encoder = new TextEncoder();
  const value: Live = {
    state,
    subscribe(subject, handler) {
      const set = handlers.get(subject) ?? new Set();
      handlers.set(subject, set);
      set.add(handler);
      return () => set.delete(handler);
    },
  };
  const send = (subject: string, text: string) =>
    act(async () => {
      for (const handler of [...(handlers.get(subject) ?? [])]) handler(encoder.encode(text));
    });
  return {
    value,
    /** Delivers `envelope` as JSON on `subject`. */
    deliver: (subject: string, envelope: unknown) => send(subject, JSON.stringify(envelope)),
    /** Delivers `text` as it is, JSON or not. */
    deliverRaw: send,
    /** How many handlers follow `subject`. */
    followers: (subject: string) => handlers.get(subject)?.size ?? 0,
  };
}
