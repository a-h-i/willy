import type { DbOrTx, Tx } from "../jobs/queue";

/** What a write changed, as the refresh request it becomes after commit. */
export type Topic =
  | { kind: "lead"; companyId: string }
  | { kind: "leadLog"; companyId: string; itemId: string }
  | { kind: "card"; companyId: string }
  | { kind: "queue" | "leadLists" | "pipelines" | "workers" | "sources" | "settings" | "issues" };

/** The topics one transaction collected. */
export type TopicSet = Topic[];

export interface RefreshPublisher {
  publish(topics: Topic[]): void;
}

export const noRefreshPublisher: RefreshPublisher = { publish() {} };

let publisher: RefreshPublisher = noRefreshPublisher;
const collecting = new WeakMap<Tx, TopicSet>();

/** Sets the process-wide publisher that committed topics go to. */
export function setRefreshPublisher(p: RefreshPublisher): void {
  publisher = p;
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

/** Makes `tx` and every savepoint opened from it add their touches to `set`. */
export function trackTransaction(tx: Tx, set: TopicSet): void {
  collecting.set(tx, set);
  const savepoint = tx.transaction.bind(tx);
  tx.transaction = ((run) =>
    savepoint(async (inner) => {
      trackTransaction(inner, set);
      try {
        return await run(inner);
      } finally {
        untrackTransaction(inner);
      }
    })) as Tx["transaction"];
}

/** Ends `tx`'s collection, so a later touch on it publishes at once. */
export function untrackTransaction(tx: Tx): void {
  collecting.delete(tx);
}

/** Records that `topic` changed: with the transaction's commit when `executor` is one, else at once. */
export function touch(executor: DbOrTx, topic: Topic): void {
  const set = collecting.get(executor as Tx);
  if (set) set.push(topic);
  else publishTopics([topic]);
}
