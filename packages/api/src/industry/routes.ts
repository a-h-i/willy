import { createRoute, z } from "@hono/zod-openapi";
import {
  AnchorInputSchema,
  AnchorInUseSchema,
  EmbedStatusSchema,
  IndustryAnchorViewSchema,
} from "@willy/shared";
import type { Db } from "../db/client";
import { ErrorSchema, invalidRequestResponse, newRouter, type SessionEnv } from "../http";
import { archiveAnchor, createAnchor, listAnchors, unarchiveAnchor, updateAnchor } from "./anchors";
import { embedStatus } from "./embeds";

const IdParamsSchema = z.object({ id: z.uuid() });

const anchorResponse = (description: string) => ({
  description,
  content: { "application/json": { schema: IndustryAnchorViewSchema } },
});
const notFound = {
  description: "Anchor not found",
  content: { "application/json": { schema: ErrorSchema } },
};
const body = {
  content: { "application/json": { schema: AnchorInputSchema } },
  required: true,
};

const listRoute = createRoute({
  method: "get",
  path: "/industries",
  responses: {
    200: {
      description: "Every industry anchor, archived ones last, with its tagged companies",
      content: { "application/json": { schema: z.array(IndustryAnchorViewSchema) } },
    },
  },
});

const statusRoute = createRoute({
  method: "get",
  path: "/industries/status",
  responses: {
    200: {
      description: "Queued embed jobs and the live sessions offering the embedding model",
      content: { "application/json": { schema: EmbedStatusSchema } },
    },
  },
});

const createAnchorRoute = createRoute({
  method: "post",
  path: "/industries",
  request: { body },
  responses: {
    201: anchorResponse("Created"),
    400: invalidRequestResponse,
    409: {
      description: "A concurrent create took the key twice",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const updateRoute = createRoute({
  method: "put",
  path: "/industries/{id}",
  request: { params: IdParamsSchema, body },
  responses: {
    200: anchorResponse("Saved; the key never changes"),
    400: invalidRequestResponse,
    404: notFound,
  },
});

const archiveRoute = createRoute({
  method: "post",
  path: "/industries/{id}/archive",
  request: { params: IdParamsSchema },
  responses: {
    200: anchorResponse("Archived"),
    400: invalidRequestResponse,
    404: notFound,
    409: {
      description: "Service rules still name the anchor",
      content: { "application/json": { schema: AnchorInUseSchema } },
    },
  },
});

const unarchiveRoute = createRoute({
  method: "post",
  path: "/industries/{id}/unarchive",
  request: { params: IdParamsSchema },
  responses: {
    200: anchorResponse("Back in use"),
    400: invalidRequestResponse,
    404: notFound,
  },
});

/** The team's industry anchors, for any signed-in user. */
export function industryRoutes(db: Db, now: () => Date = () => new Date()) {
  return newRouter<SessionEnv>()
    .openapi(listRoute, async (c) => c.json(await listAnchors(db), 200))

    .openapi(statusRoute, async (c) => c.json(await embedStatus(db, now()), 200))

    .openapi(createAnchorRoute, async (c) => {
      const out = await createAnchor(db, c.req.valid("json"), now(), c.var.log);
      if ("error" in out) return c.json({ error: out.error }, 409);
      return c.json(out.anchor, 201);
    })

    .openapi(updateRoute, async (c) => {
      const anchor = await updateAnchor(
        db,
        c.req.valid("param").id,
        c.req.valid("json"),
        now(),
        c.var.log,
      );
      if (!anchor) return c.json({ error: "not_found" }, 404);
      return c.json(anchor, 200);
    })

    .openapi(archiveRoute, async (c) => {
      const anchor = await archiveAnchor(db, c.req.valid("param").id, now(), c.var.log);
      if (!anchor) return c.json({ error: "not_found" }, 404);
      if ("error" in anchor) return c.json(anchor, 409);
      return c.json(anchor, 200);
    })

    .openapi(unarchiveRoute, async (c) => {
      const anchor = await unarchiveAnchor(db, c.req.valid("param").id, now(), c.var.log);
      if (!anchor) return c.json({ error: "not_found" }, 404);
      return c.json(anchor, 200);
    });
}
