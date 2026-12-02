import { createMiddleware } from "hono/factory";
import type { Db } from "../db/client";
import type { WorkerEnv } from "../http";
import { authenticateWorker } from "./tokens";

export type { WorkerEnv };

const BEARER = /^Bearer (\S+)$/i;

/** Rejects requests without a valid worker bearer token and sets `c.var.worker`. */
export function workerAuth(db: Db) {
  return createMiddleware<WorkerEnv>(async (c, next) => {
    const token = BEARER.exec(c.req.header("authorization") ?? "")?.[1];
    const worker = token ? await authenticateWorker(db, token) : null;
    if (!worker) return c.json({ error: "unauthorized" }, 401);
    c.set("worker", worker);
    await next();
  });
}
