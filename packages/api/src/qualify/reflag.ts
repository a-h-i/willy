import { type FitSnapshot, flaggableKeys, RuleResultCopySchema } from "@willy/shared";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { fits } from "../db/schema";
import type { Tx } from "../jobs/queue";

/** The rule result a stored snapshot holds, null when it holds none or it no longer parses. */
function ruleResultOf(snapshot: FitSnapshot) {
  const parsed = RuleResultCopySchema.safeParse(snapshot.ruleResult);
  return parsed.success ? parsed.data : null;
}

/** The flagged keys a stored snapshot holds, none when they no longer parse. */
function flaggedOf(snapshot: FitSnapshot): string[] {
  const flagged: unknown = snapshot.flagged;
  return Array.isArray(flagged) ? flagged.filter((k) => typeof k === "string") : [];
}

/** Supersedes each current fit of the company whose flaggable keys hold the signal with a copy whose snapshot takes the previous flagged set changed by this one flag; the caller holds the company row lock. Returns the fits written. */
export async function reflagFits(
  tx: Tx,
  companyId: string,
  signalKey: string,
  flagged: boolean,
  now: Date,
  apiBuild: string,
): Promise<number> {
  const current = await tx
    .select()
    .from(fits)
    .where(and(eq(fits.companyId, companyId), isNull(fits.supersededAt)))
    .orderBy(asc(fits.serviceId));
  let written = 0;
  for (const fit of current) {
    if (!flaggableKeys(fit, ruleResultOf(fit.snapshot)).includes(signalKey)) continue;
    const [superseded] = await tx
      .update(fits)
      .set({ supersededAt: sql`greatest(${now.toISOString()}::timestamptz, ${fits.createdAt})` })
      .where(eq(fits.id, fit.id))
      .returning({ at: sql<string>`${fits.supersededAt}::text` });
    if (!superseded) throw new Error(`fit ${fit.id} vanished under the company lock`);
    const others = flaggedOf(fit.snapshot).filter((k) => k !== signalKey);
    const snapshot: FitSnapshot = {
      ...fit.snapshot,
      trigger: flagged ? "signal_flagged" : "signal_unflagged",
      jobId: null,
      apiBuild,
      flagged: flagged ? [...others, signalKey] : others,
    };
    const {
      id: _id,
      seq: _seq,
      createdAt: _at,
      supersededAt: _sup,
      snapshot: _snap,
      ...copy
    } = fit;
    await tx
      .insert(fits)
      .values({ ...copy, createdAt: sql`${superseded.at}::timestamptz`, snapshot });
    written++;
  }
  return written;
}
