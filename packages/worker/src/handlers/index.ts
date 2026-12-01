import type { JobType } from "@willy/shared";
import { ping } from "./ping";
import { sourceRun } from "./source-run";

// biome-ignore lint/suspicious/noExplicitAny: handlers are stored by job type with differing payloads
export type Handler<P = any, R = unknown> = (
  payload: P,
  ctx: { signal: AbortSignal; log: (msg: string) => void },
) => Promise<R>;

export type Handlers = Partial<Record<JobType, Handler>>;

export const handlers: Handlers = { ping, source_run: sourceRun };
