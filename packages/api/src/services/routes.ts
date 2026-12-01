import { createRoute, z } from "@hono/zod-openapi";
import { ServiceSchema, ServicesBundleSchema } from "@willy/shared";
import type { Db } from "../db/client";
import { ErrorSchema, invalidRequestResponse, newRouter } from "../http";
import {
  createService,
  deleteService,
  importServices,
  listServices,
  ServiceSlugTakenError,
  updateService,
} from "./repo";

const SlugParamsSchema = z.object({ slug: z.string() });
const notFound = {
  description: "Service not found",
  content: { "application/json": { schema: ErrorSchema } },
};

const listRoute = createRoute({
  method: "get",
  path: "/services",
  responses: {
    200: {
      description: "Services, highest priority first",
      content: { "application/json": { schema: z.array(ServiceSchema) } },
    },
  },
});

const createServiceRoute = createRoute({
  method: "post",
  path: "/services",
  request: {
    body: { content: { "application/json": { schema: ServiceSchema } }, required: true },
  },
  responses: {
    201: { description: "Created", content: { "application/json": { schema: ServiceSchema } } },
    400: invalidRequestResponse,
    409: {
      description: "Slug already taken",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const updateRoute = createRoute({
  method: "put",
  path: "/services/{slug}",
  request: {
    params: SlugParamsSchema,
    body: { content: { "application/json": { schema: ServiceSchema } }, required: true },
  },
  responses: {
    200: { description: "Updated", content: { "application/json": { schema: ServiceSchema } } },
    400: invalidRequestResponse,
    404: notFound,
  },
});

const deleteRoute = createRoute({
  method: "delete",
  path: "/services/{slug}",
  request: { params: SlugParamsSchema },
  responses: { 204: { description: "Deleted" }, 400: invalidRequestResponse, 404: notFound },
});

const exportRoute = createRoute({
  method: "get",
  path: "/services/export",
  responses: {
    200: {
      description: "All services as a downloadable bundle",
      content: { "application/json": { schema: ServicesBundleSchema } },
    },
  },
});

const importRoute = createRoute({
  method: "post",
  path: "/services/import",
  request: {
    body: { content: { "application/json": { schema: ServicesBundleSchema } }, required: true },
  },
  responses: {
    200: {
      description: "Bundle upserted by slug",
      content: {
        "application/json": { schema: z.object({ created: z.number(), updated: z.number() }) },
      },
    },
    400: invalidRequestResponse,
  },
});

/** Dashboard routes for the services leads are qualified against. */
export function serviceRoutes(db: Db) {
  return newRouter()

    .openapi(listRoute, async (c) => c.json(await listServices(db), 200))

    .openapi(createServiceRoute, async (c) => {
      try {
        return c.json(await createService(db, c.req.valid("json")), 201);
      } catch (err) {
        if (err instanceof ServiceSlugTakenError) return c.json({ error: "slug_taken" }, 409);
        throw err;
      }
    })

    .openapi(exportRoute, async (c) => {
      c.header("Content-Disposition", 'attachment; filename="willy-services.json"');
      return c.json(
        {
          kind: "willy.services" as const,
          version: 2 as const,
          exportedAt: new Date().toISOString(),
          services: await listServices(db),
        },
        200,
      );
    })

    .openapi(importRoute, async (c) =>
      c.json(await importServices(db, c.req.valid("json").services), 200),
    )

    .openapi(updateRoute, async (c) => {
      const { slug } = c.req.valid("param");
      const body = c.req.valid("json");
      if (body.slug !== slug) {
        return c.json(
          {
            error: "invalid_request" as const,
            issues: [{ path: ["slug"], message: "slug in body must match the path" }],
          },
          400,
        );
      }
      const updated = await updateService(db, slug, body);
      return updated ? c.json(updated, 200) : c.json({ error: "not_found" }, 404);
    })

    .openapi(deleteRoute, async (c) => {
      if (!(await deleteService(db, c.req.valid("param").slug))) {
        return c.json({ error: "not_found" }, 404);
      }
      return c.body(null, 204);
    });
}
