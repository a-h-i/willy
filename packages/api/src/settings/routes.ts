import { createRoute, type z } from "@hono/zod-openapi";
import { LeadSettingsPatchSchema, LeadSettingsSchema } from "@willy/shared";
import type { Db } from "../db/client";
import { invalidRequestResponse, newRouter } from "../http";
import { getLeadSettings, putLeadSettings } from "./repo";

const json = <T extends z.ZodType>(description: string, schema: T) => ({
  description,
  content: { "application/json": { schema } },
});
const body = <T extends z.ZodType>(schema: T) => ({
  content: { "application/json": { schema } },
  required: true as const,
});

const getLeadsRoute = createRoute({
  method: "get",
  path: "/settings/leads",
  responses: { 200: json("Lead settings", LeadSettingsSchema) },
});

const putLeadsRoute = createRoute({
  method: "put",
  path: "/settings/leads",
  request: { body: body(LeadSettingsPatchSchema) },
  responses: { 200: json("Saved", LeadSettingsSchema), 400: invalidRequestResponse },
});

/** Dashboard routes for the lead settings. */
export function settingsRoutes(db: Db) {
  return newRouter()
    .openapi(getLeadsRoute, async (c) => c.json(await getLeadSettings(db), 200))

    .openapi(putLeadsRoute, async (c) => {
      return c.json(await putLeadSettings(db, c.req.valid("json")), 200);
    });
}
