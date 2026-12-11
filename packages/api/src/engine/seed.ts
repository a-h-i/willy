import type { PipelineDoc } from "@willy/shared/engine";
import { pipelineDocSchemaFor } from "@willy/shared/engine";
import { type Logger, silentLogger } from "@willy/shared/log";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client";
import { settings } from "../db/schema";
import type { DbOrTx } from "../jobs/queue";
import { createPipeline } from "./pipelines";
import { nodeTypes } from "./registry";

/** The setting mapping each seeded slug to the pipeline it created. */
const SEEDED_KEY = "seededPipelines";

/** The advisory lock seeding takes, so instances starting together seed once. */
const SEED_LOCK_KEY = 7_340_054;

const SeededSchema = z.record(z.string(), z.uuid());

/** A default pipeline: its slug and its name and graph, built with the ids of pipelines seeded before it. */
export interface PipelineSeed {
  slug: string;
  build(idOf: (slug: string) => string): { name: string; doc: PipelineDoc };
}

/** Thrown by a seed's `idOf` for a slug that is not seeded yet. */
class UnseededSlugError extends Error {
  constructor(readonly slug: string) {
    super(`pipeline seed ${slug} is not seeded`);
  }
}

/** The stored map of seeded slugs to pipeline ids: empty when never stored, undefined when it does not parse. */
async function readSeeded(db: DbOrTx): Promise<Record<string, string> | undefined> {
  const [row] = await db
    .select({ value: settings.value })
    .from(settings)
    .where(eq(settings.key, SEEDED_KEY));
  if (!row) return {};
  const parsed = SeededSchema.safeParse(row.value);
  return parsed.success ? parsed.data : undefined;
}

/** The pipeline id each seeded slug created; empty when the stored map does not parse. */
export async function seededPipelines(db: DbOrTx): Promise<Record<string, string>> {
  return (await readSeeded(db)) ?? {};
}

/** Creates each seed whose slug was never seeded, in order, and records it; a seeded slug is never touched again, and one refused, invalid or built from an unseeded slug is logged and left for the next start. */
export async function seedPipelines(
  db: Db,
  seeds: PipelineSeed[],
  opts: { now?: Date; logger?: Logger } = {},
): Promise<void> {
  const { now = new Date(), logger = silentLogger } = opts;
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${SEED_LOCK_KEY})`);
    const seeded = await readSeeded(tx);
    if (!seeded) {
      logger.error({ key: SEEDED_KEY }, "seeded pipelines setting unreadable; nothing seeded");
      return;
    }
    const idOf = (slug: string) => {
      const id = seeded[slug];
      if (!id) throw new UnseededSlugError(slug);
      return id;
    };
    let changed = false;
    for (const seed of seeds) {
      if (seed.slug in seeded) continue;
      let built: { name: string; doc: PipelineDoc };
      try {
        built = seed.build(idOf);
      } catch (err) {
        if (!(err instanceof UnseededSlugError)) throw err;
        logger.error({ slug: seed.slug, needs: err.slug }, "pipeline seed waits for another");
        continue;
      }
      const { name, doc } = built;
      const checked = pipelineDocSchemaFor(nodeTypes()).safeParse(doc);
      if (checked.error) {
        const issues = checked.error.issues.map((i) => ({ path: i.path.join(".") }));
        logger.error({ slug: seed.slug, issues }, "pipeline seed does not fit the node types");
        continue;
      }
      const created = await createPipeline(tx, { name, doc }, now);
      if ("issues" in created) {
        const issues = created.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
        logger.error({ slug: seed.slug, issues }, "pipeline seed refused");
        continue;
      }
      seeded[seed.slug] = created.id;
      changed = true;
    }
    if (!changed) return;
    await tx
      .insert(settings)
      .values({ key: SEEDED_KEY, value: seeded })
      .onConflictDoUpdate({ target: settings.key, set: { value: seeded } });
  });
}
