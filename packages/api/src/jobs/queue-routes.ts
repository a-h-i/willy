import { createRoute } from "@hono/zod-openapi";
import { QueueViewSchema } from "@willy/shared";
import type { Db } from "../db/client";
import { newRouter, type SessionEnv } from "../http";
import { asOfHeader } from "../live/as-of";
import { queueView } from "./queue-view";

const queueRoute = createRoute({
  method: "get",
  path: "/queue",
  responses: {
    200: {
      description: "The queued and leased jobs per requirement set",
      content: { "application/json": { schema: QueueViewSchema } },
    },
  },
});

/** Dashboard route for the job queue. */
export function queueRoutes(db: Db, now: () => Date = () => new Date()) {
  const router = newRouter<SessionEnv>();
  router.use("/queue", asOfHeader(db));
  return router.openapi(queueRoute, async (c) => c.json(await queueView(db, now()), 200));
}
