import type { Logger } from "@willy/shared/log";
import type { IssueRecorder } from "../issues/record";

export type AfterCommit = () => void | Promise<void>;

export interface ApplyContext {
  logger: Logger;
  issues: IssueRecorder;
  /** Runs `fn` once the completing transaction has committed; never when it rolls back. */
  afterCommit(fn: AfterCommit): void;
}

/** Runs the functions an applier registered, in order, logging any that throws. */
export async function runAfterCommit(fns: AfterCommit[], logger: Logger): Promise<void> {
  for (const fn of fns) {
    try {
      await fn();
    } catch (err) {
      logger.error({ err }, "after-commit work failed");
    }
  }
}
