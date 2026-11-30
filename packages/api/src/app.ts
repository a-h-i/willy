import { OpenAPIHono } from "@hono/zod-openapi";
import type { Db } from "./db/client";
import { workerAuth } from "./workers/auth";
import { workerRoutes } from "./workers/routes";

export interface AppDeps {
  db: Db;
  now?: () => Date;
}

export function createApp({ db }: AppDeps) {
  const app = new OpenAPIHono();

  app.get("/health", (c) => c.json({ ok: true }));
  app.route("/", workerRoutes(db));

  // Placeholder worker-authenticated route; returns 501.
  app.post("/jobs/claim", workerAuth(db), (c) => c.json({ error: "not_implemented" }, 501));

  app.doc("/openapi.json", {
    openapi: "3.1.0",
    info: { title: "willy API", version: "0.1.0" },
  });

  return app;
}
