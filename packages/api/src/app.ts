import type { Db } from "./db/client";
import { newRouter } from "./http";
import { jobRoutes } from "./jobs/routes";
import { serviceRoutes } from "./services/routes";
import { workerRoutes } from "./workers/routes";

export interface AppDeps {
  db: Db;
  now?: () => Date;
}

export function createApp({ db, now }: AppDeps) {
  const app = newRouter();

  app.get("/health", (c) => c.json({ ok: true }));
  app.route("/", workerRoutes(db));
  app.route("/", serviceRoutes(db));

  app.route("/", jobRoutes(db, now));

  app.doc("/openapi.json", {
    openapi: "3.1.0",
    info: { title: "willy API", version: "0.1.0" },
  });

  return app;
}
