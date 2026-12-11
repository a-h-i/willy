import type { JsonValue } from "@willy/shared/engine";
import type { DbOrTx, Tx } from "../jobs/queue";

/** What a write changed, as the refresh request it becomes after commit. */
export type Topic =
  | { kind: "lead"; companyId: string }
  | { kind: "leadLog"; companyId: string; itemId: string }
  | { kind: "card"; companyId: string }
  | { kind: "queue" | "leadLists" | "pipelines" | "workers" | "sources" | "settings" | "issues" };

/** A message for outside consumers: `data` on `broadcast.<subject>`. */
export interface Broadcast {
  subject: string;
  data: JsonValue;
}

/** What one transaction or savepoint collected for after its commit. */
export interface Collected {
  topics: Topic[];
  broadcasts: Broadcast[];
}

export interface RefreshPublisher {
  publish(topics: Topic[]): void;
}

export interface BroadcastPublisher {
  publish(messages: Broadcast[]): void;
}

export const noRefreshPublisher: RefreshPublisher = { publish() {} };
export const noBroadcastPublisher: BroadcastPublisher = { publish() {} };

let publisher: RefreshPublisher = noRefreshPublisher;
let broadcastPublisher: BroadcastPublisher = noBroadcastPublisher;
const collecting = new WeakMap<Tx, Collected>();

/** Sets the process-wide publisher that committed topics go to. */
export function setRefreshPublisher(p: RefreshPublisher): void {
  publisher = p;
}

/** Sets the process-wide publisher that committed broadcasts go to. */
export function setBroadcastPublisher(p: BroadcastPublisher): void {
  broadcastPublisher = p;
}

/** Hands `topics` to the publisher; never throws. */
export function publishTopics(topics: Topic[]): void {
  if (topics.length === 0) return;
  try {
    publisher.publish(topics);
  } catch {
    // The publisher logs its own faults; a write never fails on one.
  }
}

/** Hands what a committed transaction collected to the publishers; never throws. */
export function publishCollected(collected: Collected): void {
  publishTopics(collected.topics);
  if (collected.broadcasts.length === 0) return;
  try {
    broadcastPublisher.publish(collected.broadcasts);
  } catch {
    // The publisher logs its own faults; a write never fails on one.
  }
}

/** An empty collection. */
export const emptyCollected = (): Collected => ({ topics: [], broadcasts: [] });

/** Makes `tx` collect into `collected`; each savepoint opened from it collects its own, appended to `collected` when it is released. */
export function trackTransaction(tx: Tx, collected: Collected): void {
  collecting.set(tx, collected);
  const savepoint = tx.transaction.bind(tx);
  tx.transaction = (async (run) => {
    const own = emptyCollected();
    const result = await savepoint(async (inner) => {
      trackTransaction(inner, own);
      try {
        return await run(inner);
      } finally {
        untrackTransaction(inner);
      }
    });
    collected.topics.push(...own.topics);
    collected.broadcasts.push(...own.broadcasts);
    return result;
  }) as Tx["transaction"];
}

/** Ends `tx`'s collection, so a later touch on it publishes at once. */
export function untrackTransaction(tx: Tx): void {
  collecting.delete(tx);
}

/** Records that `topic` changed: with the transaction's commit when `executor` is one, else at once. */
export function touch(executor: DbOrTx, topic: Topic): void {
  const collected = collecting.get(executor as Tx);
  if (collected) collected.topics.push(topic);
  else publishTopics([topic]);
}

/** Publishes `message` once the transaction `executor` belongs to commits; throws outside a transaction. */
export function broadcast(executor: DbOrTx, message: Broadcast): void {
  const collected = collecting.get(executor as Tx);
  if (!collected) throw new Error("a broadcast needs an open transaction");
  collected.broadcasts.push(message);
}
