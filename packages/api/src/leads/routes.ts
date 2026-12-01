import { createRoute, z } from "@hono/zod-openapi";
import {
  FlagCountsSchema,
  LeadDetailSchema,
  LeadListSchema,
  LegacyLeadStatusSchema,
  ManualStatusSchema,
  RegionSchema,
  RequalifyResultSchema,
  StatusReasonSchema,
} from "@willy/shared";
import { sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { signalFlags } from "../db/schema";
import { ErrorSchema, invalidRequestResponse, newRouter } from "../http";
import {
  DoNotContactPermanentError,
  LeadNotFoundError,
  RulesDisqualifiedError,
  requalifyLead,
  ServiceNotFoundError,
  setFlag,
  setManualStatus,
  UnknownSignalError,
} from "./actions";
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
    .pipe(z.array(LegacyLeadStatusSchema).min(1))
    .optional(),
  reason: StatusReasonSchema.unwrap().optional(),
  cursor: z.string().optional(),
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

const statusRoute = createRoute({
  method: "put",
  path: "/leads/{companyId}/status",
  request: {
    params: ParamsSchema,
    body: body(
      z.object({ status: ManualStatusSchema.nullable(), reason: z.string().max(500).optional() }),
    ),
  },
  responses: {
    204: { description: "Status set" },
    400: invalidRequestResponse,
    404: notFound,
    409: conflict,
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

/** Dashboard routes for the lead queue, a lead's detail and its manual actions. */
export function leadRoutes(db: Db, now: () => Date = () => new Date()) {
  return newRouter()

    .openapi(listRoute, async (c) => c.json(await listLeads(db, c.req.valid("query"), now()), 200))

    .openapi(detailRoute, async (c) => {
      const lead = await getLead(db, c.req.valid("param").companyId, now());
      return lead ? c.json(lead, 200) : c.json({ error: "not_found" }, 404);
    })

    .openapi(statusRoute, async (c) => {
      const { status, reason } = c.req.valid("json");
      try {
        await setManualStatus(db, c.req.valid("param").companyId, status, reason ?? null, now());
        return c.body(null, 204);
      } catch (err) {
        if (err instanceof LeadNotFoundError) return c.json({ error: "not_found" }, 404);
        if (err instanceof DoNotContactPermanentError) {
          return c.json({ error: "do_not_contact_permanent" }, 409);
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
