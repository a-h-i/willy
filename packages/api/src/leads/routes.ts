import { createRoute, z } from "@hono/zod-openapi";
import {
  FitHistoryPageSchema,
  FlagCountsSchema,
  LeadCardPageSchema,
  LeadDetailSchema,
  LeadStatusSchema,
  LeadSummarySchema,
  OlderIncludeSchema,
  READY_FILTER_MAX,
  RequalifyResultSchema,
  ServiceSlugSchema,
  SourceIdSchema,
  TransitionRequestSchema,
  TransitionSchema,
} from "@willy/shared";
import { sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { signalFlags } from "../db/schema";
import { ErrorSchema, invalidRequestResponse, newRouter, type SessionEnv } from "../http";
import { type IssueRecorder, noIssues } from "../issues/record";
import { asOfHeader } from "../live/as-of";
import { cursorDatetime, PageQuerySchema } from "../pagination";
import {
  RulesDisqualifiedError,
  requalifyLead,
  ServiceNotFoundError,
  setFlag,
  UnknownSignalError,
} from "./actions";
import {
  DoNotContactPermanentError,
  LeadNotFoundError,
  NoChangeError,
  StatusConflictError,
  UnactivatedServiceError,
  UnknownServiceError,
} from "./errors";
import { fitHistory } from "./fit-history";
import { transitionLead } from "./lifecycle";
import { leadSummary, listContacted, listInTalks, listOlder, listReady } from "./lists";
import { getLead } from "./read";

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

const SearchQuerySchema = z.object({
  q: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z.string().trim().optional(),
  ),
});
const BoardQuerySchema = PageQuerySchema.extend(SearchQuerySchema.shape);
const commaList = z.string().transform((s) => s.split(",").filter((part) => part !== ""));
const orNone = (list: string[] | undefined) => (list?.length ? list : undefined);
const ReadyFilterSchema = z.object({
  services: commaList
    .pipe(z.array(ServiceSlugSchema).max(READY_FILTER_MAX))
    .transform(orNone)
    .optional(),
  sources: commaList
    .pipe(z.array(SourceIdSchema).max(READY_FILTER_MAX))
    .transform(orNone)
    .optional(),
});
const ReadyQuerySchema = BoardQuerySchema.extend(ReadyFilterSchema.shape);
const OlderQuerySchema = BoardQuerySchema.extend({
  include: z
    .string()
    .transform((s) => s.split(",").filter((part) => part !== ""))
    .pipe(z.array(OlderIncludeSchema))
    .default([]),
});
const SummaryQuerySchema = SearchQuerySchema.extend({
  ...ReadyFilterSchema.shape,
  since: cursorDatetime.optional(),
});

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
const readyRoute = boardRoute("/leads/ready", "Ready leads, best score first", ReadyQuerySchema);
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

const FitHistoryParamsSchema = ParamsSchema.extend({ serviceSlug: ServiceSlugSchema });
const FitHistoryQuerySchema = z.object({
  offset: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(20).default(20),
});

const fitHistoryRoute = createRoute({
  method: "get",
  path: "/leads/{companyId}/fits/{serviceSlug}",
  request: { params: FitHistoryParamsSchema, query: FitHistoryQuerySchema },
  responses: {
    200: json("A service's fits, newest first", FitHistoryPageSchema),
    400: invalidRequestResponse,
    404: notFound,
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

const flagRoute = createRoute({
  method: "post",
  path: "/leads/{companyId}/flags",
  request: {
    params: ParamsSchema,
    body: body(z.object({ signalKey: z.string().min(1), flagged: z.boolean() })),
  },
  responses: {
    204: { description: "Flag set or cleared" },
    400: json("Invalid request or a signal the company does not have", ErrorSchema),
    404: notFound,
  },
});

const requalifyRoute = createRoute({
  method: "post",
  path: "/leads/{companyId}/requalify",
  request: {
    params: ParamsSchema,
    body: {
      content: { "application/json": { schema: z.object({ service: z.string().optional() }) } },
    },
  },
  responses: {
    200: json(
      "Fresh fits queued, after resetting a lead that is not a prospect",
      RequalifyResultSchema,
    ),
    400: invalidRequestResponse,
    404: notFound,
    409: json("The service's rules disqualify the lead", ErrorSchema),
  },
});

const flagCountsRoute = createRoute({
  method: "get",
  path: "/signals/flag-counts",
  responses: { 200: json("Flags per signal type, across all companies", FlagCountsSchema) },
});

/** Dashboard routes for the lead queue, a lead's detail, its moves and its actions. */
export function leadRoutes(
  db: Db,
  now: () => Date = () => new Date(),
  { issues = noIssues }: { issues?: IssueRecorder } = {},
) {
  const asOf = asOfHeader(db);
  const router = newRouter<SessionEnv>();
  for (const path of [
    "/leads/ready",
    "/leads/contacted",
    "/leads/in-talks",
    "/leads/older",
    "/leads/:companyId{[0-9a-f-]{36}}",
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
      const { q, since, services, sources } = c.req.valid("query");
      return c.json(
        await leadSummary(
          db,
          { q, services, sources, since: since ? new Date(since) : undefined },
          now(),
        ),
        200,
      );
    })

    .openapi(detailRoute, async (c) => {
      const lead = await getLead(db, c.req.valid("param").companyId, now());
      return lead ? c.json(lead, 200) : c.json({ error: "not_found" }, 404);
    })

    .openapi(fitHistoryRoute, async (c) => {
      const { companyId, serviceSlug } = c.req.valid("param");
      const { offset, limit } = c.req.valid("query");
      const page = await fitHistory(db, companyId, serviceSlug, offset, limit);
      return page ? c.json(page, 200) : c.json({ error: "not_found" }, 404);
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
    })

    .openapi(flagRoute, async (c) => {
      const { signalKey, flagged } = c.req.valid("json");
      try {
        await setFlag(
          db,
          c.req.valid("param").companyId,
          signalKey,
          flagged,
          now(),
          issues,
          c.var.log,
        );
        return c.body(null, 204);
      } catch (err) {
        if (err instanceof LeadNotFoundError) return c.json({ error: "not_found" }, 404);
        if (err instanceof UnknownSignalError) return c.json({ error: "unknown_signal" }, 400);
        throw err;
      }
    })

    .openapi(requalifyRoute, async (c) => {
      const service = c.req.valid("json")?.service;
      try {
        const companyId = c.req.valid("param").companyId;
        return c.json(await requalifyLead(db, companyId, service, now(), c.var.user.id), 200);
      } catch (err) {
        if (err instanceof LeadNotFoundError || err instanceof ServiceNotFoundError) {
          return c.json({ error: "not_found" }, 404);
        }
        if (err instanceof RulesDisqualifiedError) {
          return c.json({ error: "rules_disqualified" }, 409);
        }
        throw err;
      }
    })

    .openapi(flagCountsRoute, async (c) => {
      const rows = await db
        .select({ type: signalFlags.signalType, n: sql<number>`count(*)::int` })
        .from(signalFlags)
        .groupBy(signalFlags.signalType);
      return c.json(Object.fromEntries(rows.map((r) => [r.type, r.n])), 200);
    });
}
