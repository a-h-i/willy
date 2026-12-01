import { createRoute, z } from "@hono/zod-openapi";
import { PipelinePageSchema } from "@willy/shared";
import type { Db } from "../db/client";
import { invalidRequestResponse, newRouter } from "../http";
import { PageQuerySchema } from "../pagination";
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

/** Dashboard route listing pipelines. */
export function pipelineRoutes(db: Db, now: () => Date = () => new Date()) {
  return newRouter().openapi(listRoute, async (c) =>
    c.json(await listPipelines(db, c.req.valid("query"), now()), 200),
  );
}
