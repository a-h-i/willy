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

/** A default pipeline: its slug and its name and graph, built from the pipelines seeded so far. */
export interface PipelineSeed {
  slug: string;
  build(seeded: Readonly<Record<string, string>>): { name: string; doc: PipelineDoc };
}

/** The pipeline id each seeded slug created. */
export async function seededPipelines(db: DbOrTx): Promise<Record<string, string>> {
  const [row] = await db
    .select({ value: settings.value })
    .from(settings)
    .where(eq(settings.key, SEEDED_KEY));
  const parsed = SeededSchema.safeParse(row?.value ?? {});
  return parsed.success ? parsed.data : {};
}

/** Creates each seed whose slug was never seeded, in order, and records it; a seeded slug is never touched again, and one whose subscriptions are refused is logged and left for the next start. */
export async function seedPipelines(
  db: Db,
  seeds: PipelineSeed[],
  opts: { now?: Date; logger?: Logger } = {},
): Promise<void> {
  const { now = new Date(), logger = silentLogger } = opts;
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${SEED_LOCK_KEY})`);
    const seeded = await seededPipelines(tx);
    let changed = false;
    for (const seed of seeds) {
      if (seed.slug in seeded) continue;
      const { name, doc } = seed.build(seeded);
      const checked = pipelineDocSchemaFor(nodeTypes()).safeParse(doc);
      const issue = checked.error?.issues[0];
      if (issue)
        throw new Error(`pipeline seed ${seed.slug}: ${issue.path.join(".")}: ${issue.message}`);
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
