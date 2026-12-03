import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { publishTopics, type TopicSet, trackTransaction, untrackTransaction } from "../live/touch";
import * as schema from "./schema";

/** The database; each `transaction` publishes the topics touched in it once it commits. */
export function createDb(url: string, opts: { max?: number } = {}) {
  const db = drizzle(postgres(url, { onnotice: () => {}, max: opts.max }), { schema });
  const transaction = db.transaction.bind(db);
  db.transaction = (async (run, config) => {
    const set: TopicSet = [];
    let scope: Parameters<typeof run>[0] | undefined;
    try {
      const result = await transaction((tx) => {
        scope = tx;
        trackTransaction(tx, set);
        return run(tx);
      }, config);
      publishTopics(set);
      return result;
    } finally {
      if (scope) untrackTransaction(scope);
    }
  }) as typeof db.transaction;
  return db;
}

export type Db = ReturnType<typeof createDb>;
