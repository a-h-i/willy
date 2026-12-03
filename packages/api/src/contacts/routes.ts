import { createRoute, z } from "@hono/zod-openapi";
import {
  ContactChangeResultSchema,
  ContactCreateSchema,
  ContactFieldsSchema,
  ContactSaveResultSchema,
  ContactsViewSchema,
  ContactUrlVerifySchema,
} from "@willy/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../db/client";
import { contacts } from "../db/schema";
import { ErrorSchema, invalidRequestResponse, newRouter, type SessionEnv } from "../http";
import { type Actor, WEB_VIA } from "../offer/actor";
import { listContacts } from "./read";
import { hideContact, markUrlVerified, saveContact, unhideContact } from "./save";

const webActor = (user: { id: string }): Actor => ({ userId: user.id, via: WEB_VIA });

const InvalidSchema = z.object({
  error: z.literal("invalid"),
  issues: z.array(
    z.object({ path: z.array(z.union([z.string(), z.number()])), message: z.string() }),
  ),
});
const ConflictSchema = z.object({ error: z.string(), contactId: z.uuid().optional() });

const notFound = (description: string) => ({
  description,
  content: { "application/json": { schema: ErrorSchema } },
});
const saved = (description: string) => ({
  description,
  content: { "application/json": { schema: ContactSaveResultSchema } },
});
const saveResponses = {
  400: {
    description: "Request failed validation",
    content: {
      "application/json": {
        schema: z.union([invalidRequestResponse.content["application/json"].schema, InvalidSchema]),
      },
    },
  },
  409: {
    description:
      "The contact is hidden, its name is taken, it belongs to another lead or it needs a URL",
    content: { "application/json": { schema: ConflictSchema } },
  },
};
const changed = {
  description: "Changed, or already in that state",
  content: { "application/json": { schema: ContactChangeResultSchema } },
};

const IdParamsSchema = z.object({ id: z.uuid() });
const json = <T extends z.ZodType>(schema: T) => ({
  body: { content: { "application/json": { schema } }, required: true },
});

const listRoute = createRoute({
  method: "get",
  path: "/leads/{companyId}/contacts",
  request: { params: z.object({ companyId: z.uuid() }) },
  responses: {
    200: {
      description: "The lead's contacts, proposed addressees first",
      content: { "application/json": { schema: ContactsViewSchema } },
    },
    400: invalidRequestResponse,
    404: notFound("Lead not found"),
  },
});

const createRouteDef = createRoute({
  method: "post",
  path: "/leads/{companyId}/contacts",
  request: { params: z.object({ companyId: z.uuid() }), ...json(ContactCreateSchema) },
  responses: {
    201: saved("The contact was created"),
    200: saved("The contact merged into the visible contact of the same name"),
    404: notFound("Lead not found"),
    ...saveResponses,
  },
});

const patchRoute = createRoute({
  method: "patch",
  path: "/contacts/{id}",
  request: { params: IdParamsSchema, ...json(ContactFieldsSchema) },
  responses: {
    200: saved("The contact after the edit"),
    404: notFound("Contact not found"),
    ...saveResponses,
  },
});

const verifyRoute = createRoute({
  method: "post",
  path: "/contacts/{id}/urls/verify",
  request: { params: IdParamsSchema, ...json(ContactUrlVerifySchema) },
  responses: {
    200: changed,
    400: invalidRequestResponse,
    404: notFound("Contact or URL not found"),
  },
});

const stateRoute = <P extends string>(path: P) =>
  createRoute({
    method: "post",
    path,
    request: { params: IdParamsSchema },
    responses: { 200: changed, 400: invalidRequestResponse, 404: notFound("Contact not found") },
  });

/** The lead's contacts and the writes on them. */
export function contactRoutes(db: Db, now: () => Date = () => new Date()) {
  return newRouter<SessionEnv>()
    .openapi(listRoute, async (c) => {
      const view = await listContacts(db, c.req.valid("param").companyId, now());
      return view ? c.json(view, 200) : c.json({ error: "not_found" }, 404);
    })

    .openapi(createRouteDef, async (c) => {
      const { companyId } = c.req.valid("param");
      const out = await saveContact(
        db,
        companyId,
        c.req.valid("json"),
        webActor(c.var.user),
        now(),
      );
      if ("ok" in out) {
        const { ok: _, ...result } = out;
        return out.created ? c.json(result, 201) : c.json(result, 200);
      }
      if (out.error === "not_found") return c.json(out, 404);
      if (out.error === "invalid") return c.json(out, 400);
      return c.json(out, 409);
    })

    .openapi(patchRoute, async (c) => {
      const { id } = c.req.valid("param");
      const [owner] = await db
        .select({ companyId: contacts.companyId })
        .from(contacts)
        .where(eq(contacts.id, id));
      if (!owner) return c.json({ error: "not_found" }, 404);
      const input = { ...c.req.valid("json"), contactId: id };
      const out = await saveContact(db, owner.companyId, input, webActor(c.var.user), now());
      if ("ok" in out) {
        const { ok: _, ...result } = out;
        return c.json(result, 200);
      }
      if (out.error === "not_found") return c.json(out, 404);
      if (out.error === "invalid") return c.json(out, 400);
      return c.json(out, 409);
    })

    .openapi(verifyRoute, async (c) => {
      const { id } = c.req.valid("param");
      const { url } = c.req.valid("json");
      const out = await markUrlVerified(db, id, url, webActor(c.var.user), now());
      return "ok" in out ? c.json({ unchanged: out.unchanged }, 200) : c.json(out, 404);
    })

    .openapi(stateRoute("/contacts/{id}/hide"), async (c) => {
      const out = await hideContact(db, c.req.valid("param").id, webActor(c.var.user), now());
      return "ok" in out ? c.json({ unchanged: out.unchanged }, 200) : c.json(out, 404);
    })

    .openapi(stateRoute("/contacts/{id}/unhide"), async (c) => {
      const out = await unhideContact(db, c.req.valid("param").id, webActor(c.var.user), now());
      return "ok" in out ? c.json({ unchanged: out.unchanged }, 200) : c.json(out, 404);
    });
}
