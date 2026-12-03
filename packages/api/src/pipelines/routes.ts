import { createRoute, z } from "@hono/zod-openapi";
import { PipelinePageSchema, QueueStagesSchema } from "@willy/shared";
import type { Db } from "../db/client";
import { invalidRequestResponse, newRouter } from "../http";
import { asOfHeader } from "../live/as-of";
import { PageQuerySchema } from "../pagination";
import { queueStages } from "./queue";
import { listPipelines } from "./read";

const listRoute = createRoute({
  method: "get",
  path: "/pipelines",
  request: {
    query: PageQuerySchema.extend({ state: z.enum(["active", "all"]).default("active") }),
  },
  responses: {
    200: {
      description: "Source runs and their stages, the newest first",
      content: { "application/json": { schema: PipelinePageSchema } },
    },
    400: invalidRequestResponse,
  },
});

const queueRoute = createRoute({
  method: "get",
  path: "/pipelines/queue",
  responses: {
    200: {
      description: "Waiting and running jobs by pipeline stage, and the leads to review",
      content: { "application/json": { schema: QueueStagesSchema } },
    },
  },
});

/** Dashboard routes listing pipelines and the job queue by stage. */
export function pipelineRoutes(db: Db, now: () => Date = () => new Date()) {
  const router = newRouter();
  router.use("/pipelines", asOfHeader(db));
  router.use("/pipelines/queue", asOfHeader(db));
  return router
    .openapi(listRoute, async (c) =>
      c.json(await listPipelines(db, c.req.valid("query"), now()), 200),
    )
    .openapi(queueRoute, async (c) => c.json(await queueStages(db), 200));
}
