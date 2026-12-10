import { createRoute, z } from "@hono/zod-openapi";
import {
  FROZEN_SERVICE_FIELDS,
  ServiceCreateSchema,
  ServicePatchSchema,
  ServiceSchema,
  ServicesBundleSchema,
  ServiceViewSchema,
} from "@willy/shared";
import type { Db } from "../db/client";
import { ErrorSchema, invalidRequestResponse, newRouter, type SessionEnv } from "../http";
import { type Actor, WEB_VIA } from "../offer/actor";
import { createServiceCommand, editService, setServiceState } from "./commands";
import { importServices, listServices } from "./repo";

const webActor = (user: { id: string }): Actor => ({ userId: user.id, via: WEB_VIA });

const SERVICE_FIELDS = Object.keys(ServiceSchema.shape) as (keyof typeof ServiceSchema.shape)[];

const SlugParamsSchema = z.object({ slug: z.string() });
const notFound = {
  description: "Service not found",
  content: { "application/json": { schema: ErrorSchema } },
};

const FrozenFieldsSchema = z.array(z.enum(FROZEN_SERVICE_FIELDS));
const ChangedSinceSchema = z.object({
  error: z.literal("changed_since"),
  by: z.object({ id: z.string(), name: z.string() }).nullable(),
  at: z.string(),
  via: z.string().nullable(),
});
const FrozenSchema = z.object({ error: z.literal("service_frozen"), fields: FrozenFieldsSchema });
const editRefused = {
  description:
    "The service changed since the edit's basedOn, or it was activated and its frozen fields cannot change",
  content: { "application/json": { schema: z.union([ChangedSinceSchema, FrozenSchema]) } },
};

const listRoute = createRoute({
  method: "get",
  path: "/services",
  responses: {
    200: {
      description: "Services, highest priority first",
      content: { "application/json": { schema: z.array(ServiceViewSchema) } },
    },
  },
});

const createServiceRoute = createRoute({
  method: "post",
  path: "/services",
  request: {
    body: { content: { "application/json": { schema: ServiceCreateSchema } }, required: true },
  },
  responses: {
    201: {
      description: "Created as an unactivated service",
      content: { "application/json": { schema: ServiceViewSchema } },
    },
    200: {
      description: "The slug exists with the same fields; nothing changed",
      content: { "application/json": { schema: ServiceViewSchema } },
    },
    400: invalidRequestResponse,
    409: {
      description: "Slug already taken",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const patchRoute = createRoute({
  method: "patch",
  path: "/services/{slug}",
  request: {
    params: SlugParamsSchema,
    body: { content: { "application/json": { schema: ServicePatchSchema } }, required: true },
  },
  responses: {
    200: { description: "Updated", content: { "application/json": { schema: ServiceViewSchema } } },
    400: invalidRequestResponse,
    404: notFound,
    409: editRefused,
  },
});

const stateRoute = createRoute({
  method: "post",
  path: "/services/{slug}/state",
  request: {
    params: SlugParamsSchema,
    body: {
      content: { "application/json": { schema: z.object({ to: z.enum(["active", "inactive"]) }) } },
      required: true,
    },
  },
  responses: {
    200: {
      description: "The service in the asked state",
      content: { "application/json": { schema: ServiceViewSchema } },
    },
    400: invalidRequestResponse,
    404: notFound,
  },
});

const deleteRoute = createRoute({
  method: "delete",
  path: "/services/{slug}",
  request: { params: SlugParamsSchema },
  responses: {
    204: { description: "Deleted" },
    400: invalidRequestResponse,
    404: notFound,
    409: {
      description: "The service was activated; it can only be deactivated",
      content: {
        "application/json": { schema: z.object({ error: z.literal("service_activated") }) },
      },
    },
  },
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
    409: {
      description: "The bundle would change frozen fields of activated services",
      content: {
        "application/json": {
          schema: z.object({
            error: z.literal("service_frozen"),
            services: z.array(z.object({ slug: z.string(), fields: FrozenFieldsSchema })),
          }),
        },
      },
    },
  },
});

/** Dashboard routes for the services leads are qualified against. */
export function serviceRoutes(db: Db, now: () => Date = () => new Date()) {
  return newRouter<SessionEnv>()

    .openapi(listRoute, async (c) => c.json(await listServices(db), 200))

    .openapi(createServiceRoute, async (c) => {
      const out = await createServiceCommand(db, c.req.valid("json"), webActor(c.var.user), now());
      if ("ok" in out) return c.json(out.service, out.unchanged ? 200 : 201);
      if (out.error === "name_taken") {
        return c.json({ error: "invalid_request" as const, issues: out.issues }, 400);
      }
      return c.json({ error: "slug_taken" }, 409);
    })

    .openapi(exportRoute, async (c) => {
      c.header("Content-Disposition", 'attachment; filename="willy-services.json"');
      const views = await listServices(db);
      return c.json(
        {
          kind: "willy.services" as const,
          version: 2 as const,
          exportedAt: new Date().toISOString(),
          services: views.map(
            (view) =>
              Object.fromEntries(SERVICE_FIELDS.map((f) => [f, view[f]])) as z.infer<
                typeof ServiceSchema
              >,
          ),
        },
        200,
      );
    })

    .openapi(importRoute, async (c) => {
      const bundle = c.req.valid("json");
      const imported = await importServices(db, bundle.services, webActor(c.var.user), now());
      if ("frozen" in imported) {
        return c.json({ error: "service_frozen" as const, services: imported.frozen }, 409);
      }
      if ("nameIssues" in imported) {
        return c.json({ error: "invalid_request" as const, issues: imported.nameIssues }, 400);
      }
      return c.json(imported, 200);
    })

    .openapi(patchRoute, async (c) => {
      const { slug } = c.req.valid("param");
      const { basedOn, ...patch } = c.req.valid("json");
      const out = await editService(db, slug, patch, basedOn, webActor(c.var.user), now());
      if ("ok" in out) return c.json(out.service, 200);
      switch (out.error) {
        case "name_taken":
          return c.json({ error: "invalid_request" as const, issues: out.issues }, 400);
        case "changed_since":
        case "service_frozen":
          return c.json(out, 409);
        default:
          return c.json({ error: "not_found" }, 404);
      }
    })

    .openapi(stateRoute, async (c) => {
      const { slug } = c.req.valid("param");
      const { to } = c.req.valid("json");
      const out = await setServiceState(db, slug, to, webActor(c.var.user), now());
      if ("ok" in out && out.service) return c.json(out.service, 200);
      return c.json({ error: "not_found" }, 404);
    })

    .openapi(deleteRoute, async (c) => {
      const { slug } = c.req.valid("param");
      const out = await setServiceState(db, slug, "deleted", webActor(c.var.user), now());
      if (!("ok" in out)) return c.json({ error: "service_activated" as const }, 409);
      if (out.unchanged) return c.json({ error: "not_found" }, 404);
      return c.body(null, 204);
    });
}
