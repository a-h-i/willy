import { cors } from "hono/cors";
import type { Db } from "./db/client";
import { newRouter } from "./http";
import { jobRoutes } from "./jobs/routes";
import { serviceRoutes } from "./services/routes";
import { workerRoutes } from "./workers/routes";

const DEFAULT_WEB_ORIGIN = "http://127.0.0.1:5173";

export interface AppDeps {
  db: Db;
  now?: () => Date;
  webOrigin?: string;
}

export function createApp({ db, now, webOrigin }: AppDeps) {
  const app = newRouter();
  app.use(cors({ origin: webOrigin ?? process.env.WILLY_WEB_ORIGIN ?? DEFAULT_WEB_ORIGIN }));
  app.get("/health", (c) => c.json({ ok: true }));

  const routed = app
    .route("/", workerRoutes(db))
    .route("/", serviceRoutes(db))
    .route("/", jobRoutes(db, now));

  app.doc("/openapi.json", {
    openapi: "3.1.0",
    info: { title: "willy API", version: "0.1.0" },
  });

  return routed;
}

export type AppType = ReturnType<typeof createApp>;
