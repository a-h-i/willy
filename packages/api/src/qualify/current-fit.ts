import { and, eq, isNull, sql } from "drizzle-orm";
import { fits, signalFlags } from "../db/schema";
import type { Tx } from "../jobs/queue";

export type FitRow = typeof fits.$inferSelect;
export type NewFit = Omit<typeof fits.$inferInsert, "id" | "seq" | "companyId" | "serviceId">;

/** Most tries at landing a current fit against concurrent writers of the same service. */
const MAX_ATTEMPTS = 3;

/** Another writer kept replacing the service's current fit through every attempt. */
export class CurrentFitRaceError extends Error {
  constructor(key: { companyId: string; serviceId: string }) {
    super(`current fit of ${key.companyId}/${key.serviceId} kept changing`);
    this.name = "CurrentFitRaceError";
  }
}

/** A refused insert into `fits_current_idx`: another writer's current fit committed first. */
function lostCurrentIndex(err: unknown): boolean {
  const cause = (err instanceof Error ? (err.cause ?? err) : err) as {
    code?: string;
    constraint_name?: string;
  };
  return cause?.code === "23505" && cause.constraint_name === "fits_current_idx";
}

/** Supersedes the service's current fit with the row `build` makes from it and the company's flags, both read inside a savepoint that is tried again when another writer replaced the current fit first; null when `build` writes nothing. Takes no lock: a fit row is locked only by its supersede, after every other lock the caller holds. */
export async function writeCurrentFit(
  tx: Tx,
  key: { companyId: string; serviceId: string },
  now: Date,
  build: (previous: FitRow | null, flags: ReadonlySet<string>) => NewFit | null,
): Promise<FitRow | null> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await tx.transaction(async (sp) => {
        const outcome = await writeOnce(sp, key, now, build);
        if (outcome === "replaced") throw new ReplacedError();
        return outcome;
      });
    } catch (err) {
      if (!(err instanceof ReplacedError) && !lostCurrentIndex(err)) throw err;
      if (attempt >= MAX_ATTEMPTS) throw new CurrentFitRaceError(key);
    }
  }
}

/** The current fit this attempt read was superseded by another writer before its own supersede. */
class ReplacedError extends Error {}

async function writeOnce(
  sp: Tx,
  key: { companyId: string; serviceId: string },
  now: Date,
  build: (previous: FitRow | null, flags: ReadonlySet<string>) => NewFit | null,
): Promise<FitRow | null | "replaced"> {
  const [previous] = await sp
    .select()
    .from(fits)
    .where(
      and(
        eq(fits.companyId, key.companyId),
        eq(fits.serviceId, key.serviceId),
        isNull(fits.supersededAt),
      ),
    );
  const flags = await sp
    .select({ key: signalFlags.signalKey })
    .from(signalFlags)
    .where(eq(signalFlags.companyId, key.companyId));
  const row = build(previous ?? null, new Set(flags.map((f) => f.key)));
  if (!row) return null;
  let at = sql`${now.toISOString()}::timestamptz`;
  if (previous) {
    const [superseded] = await sp
      .update(fits)
      .set({ supersededAt: sql`greatest(${at}, ${fits.createdAt})` })
      .where(and(eq(fits.id, previous.id), isNull(fits.supersededAt)))
      .returning({ at: sql<string>`${fits.supersededAt}::text` });
    if (!superseded) return "replaced";
    at = sql`${superseded.at}::timestamptz`;
  }
  const [inserted] = await sp
    .insert(fits)
    .values({ ...row, ...key, createdAt: at })
    .returning();
  return inserted ?? null;
}
