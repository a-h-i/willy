import { createRoute, z } from "@hono/zod-openapi";
import {
  CustomerProfileFieldsSchema,
  CustomerProfilePatchSchema,
  CustomerProfileViewSchema,
  WhoWeAreViewSchema,
} from "@willy/shared";
import type { Db } from "../db/client";
import { ErrorSchema, invalidRequestResponse, newRouter, type SessionEnv } from "../http";
import { type Actor, WEB_VIA } from "./actor";
import { createProfile, deleteProfile, editProfile, listProfiles } from "./profiles";
import { getWhoWeAre, setWhoWeAre } from "./who-we-are";

const webActor = (user: { id: string }): Actor => ({ userId: user.id, via: WEB_VIA });

const InvalidSchema = z.object({
  error: z.literal("invalid"),
  issues: z.array(
    z.object({ path: z.array(z.union([z.string(), z.number()])), message: z.string() }),
  ),
});
const ChangedSinceSchema = z.object({
  error: z.literal("changed_since"),
  by: z.object({ id: z.string(), name: z.string() }).nullable(),
  at: z.string(),
  via: z.string().nullable(),
});

const invalid = {
  description: "Request failed validation",
  content: {
    "application/json": {
      schema: z.union([invalidRequestResponse.content["application/json"].schema, InvalidSchema]),
    },
  },
};
const notFound = {
  description: "Profile not found",
  content: { "application/json": { schema: ErrorSchema } },
};
const conflict = {
  description: "Changed since the edit's basedOn, or the name is taken",
  content: { "application/json": { schema: z.union([ChangedSinceSchema, ErrorSchema]) } },
};

const IdParamsSchema = z.object({ id: z.uuid() });

const getWhoRoute = createRoute({
  method: "get",
  path: "/offer/who-we-are",
  responses: {
    200: {
      description: "Who we are, or null before the first write",
      content: { "application/json": { schema: WhoWeAreViewSchema.nullable() } },
    },
  },
});

const putWhoRoute = createRoute({
  method: "put",
  path: "/offer/who-we-are",
  request: {
    body: {
      content: {
        "application/json": {
          schema: z.object({ text: z.string(), basedOn: z.iso.datetime().nullable() }),
        },
      },
      required: true,
    },
  },
  responses: {
    200: { description: "Saved", content: { "application/json": { schema: WhoWeAreViewSchema } } },
    400: invalid,
    409: conflict,
  },
});

const listRoute = createRoute({
  method: "get",
  path: "/offer/profiles",
  responses: {
    200: {
      description: "Customer profiles by name",
      content: { "application/json": { schema: z.array(CustomerProfileViewSchema) } },
    },
  },
});

const createRouteDef = createRoute({
  method: "post",
  path: "/offer/profiles",
  request: {
    body: {
      content: { "application/json": { schema: CustomerProfileFieldsSchema } },
      required: true,
    },
  },
  responses: {
    201: {
      description: "Created",
      content: { "application/json": { schema: CustomerProfileViewSchema } },
    },
    200: {
      description: "The name exists with the same fields; nothing changed",
      content: { "application/json": { schema: CustomerProfileViewSchema } },
    },
    400: invalid,
    409: conflict,
  },
});

const patchRoute = createRoute({
  method: "patch",
  path: "/offer/profiles/{id}",
  request: {
    params: IdParamsSchema,
    body: {
      content: { "application/json": { schema: CustomerProfilePatchSchema } },
      required: true,
    },
  },
  responses: {
    200: {
      description: "Saved",
      content: { "application/json": { schema: CustomerProfileViewSchema } },
    },
    400: invalid,
    404: notFound,
    409: conflict,
  },
});

const deleteRouteDef = createRoute({
  method: "delete",
  path: "/offer/profiles/{id}",
  request: { params: IdParamsSchema },
  responses: {
    204: { description: "Deleted" },
    400: invalidRequestResponse,
    404: notFound,
  },
});

/** The Offer page's Who we are and customer profiles. */
export function offerRoutes(db: Db, now: () => Date = () => new Date()) {
  return newRouter<SessionEnv>()
    .openapi(getWhoRoute, async (c) => c.json(await getWhoWeAre(db), 200))

    .openapi(putWhoRoute, async (c) => {
      const { text, basedOn } = c.req.valid("json");
      const out = await setWhoWeAre(db, text, basedOn, webActor(c.var.user), now());
      if ("ok" in out) return c.json(out.view, 200);
      if (out.error === "invalid") return c.json(out, 400);
      return c.json(out, 409);
    })

    .openapi(listRoute, async (c) => c.json(await listProfiles(db), 200))

    .openapi(createRouteDef, async (c) => {
      const out = await createProfile(db, c.req.valid("json"), webActor(c.var.user), now());
      if ("ok" in out && out.profile) return c.json(out.profile, out.unchanged ? 200 : 201);
      if ("error" in out && out.error === "invalid") return c.json(out, 400);
      if ("error" in out && out.error === "changed_since") return c.json(out, 409);
      return c.json({ error: "name_taken" }, 409);
    })

    .openapi(patchRoute, async (c) => {
      const { id } = c.req.valid("param");
      const { basedOn, ...patch } = c.req.valid("json");
      const out = await editProfile(db, id, patch, basedOn, webActor(c.var.user), now());
      if ("ok" in out && out.profile) return c.json(out.profile, 200);
      if (!("error" in out) || out.error === "not_found")
        return c.json({ error: "not_found" }, 404);
      if (out.error === "invalid") return c.json(out, 400);
      if (out.error === "changed_since") return c.json(out, 409);
      return c.json({ error: out.error }, 409);
    })

    .openapi(deleteRouteDef, async (c) => {
      const out = await deleteProfile(db, c.req.valid("param").id);
      if (out.unchanged) return c.json({ error: "not_found" }, 404);
      return c.body(null, 204);
    });
}
