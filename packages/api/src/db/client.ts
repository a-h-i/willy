import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import {
  emptyCollected,
  publishCollected,
  trackTransaction,
  untrackTransaction,
} from "../live/touch";
import * as schema from "./schema";

/** The database; each `transaction` publishes the topics and broadcasts collected in it once it commits. */
export function createDb(url: string, opts: { max?: number } = {}) {
  const db = drizzle(postgres(url, { onnotice: () => {}, max: opts.max }), { schema });
  const transaction = db.transaction.bind(db);
  db.transaction = (async (run, config) => {
    const collected = emptyCollected();
    let scope: Parameters<typeof run>[0] | undefined;
    try {
      const result = await transaction((tx) => {
        scope = tx;
        trackTransaction(tx, collected);
        return run(tx);
      }, config);
      publishCollected(collected);
      return result;
    } finally {
      if (scope) untrackTransaction(scope);
    }
  }) as typeof db.transaction;
  return db;
}

export type Db = ReturnType<typeof createDb>;
