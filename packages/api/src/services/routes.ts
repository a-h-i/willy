import { createRoute, z } from "@hono/zod-openapi";
import {
  FROZEN_SERVICE_FIELDS,
  RulePreviewRequestSchema,
  ServiceEvaluationViewSchema,
  ServicePatchSchema,
  ServiceRequalifyResultSchema,
  ServiceSchema,
  ServicesBundleSchema,
  ServiceViewSchema,
} from "@willy/shared";
import { checkRules } from "@willy/shared/cel";
import type { Db } from "../db/client";
import { ErrorSchema, invalidRequestResponse, invalidRuleResponse, newRouter } from "../http";
import { requalifyService, ServiceNotFoundError } from "../leads/actions";
import { bumpRankEpoch } from "../settings/repo";
import { previewRules } from "./preview";
import {
  createService,
  deleteService,
  importServices,
  listServices,
  patchService,
  ServiceSlugTakenError,
} from "./repo";

/** The checker's complaints about a service's rules, as an `invalid_rule` body, or null when they pass. */
function ruleIssues(rules: Parameters<typeof checkRules>[0], prefix: (string | number)[] = []) {
  const issues = checkRules(rules).map((i) => ({ ...i, path: [...prefix, ...i.path] }));
  return issues.length > 0 ? { error: "invalid_rule" as const, issues } : null;
}

const SlugParamsSchema = z.object({ slug: z.string() });
const notFound = {
  description: "Service not found",
  content: { "application/json": { schema: ErrorSchema } },
};

const FrozenFieldsSchema = z.array(z.enum(FROZEN_SERVICE_FIELDS));
const serviceFrozen = {
  description: "The service was activated; its frozen fields cannot change",
  content: {
    "application/json": {
      schema: z.object({ error: z.literal("service_frozen"), fields: FrozenFieldsSchema }),
    },
  },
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
    body: { content: { "application/json": { schema: ServiceSchema } }, required: true },
  },
  responses: {
    201: {
      description: "Created as an inactive draft",
      content: { "application/json": { schema: ServiceViewSchema } },
    },
    400: invalidRuleResponse,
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
    400: invalidRuleResponse,
    404: notFound,
    409: serviceFrozen,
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
    400: invalidRuleResponse,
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

const previewRoute = createRoute({
  method: "post",
  path: "/services/{slug}/rules/preview",
  request: {
    params: SlugParamsSchema,
    body: { content: { "application/json": { schema: RulePreviewRequestSchema } }, required: true },
  },
  responses: {
    200: {
      description: "The company's evaluation against the unsaved rules",
      content: { "application/json": { schema: ServiceEvaluationViewSchema } },
    },
    400: invalidRuleResponse,
    404: notFound,
  },
});

const requalifyRoute = createRoute({
  method: "post",
  path: "/services/{slug}/requalify",
  request: { params: SlugParamsSchema },
  responses: {
    200: {
      description: "Fresh fits queued for the service's affected leads",
      content: { "application/json": { schema: ServiceRequalifyResultSchema } },
    },
    400: invalidRequestResponse,
    404: notFound,
  },
});

/** Dashboard routes for the services leads are qualified against. */
export function serviceRoutes(db: Db, now: () => Date = () => new Date()) {
  return newRouter()

    .openapi(listRoute, async (c) => c.json(await listServices(db), 200))

    .openapi(createServiceRoute, async (c) => {
      const input = c.req.valid("json");
      const invalid = ruleIssues(input.rules);
      if (invalid) return c.json(invalid, 400);
      try {
        const created = await createService(db, input);
        await bumpRankEpoch(db, now());
        return c.json(created, 201);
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
          services: (await listServices(db)).map(({ activatedAt: _, ...service }) => service),
        },
        200,
      );
    })

    .openapi(importRoute, async (c) => {
      const bundle = c.req.valid("json");
      for (const [i, service] of bundle.services.entries()) {
        const invalid = ruleIssues(service.rules, ["services", i]);
        if (invalid) return c.json(invalid, 400);
      }
      const imported = await importServices(db, bundle.services, bundle.version, now());
      if ("frozen" in imported) {
        return c.json({ error: "service_frozen" as const, services: imported.frozen }, 409);
      }
      await bumpRankEpoch(db, now());
      return c.json(imported, 200);
    })

    .openapi(patchRoute, async (c) => {
      const { slug } = c.req.valid("param");
      const patch = c.req.valid("json");
      const invalid = patch.rules ? ruleIssues(patch.rules) : null;
      if (invalid) return c.json(invalid, 400);
      const updated = await patchService(db, slug, patch, now());
      if (updated === "not_found") return c.json({ error: "not_found" }, 404);
      if ("frozen" in updated) {
        return c.json({ error: "service_frozen" as const, fields: updated.frozen }, 409);
      }
      await bumpRankEpoch(db, now());
      return c.json(updated, 200);
    })

    .openapi(previewRoute, async (c) => {
      const { slug } = c.req.valid("param");
      const body = c.req.valid("json");
      const invalid = ruleIssues(body.rules);
      if (invalid) return c.json(invalid, 400);
      const view = await previewRules(db, slug, body, now());
      return view ? c.json(view, 200) : c.json({ error: "not_found" }, 404);
    })

    .openapi(requalifyRoute, async (c) => {
      try {
        const result = await requalifyService(db, c.req.valid("param").slug, now());
        const counts = new Map<"running", number>();
        for (const s of result.skipped) counts.set(s.reason, (counts.get(s.reason) ?? 0) + 1);
        const skipped = [...counts].map(([reason, count]) => ({ reason, count }));
        return c.json({ queued: result.queued, skipped }, 200);
      } catch (err) {
        if (err instanceof ServiceNotFoundError) return c.json({ error: "not_found" }, 404);
        throw err;
      }
    })

    .openapi(deleteRoute, async (c) => {
      const outcome = await deleteService(db, c.req.valid("param").slug);
      if (outcome === "not_found") return c.json({ error: "not_found" }, 404);
      if (outcome === "activated") return c.json({ error: "service_activated" as const }, 409);
      await bumpRankEpoch(db, now());
      return c.body(null, 204);
    });
}
