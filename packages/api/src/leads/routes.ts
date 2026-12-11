import { createRoute, z } from "@hono/zod-openapi";
import {
  LeadCardPageSchema,
  LeadDetailSchema,
  LeadReadinessSchema,
  LeadStatusSchema,
  LeadSummarySchema,
  OlderIncludeSchema,
  ReadyQuerySchema,
  TransitionRequestSchema,
  TransitionSchema,
} from "@willy/shared";
import type { Db } from "../db/client";
import { ErrorSchema, invalidRequestResponse, newRouter, type SessionEnv } from "../http";
import { asOfHeader } from "../live/as-of";
import { cursorDatetime, PageQuerySchema } from "../pagination";
import {
  DoNotContactPermanentError,
  LeadNotFoundError,
  NoChangeError,
  StatusConflictError,
  UnactivatedServiceError,
  UnknownServiceError,
} from "./errors";
import { transitionLead } from "./lifecycle";
import { leadSummary, listContacted, listInTalks, listOlder, listReady } from "./lists";
import { getLead } from "./read";
import { leadReadiness } from "./readiness";

const json = <T extends z.ZodType>(description: string, schema: T) => ({
  description,
  content: { "application/json": { schema } },
});
const body = <T extends z.ZodType>(schema: T) => ({
  content: { "application/json": { schema } },
  required: true as const,
});
const ParamsSchema = z.object({ companyId: z.uuid() });
const notFound = json("Lead or service not found", ErrorSchema);

const BoardQuerySchema = PageQuerySchema.extend({ q: ReadyQuerySchema.shape.q });
const ReadyPageQuerySchema = PageQuerySchema.extend(ReadyQuerySchema.shape);
const OlderQuerySchema = BoardQuerySchema.extend({
  include: z
    .string()
    .transform((s) => s.split(",").filter((part) => part !== ""))
    .pipe(z.array(OlderIncludeSchema))
    .default([]),
  cutoff: ReadyQuerySchema.shape.cutoff,
});
const SummaryQuerySchema = ReadyQuerySchema.extend({ since: cursorDatetime.optional() });

const boardRoute = <P extends string, Q extends typeof BoardQuerySchema>(
  path: P,
  description: string,
  query: Q,
) =>
  createRoute({
    method: "get",
    path,
    request: { query },
    responses: { 200: json(description, LeadCardPageSchema), 400: invalidRequestResponse },
  });
const readyRoute = boardRoute(
  "/leads/ready",
  "Ready leads: moved there by a person, or new with a best score at the cutoff; the best score first",
  ReadyPageQuerySchema,
);
const contactedRoute = boardRoute(
  "/leads/contacted",
  "Contacted leads, newest change first",
  BoardQuerySchema,
);
const inTalksRoute = boardRoute(
  "/leads/in-talks",
  "Talking leads, then replied ones",
  BoardQuerySchema,
);
const olderRoute = boardRoute(
  "/leads/older",
  "Closed leads and the toggled groups",
  OlderQuerySchema,
);

const summaryRoute = createRoute({
  method: "get",
  path: "/leads/summary",
  request: { query: SummaryQuerySchema },
  responses: { 200: json("Counts for the board", LeadSummarySchema), 400: invalidRequestResponse },
});

const detailRoute = createRoute({
  method: "get",
  path: "/leads/{companyId}",
  request: { params: ParamsSchema },
  responses: {
    200: json("One lead", LeadDetailSchema),
    400: invalidRequestResponse,
    404: notFound,
  },
});

const readinessRoute = createRoute({
  method: "get",
  path: "/leads/{companyId}/readiness",
  request: { params: ParamsSchema },
  responses: {
    200: json("The lead's latest readiness per active service", LeadReadinessSchema),
    400: invalidRequestResponse,
    404: json("Lead not found", ErrorSchema),
  },
});

const transitionRoute = createRoute({
  method: "post",
  path: "/leads/{companyId}/transitions",
  request: { params: ParamsSchema, body: body(TransitionRequestSchema) },
  responses: {
    201: json("The move's history row", TransitionSchema),
    400: json(
      "Invalid request, an unknown service, or services that were never activated",
      z.union([
        ErrorSchema,
        z.object({ error: z.literal("service_not_activated"), services: z.array(z.string()) }),
      ]),
    ),
    404: notFound,
    409: json(
      "The lead cannot make this move",
      z.union([
        z.object({ error: z.enum(["do_not_contact_permanent", "no_change"]) }),
        z.object({ error: z.literal("status_conflict"), status: LeadStatusSchema }),
      ]),
    ),
  },
});

/** Dashboard routes for the lead queue, a lead's detail and its moves. */
export function leadRoutes(db: Db, now: () => Date = () => new Date()) {
  const asOf = asOfHeader(db);
  const router = newRouter<SessionEnv>();
  for (const path of [
    "/leads/ready",
    "/leads/contacted",
    "/leads/in-talks",
    "/leads/older",
    "/leads/:companyId{[0-9a-f-]{36}}",
    "/leads/:companyId{[0-9a-f-]{36}}/readiness",
  ]) {
    router.use(path, asOf);
  }
  return router

    .openapi(readyRoute, async (c) => c.json(await listReady(db, c.req.valid("query"), now()), 200))

    .openapi(contactedRoute, async (c) =>
      c.json(await listContacted(db, c.req.valid("query"), now()), 200),
    )

    .openapi(inTalksRoute, async (c) =>
      c.json(await listInTalks(db, c.req.valid("query"), now()), 200),
    )

    .openapi(olderRoute, async (c) => {
      return c.json(await listOlder(db, c.req.valid("query"), now()), 200);
    })

    .openapi(summaryRoute, async (c) => {
      const { q, since, foundBy, cutoff } = c.req.valid("query");
      return c.json(
        await leadSummary(
          db,
          { q, foundBy, cutoff, since: since ? new Date(since) : undefined },
          now(),
        ),
        200,
      );
    })

    .openapi(detailRoute, async (c) => {
      const lead = await getLead(db, c.req.valid("param").companyId, now());
      return lead ? c.json(lead, 200) : c.json({ error: "not_found" }, 404);
    })

    .openapi(readinessRoute, async (c) => {
      const readiness = await leadReadiness(db, c.req.valid("param").companyId);
      return readiness ? c.json(readiness, 200) : c.json({ error: "not_found" }, 404);
    })

    .openapi(transitionRoute, async (c) => {
      const companyId = c.req.valid("param").companyId;
      try {
        const request = c.req.valid("json");
        return c.json(await transitionLead(db, companyId, request, now(), c.var.user.id), 201);
      } catch (err) {
        if (err instanceof LeadNotFoundError) return c.json({ error: "not_found" }, 404);
        if (err instanceof UnknownServiceError) return c.json({ error: "unknown_service" }, 400);
        if (err instanceof UnactivatedServiceError) {
          return c.json({ error: "service_not_activated" as const, services: err.slugs }, 400);
        }
        if (err instanceof DoNotContactPermanentError) {
          return c.json({ error: "do_not_contact_permanent" as const }, 409);
        }
        if (err instanceof NoChangeError) return c.json({ error: "no_change" as const }, 409);
        if (err instanceof StatusConflictError) {
          return c.json({ error: "status_conflict" as const, status: err.current }, 409);
        }
        throw err;
      }
    });
}
