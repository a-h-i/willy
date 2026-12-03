import { createContext, useContext, useEffect, useRef } from "react";
import type { LiveConnection } from "./connection";

export type LiveState = "live" | "reconnecting" | "off";

type Handler = (data: Uint8Array) => void;

/** The tab's live state and the way to follow a subject on its one connection. */
export interface Live {
  state: LiveState;
  subscribe(subject: string, handler: Handler): () => void;
}

export const LiveContext = createContext<Live>({ state: "off", subscribe: () => () => {} });

/** Subjects followed by the mounted views, each subscribed once on the current connection. */
export class LiveSubjects {
  #handlers = new Map<string, Set<Handler>>();
  #subs = new Map<string, () => void>();
  #conn: LiveConnection | null = null;

  /** Follows `subject` with `handler` until the returned function is called. */
  add(subject: string, handler: Handler): () => void {
    let handlers = this.#handlers.get(subject);
    if (!handlers) {
      handlers = new Set();
      this.#handlers.set(subject, handlers);
      this.#open(subject);
    }
    handlers.add(handler);
    return () => this.#remove(subject, handler);
  }

  /** Subscribes every followed subject on a new connection. */
  attach(conn: LiveConnection): void {
    this.#subs.clear();
    this.#conn = conn;
    for (const subject of this.#handlers.keys()) this.#open(subject);
  }

  /** Forgets the connection's subscriptions once it is gone. */
  detach(): void {
    this.#subs.clear();
    this.#conn = null;
  }

  #open(subject: string): void {
    if (!this.#conn) return;
    const deliver = (data: Uint8Array) => {
      for (const handler of [...(this.#handlers.get(subject) ?? [])]) handler(data);
    };
    this.#subs.set(subject, this.#conn.subscribe(subject, deliver));
  }

  #remove(subject: string, handler: Handler): void {
    const handlers = this.#handlers.get(subject);
    if (!handlers?.delete(handler) || handlers.size > 0) return;
    this.#handlers.delete(subject);
    this.#subs.get(subject)?.();
    this.#subs.delete(subject);
  }
}

const decoder = new TextDecoder();

function decode(data: Uint8Array): unknown {
  try {
    return JSON.parse(decoder.decode(data));
  } catch {
    return undefined;
  }
}

/** Calls `onMessage` with each message's JSON on `subject` (undefined when it is not JSON) while mounted; null follows nothing. */
export function useLiveSubject(
  subject: string | null,
  onMessage: (envelope: unknown) => void,
): void {
  const { subscribe } = useContext(LiveContext);
  const latest = useRef(onMessage);
  useEffect(() => {
    latest.current = onMessage;
  });
  useEffect(() => {
    if (subject === null) return;
    return subscribe(subject, (data) => latest.current(decode(data)));
  }, [subject, subscribe]);
}
