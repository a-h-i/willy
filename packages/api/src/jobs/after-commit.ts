import type { Logger } from "@willy/shared/log";
import type { Db } from "../db/client";
import type { IssueRecorder } from "../issues/record";

/** Work run after the commit, handed the database for any write of its own. */
export type AfterCommit = (db: Db) => void | Promise<void>;

export interface ApplyContext {
  logger: Logger;
  issues: IssueRecorder;
  /** Runs `fn` once the completing transaction has committed; never when it rolls back. */
  afterCommit(fn: AfterCommit): void;
}

/** Runs the functions an applier registered, in order, with the database, logging any that throws. */
export async function runAfterCommit(fns: AfterCommit[], logger: Logger, db: Db): Promise<void> {
  for (const fn of fns) {
    try {
      await fn(db);
    } catch (err) {
      logger.error({ err }, "after-commit work failed");
    }
  }
}
