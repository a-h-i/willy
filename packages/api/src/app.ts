import { OpenAPIHono } from "@hono/zod-openapi";
import type { Db } from "./db/client";

export interface AppDeps {
  db: Db;
  now?: () => Date;
}

export function createApp(_deps: AppDeps) {
  const app = new OpenAPIHono();

  app.get("/health", (c) => c.json({ ok: true }));
  app.doc("/openapi.json", {
    openapi: "3.1.0",
    info: { title: "willy API", version: "0.1.0" },
  });

  return app;
}
