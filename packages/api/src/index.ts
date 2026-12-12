import { join } from "node:path";
import { createLogger } from "@willy/shared/log";
import { asc, eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { createApp } from "./app";
import { oidcClient, oidcRedirectUri } from "./auth/oidc";
import { newSetupCode } from "./auth/setup-code";
import { loadConfig } from "./config";
import { createDb } from "./db/client";
import { services, users } from "./db/schema";
import { seedPipelines } from "./engine/seed";
import { issueRecorder } from "./issues/record";
import { startPublishers } from "./live/nats";
import { fitSeed, PIPELINE_SEEDS, researchSeed } from "./pipelines/seeds";
import { startScheduler } from "./scheduler";
import { serveOptions } from "./serve";
import { seedServices } from "./services/seed";
import { s3Store } from "./storage/s3";

const config = loadConfig();
const logger = createLogger({
  service: "willy-api",
  level: config.logLevel,
  pretty: config.logPretty,
});
const db = createDb(config.databaseUrl);
startPublishers(config.nats, logger, "willy-api");
await migrate(db, { migrationsFolder: join(import.meta.dir, "../drizzle") });

await seedServices(db);
const active = await db
  .select({ slug: services.slug, name: services.name, pitch: services.pitch })
  .from(services)
  .where(eq(services.active, true))
  .orderBy(asc(services.name));
await seedPipelines(db, [...PIPELINE_SEEDS, researchSeed(active), fitSeed(active)], { logger });
const issues = issueRecorder(db, logger);
const storage = config.storage ? s3Store(config.storage) : null;
if (!storage) logger.info("object storage not configured");
startScheduler(db, { logger, issues, storage });
const setupCode = newSetupCode();
const [anyUser] = await db.select({ id: users.id }).from(users).limit(1);
if (!anyUser && config.passwordLogin) {
  logger.info({ url: `${config.webOrigin}/?setup=${setupCode}` }, "no users yet: finish setup");
}
const app = createApp({
  db,
  logger,
  issues,
  metrics: config.metrics,
  webOrigin: config.webOrigin,
  setupCode,
  storage,
  nats: config.nats,
  passwordLogin: config.passwordLogin,
  oidc: config.oidc && {
    client: oidcClient(config.oidc, oidcRedirectUri(config.webOrigin)),
    rules: config.oidc,
  },
});
Bun.serve(serveOptions(app, { hostname: config.host, port: config.port }));
logger.info({ host: config.host, port: config.port }, "willy api listening");
