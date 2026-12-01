import { createRoute, z } from "@hono/zod-openapi";
import {
  RulePreviewRequestSchema,
  ServiceEvaluationViewSchema,
  ServiceRequalifyResultSchema,
  ServiceSchema,
  ServicesBundleSchema,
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
  ServiceSlugTakenError,
  updateService,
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
    400: invalidRuleResponse,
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
    400: invalidRuleResponse,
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
    400: invalidRuleResponse,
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
          services: await listServices(db),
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
      const imported = await importServices(db, bundle.services, bundle.version);
      await bumpRankEpoch(db, now());
      return c.json(imported, 200);
    })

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
      const invalid = ruleIssues(body.rules);
      if (invalid) return c.json(invalid, 400);
      const updated = await updateService(db, slug, body);
      if (!updated) return c.json({ error: "not_found" }, 404);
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
      if (!(await deleteService(db, c.req.valid("param").slug))) {
        return c.json({ error: "not_found" }, 404);
      }
      await bumpRankEpoch(db, now());
      return c.body(null, 204);
    });
}
