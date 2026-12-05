import { createRoute } from "@hono/zod-openapi";
import {
  RobotsLookupQuerySchema,
  RobotsLookupResponseSchema,
  RobotsStoreRequestSchema,
} from "@willy/shared";
import { bodyLimit } from "hono/body-limit";
import type { Db } from "../db/client";
import { ErrorSchema, invalidRequestResponse, newRouter } from "../http";
import { type WorkerEnv, workerAuth } from "../workers/auth";
import { lookupRobots, storeRobots } from "./store";

const MAX_STORE_BODY_BYTES = 1024 * 1024;

const unauthorized = {
  description: "Missing, unknown or revoked worker token",
  content: { "application/json": { schema: ErrorSchema } },
};

const lookupRoute = createRoute({
  method: "get",
  path: "/workers/robots",
  request: { query: RobotsLookupQuerySchema },
  responses: {
    200: {
      description: "The origin's fresh cached robots.txt, or null",
      content: { "application/json": { schema: RobotsLookupResponseSchema } },
    },
    400: invalidRequestResponse,
    401: unauthorized,
  },
});

const storeRoute = createRoute({
  method: "post",
  path: "/workers/robots",
  request: {
    body: { content: { "application/json": { schema: RobotsStoreRequestSchema } }, required: true },
  },
  responses: {
    204: { description: "Stored" },
    400: invalidRequestResponse,
    401: unauthorized,
  },
});

/** Worker routes of the robots.txt cache, behind the worker bearer token. */
export function robotsRoutes(db: Db, now: () => Date = () => new Date()) {
  const app = newRouter<WorkerEnv>();
  app.use("/workers/robots", workerAuth(db));
  app.post(
    "/workers/robots",
    bodyLimit({
      maxSize: MAX_STORE_BODY_BYTES,
      onError: (c) => c.json({ error: "invalid_request", issues: [{ message: "too large" }] }, 400),
    }),
  );
  return app
    .openapi(lookupRoute, async (c) => {
      const { origin } = c.req.valid("query");
      return c.json({ robots: await lookupRobots(db, origin, now()) }, 200);
    })
    .openapi(storeRoute, async (c) => {
      await storeRobots(db, c.req.valid("json"), now());
      return c.body(null, 204);
    });
}
