import { createRoute, z } from "@hono/zod-openapi";
import {
  FlagCountsSchema,
  LeadCardPageSchema,
  LeadDetailSchema,
  LeadListSchema,
  LeadStatusSchema,
  LeadSummarySchema,
  OlderIncludeSchema,
  RegionSchema,
  RequalifyResultSchema,
  TransitionPageSchema,
  TransitionRequestSchema,
  TransitionSchema,
  VerdictSchema,
} from "@willy/shared";
import { eq, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { companies, signalFlags } from "../db/schema";
import { ErrorSchema, invalidRequestResponse, newRouter } from "../http";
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
  UnknownServiceError,
} from "./errors";
import { listTransitions } from "./history";
import { transitionLead } from "./lifecycle";
import { leadSummary, listContacted, listInTalks, listOlder, listReady } from "./lists";
import { getLead, listLeads } from "./read";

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
const conflict = json("The action is not allowed in the lead's state", ErrorSchema);

const QuerySchema = z.object({
  service: z.string().optional(),
  region: RegionSchema.optional(),
  status: z
    .string()
    .transform((s) => s.split(","))
    .pipe(z.array(LeadStatusSchema).min(1))
    .optional(),
  reason: VerdictSchema.optional(),
  cursor: z.string().optional(),
});

const SearchQuerySchema = z.object({
  q: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z.string().trim().optional(),
  ),
});
const BoardQuerySchema = PageQuerySchema.extend(SearchQuerySchema.shape);
const OlderQuerySchema = BoardQuerySchema.extend({
  include: z
    .string()
    .transform((s) => s.split(",").filter((part) => part !== ""))
    .pipe(z.array(OlderIncludeSchema))
    .default([]),
});
const SummaryQuerySchema = SearchQuerySchema.extend({ since: cursorDatetime.optional() });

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
const readyRoute = boardRoute("/leads/ready", "Ready leads, best score first", BoardQuerySchema);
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

const listRoute = createRoute({
  method: "get",
  path: "/leads",
  request: { query: QuerySchema },
  responses: { 200: json("The queue", LeadListSchema), 400: invalidRequestResponse },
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

const transitionsRoute = createRoute({
  method: "get",
  path: "/leads/{companyId}/transitions",
  request: { params: ParamsSchema, query: PageQuerySchema },
  responses: {
    200: json("The lead's status history, newest first", TransitionPageSchema),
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
    400: json("Invalid request or an unknown service", ErrorSchema),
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
    200: json("Fresh fits queued", RequalifyResultSchema),
    400: invalidRequestResponse,
    404: notFound,
    409: conflict,
  },
});

const flagCountsRoute = createRoute({
  method: "get",
  path: "/signals/flag-counts",
  responses: { 200: json("Flags per signal type, across all companies", FlagCountsSchema) },
});

/** Dashboard routes for the lead queue, a lead's detail, its moves and its actions. */
export function leadRoutes(db: Db, now: () => Date = () => new Date()) {
  return newRouter()

    .openapi(listRoute, async (c) => c.json(await listLeads(db, c.req.valid("query"), now()), 200))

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
      const { q, since } = c.req.valid("query");
      return c.json(
        await leadSummary(db, { q, since: since ? new Date(since) : undefined }, now()),
        200,
      );
    })

    .openapi(detailRoute, async (c) => {
      const lead = await getLead(db, c.req.valid("param").companyId, now());
      return lead ? c.json(lead, 200) : c.json({ error: "not_found" }, 404);
    })

    .openapi(transitionsRoute, async (c) => {
      const { companyId } = c.req.valid("param");
      const [company] = await db
        .select({ id: companies.id })
        .from(companies)
        .where(eq(companies.id, companyId));
      if (!company) return c.json({ error: "not_found" }, 404);
      return c.json(await listTransitions(db, companyId, c.req.valid("query")), 200);
    })

    .openapi(transitionRoute, async (c) => {
      const companyId = c.req.valid("param").companyId;
      try {
        return c.json(await transitionLead(db, companyId, c.req.valid("json"), now()), 201);
      } catch (err) {
        if (err instanceof LeadNotFoundError) return c.json({ error: "not_found" }, 404);
        if (err instanceof UnknownServiceError) return c.json({ error: "unknown_service" }, 400);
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
        await setFlag(db, c.req.valid("param").companyId, signalKey, flagged, now());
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
        return c.json(await requalifyLead(db, c.req.valid("param").companyId, service, now()), 200);
      } catch (err) {
        if (err instanceof LeadNotFoundError || err instanceof ServiceNotFoundError) {
          return c.json({ error: "not_found" }, 404);
        }
        if (err instanceof RulesDisqualifiedError) {
          return c.json({ error: "rules_disqualified" }, 409);
        }
        if (err instanceof DoNotContactPermanentError) {
          return c.json({ error: "do_not_contact" }, 409);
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
