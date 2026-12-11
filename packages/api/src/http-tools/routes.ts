import { createRoute, z } from "@hono/zod-openapi";
import { HttpToolListSchema, HttpToolSchema, SavedHttpToolSchema } from "@willy/shared/engine";
import type { Db } from "../db/client";
import { ErrorSchema, invalidRequestResponse, newRouter, type SessionEnv } from "../http";
import { type WorkerEnv, workerAuth } from "../workers/auth";
import { createHttpTool, deleteHttpTool, listHttpTools, updateHttpTool } from "./repo";

const IdParamsSchema = z.object({ id: z.uuid() });

const json = <T extends z.ZodType>(description: string, schema: T) => ({
  description,
  content: { "application/json": { schema } },
});
const body = { content: { "application/json": { schema: HttpToolSchema } }, required: true };

const NameTakenSchema = z.object({
  error: z.literal("name_taken"),
  issues: z.array(z.object({ path: z.array(z.string()), message: z.string() })),
});
const NAME_TAKEN = {
  error: "name_taken" as const,
  issues: [{ path: ["name"], message: "Another HTTP tool has this name; choose a new name." }],
};
const nameTaken = json("Another HTTP tool has this name", NameTakenSchema);
const notFound = json("HTTP tool not found", ErrorSchema);

const listRoute = createRoute({
  method: "get",
  path: "/http-tools",
  responses: { 200: json("Every HTTP tool, by name", z.array(SavedHttpToolSchema)) },
});

const createToolRoute = createRoute({
  method: "post",
  path: "/http-tools",
  request: { body },
  responses: {
    201: json("Created", SavedHttpToolSchema),
    400: invalidRequestResponse,
    409: nameTaken,
  },
});

const updateRoute = createRoute({
  method: "put",
  path: "/http-tools/{id}",
  request: { params: IdParamsSchema, body },
  responses: {
    200: json("Saved", SavedHttpToolSchema),
    400: invalidRequestResponse,
    404: notFound,
    409: nameTaken,
  },
});

const deleteRoute = createRoute({
  method: "delete",
  path: "/http-tools/{id}",
  request: { params: IdParamsSchema },
  responses: { 204: { description: "Deleted" }, 400: invalidRequestResponse, 404: notFound },
});

const workerListRoute = createRoute({
  method: "get",
  path: "/workers/http-tools",
  responses: {
    200: json("The HTTP tools an opted-in worker offers", HttpToolListSchema),
    401: json("Missing, unknown or revoked worker token", ErrorSchema),
  },
});

/** Dashboard routes for the HTTP tools the app defines. */
export function httpToolRoutes(db: Db, now: () => Date = () => new Date()) {
  return newRouter<SessionEnv>()
    .openapi(listRoute, async (c) => c.json(await listHttpTools(db), 200))

    .openapi(createToolRoute, async (c) => {
      const created = await createHttpTool(db, c.req.valid("json"), now());
      if (created === "name_taken") return c.json(NAME_TAKEN, 409);
      c.var.log.info({ userId: c.var.user.id, httpToolId: created.id }, "http tool created");
      return c.json(created, 201);
    })

    .openapi(updateRoute, async (c) => {
      const updated = await updateHttpTool(db, c.req.valid("param").id, c.req.valid("json"), now());
      if (updated === "not_found") return c.json({ error: "not_found" }, 404);
      if (updated === "name_taken") return c.json(NAME_TAKEN, 409);
      c.var.log.info({ userId: c.var.user.id, httpToolId: updated.id }, "http tool saved");
      return c.json(updated, 200);
    })

    .openapi(deleteRoute, async (c) => {
      const { id } = c.req.valid("param");
      if (!(await deleteHttpTool(db, id))) return c.json({ error: "not_found" }, 404);
      c.var.log.info({ userId: c.var.user.id, httpToolId: id }, "http tool deleted");
      return c.body(null, 204);
    });
}

/** The worker route that lists HTTP tools, behind the worker bearer token. */
export function httpToolWorkerRoutes(db: Db) {
  const app = newRouter<WorkerEnv>();
  app.use("/workers/http-tools", workerAuth(db));
  return app.openapi(workerListRoute, async (c) => c.json({ tools: await listHttpTools(db) }, 200));
}
