import { createRoute, z } from "@hono/zod-openapi";
import { ContactsViewSchema } from "@willy/shared";
import type { Db } from "../db/client";
import { ErrorSchema, invalidRequestResponse, newRouter, type SessionEnv } from "../http";
import { listContacts } from "./read";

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
    404: {
      description: "Lead not found",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

export function contactRoutes(db: Db, now: () => Date = () => new Date()) {
  return newRouter<SessionEnv>().openapi(listRoute, async (c) => {
    const view = await listContacts(db, c.req.valid("param").companyId, now());
    return view ? c.json(view, 200) : c.json({ error: "not_found" }, 404);
  });
}
