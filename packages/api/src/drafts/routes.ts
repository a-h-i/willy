import { createRoute, z } from "@hono/zod-openapi";
import {
  ContactRoleSchema,
  DraftSaveRequestSchema,
  DraftSaveResultSchema,
  DraftVersionsSchema,
  LeadSlotsSchema,
} from "@willy/shared";
import type { Db } from "../db/client";
import { ErrorSchema, invalidRequestResponse, newRouter, type SessionEnv } from "../http";
import { WEB_VIA } from "../offer/actor";
import { draftVersions, saveDraft } from "./save";
import { leadSlots } from "./slots";

const LeadParamsSchema = z.object({ companyId: z.uuid() });

const InvalidSchema = z.object({
  error: z.literal("invalid"),
  issues: z.array(
    z.object({ path: z.array(z.union([z.string(), z.number()])), message: z.string() }),
  ),
});

const notFound = {
  description: "Lead or service not found",
  content: {
    "application/json": {
      schema: ErrorSchema.extend({ what: z.enum(["lead", "service"]) }),
    },
  },
};

const saved = (description: string) => ({
  description,
  content: { "application/json": { schema: DraftSaveResultSchema } },
});

const saveRoute = createRoute({
  method: "post",
  path: "/leads/{companyId}/drafts",
  request: {
    params: LeadParamsSchema,
    body: { content: { "application/json": { schema: DraftSaveRequestSchema } }, required: true },
  },
  responses: {
    201: saved("A new version of the slot"),
    200: saved("The current version, unchanged"),
    400: {
      description: "Request failed validation",
      content: {
        "application/json": {
          schema: z.union([
            invalidRequestResponse.content["application/json"].schema,
            InvalidSchema,
          ]),
        },
      },
    },
    404: notFound,
    409: {
      description: "The contact is not the lead's",
      content: { "application/json": { schema: ErrorSchema } },
    },
    413: {
      description: "The channels are over 64 KB",
      content: { "application/json": { schema: ErrorSchema.extend({ bytes: z.number() }) } },
    },
  },
});

const slotsRoute = createRoute({
  method: "get",
  path: "/leads/{companyId}/drafts",
  request: { params: LeadParamsSchema },
  responses: {
    200: {
      description: "The lead's suggested draft slots and the ones that hold versions",
      content: { "application/json": { schema: LeadSlotsSchema } },
    },
    400: invalidRequestResponse,
    404: {
      description: "Lead not found",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const versionsRoute = createRoute({
  method: "get",
  path: "/leads/{companyId}/drafts/versions",
  request: {
    params: LeadParamsSchema,
    query: z.object({
      service: z.string().min(1),
      role: ContactRoleSchema,
      cursor: z.string().min(1).max(600).optional(),
      limit: z.coerce.number().int().min(1).max(20).default(20),
    }),
  },
  responses: {
    200: {
      description: "The slot's versions, newest first",
      content: { "application/json": { schema: DraftVersionsSchema } },
    },
    400: invalidRequestResponse,
    404: notFound,
  },
});

/** Saving a lead's drafts, reading its slots and a slot's versions. */
export function draftRoutes(db: Db, now: () => Date = () => new Date()) {
  return newRouter<SessionEnv>()
    .openapi(saveRoute, async (c) => {
      const actor = { userId: c.var.user.id, via: WEB_VIA };
      const out = await saveDraft(
        db,
        c.req.valid("param").companyId,
        c.req.valid("json"),
        actor,
        now(),
      );
      if ("ok" in out) {
        const { ok: _, ...result } = out;
        return c.json(result, out.unchanged ? 200 : 201);
      }
      if (out.error === "not_found") return c.json(out, 404);
      if (out.error === "invalid") return c.json(out, 400);
      if (out.error === "too_large") return c.json(out, 413);
      return c.json(out, 409);
    })

    .openapi(slotsRoute, async (c) => {
      const slots = await leadSlots(db, c.req.valid("param").companyId, now());
      return slots ? c.json(slots, 200) : c.json({ error: "not_found" }, 404);
    })

    .openapi(versionsRoute, async (c) => {
      const { companyId } = c.req.valid("param");
      const { service, role, cursor, limit } = c.req.valid("query");
      const out = await draftVersions(db, companyId, service, role, cursor, limit);
      return "error" in out ? c.json(out, 404) : c.json(out, 200);
    });
}
