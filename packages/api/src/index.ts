import { join } from "node:path";
import { createLogger } from "@willy/shared/log";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { createApp } from "./app";
import { newSetupCode } from "./auth/setup-code";
import { loadConfig } from "./config";
import { backfillSignalKeys } from "./db/backfill";
import { createDb } from "./db/client";
import { users } from "./db/schema";
import { queueAllMissingEmbeds } from "./industry/embeds";
import { seedAnchors } from "./industry/seed";
import { issueRecorder } from "./issues/record";
import { startRefreshPublisher } from "./live/nats";
import { startReevaluationLoop } from "./reevaluation/loop";
import { startScheduler } from "./scheduler";
import { serveOptions } from "./serve";
import { seedServices, seedStarterRules } from "./services/seed";
import { seedSources } from "./sources/seed";
import { s3Store } from "./storage/s3";

const config = loadConfig();
const logger = createLogger({
  service: "willy-api",
  level: config.logLevel,
  pretty: config.logPretty,
});
const db = createDb(config.databaseUrl);
startRefreshPublisher(config.nats, logger, "willy-api");
await migrate(db, { migrationsFolder: join(import.meta.dir, "../drizzle") });
const keyed = await backfillSignalKeys(db);
if (keyed > 0) logger.info({ keyed }, "keyed signals");

await seedServices(db);
await seedStarterRules(db);
await seedSources(db);
await seedAnchors(db);
const embedsQueued = await queueAllMissingEmbeds(db, new Date());
if (embedsQueued > 0) logger.info({ embedsQueued }, "queued missing embeds");
const issues = issueRecorder(db, logger);
const storage = config.storage ? s3Store(config.storage) : null;
if (!storage) logger.info("object storage not configured");
startScheduler(db, { logger, issues, storage });
startReevaluationLoop(db, { logger, issues });
const setupCode = newSetupCode();
const [anyUser] = await db.select({ id: users.id }).from(users).limit(1);
if (!anyUser) {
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
});
Bun.serve(serveOptions(app, { hostname: config.host, port: config.port }));
logger.info({ host: config.host, port: config.port }, "willy api listening");
