import { join } from "node:path";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { createApp } from "./app";
import { loadConfig } from "./config";
import { backfillSignalKeys } from "./db/backfill";
import { createDb } from "./db/client";
import { startScheduler } from "./scheduler";
import { serveOptions } from "./serve";
import { seedServices, seedStarterRules } from "./services/seed";
import { seedSources } from "./sources/seed";

const config = loadConfig();
const db = createDb(config.databaseUrl);
await migrate(db, { migrationsFolder: join(import.meta.dir, "../drizzle") });
const keyed = await backfillSignalKeys(db);
if (keyed > 0) console.log(`keyed ${keyed} signals`);

await seedServices(db);
await seedStarterRules(db);
await seedSources(db);
startScheduler(db);
const app = createApp({ db });
Bun.serve(serveOptions(app, { hostname: config.host, port: config.port }));
console.log(`willy api listening on http://${config.host}:${config.port}`);
