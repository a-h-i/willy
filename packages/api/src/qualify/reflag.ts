import { type FitSnapshot, flaggableKeys, RuleResultCopySchema } from "@willy/shared";
import { and, asc, eq, isNotNull, isNull } from "drizzle-orm";
import { fits, signals } from "../db/schema";
import type { Tx } from "../jobs/queue";
import { type FitRow, type NewFit, writeCurrentFit } from "./current-fit";

/** The rule result a stored snapshot holds, null when it holds none or it no longer parses. */
function ruleResultOf(snapshot: FitSnapshot) {
  const parsed = RuleResultCopySchema.safeParse(snapshot.ruleResult);
  return parsed.success ? parsed.data : null;
}

/** The flagged keys a stored snapshot holds, none when they no longer parse. */
export function flaggedOf(snapshot: FitSnapshot): string[] {
  const flagged: unknown = snapshot.flagged;
  return Array.isArray(flagged) ? flagged.filter((k) => typeof k === "string") : [];
}

/** The keys a flag can change in the fit's snapshot: those it cites and those its rules matched or missed on. */
export function flaggableOf(fit: FitRow): string[] {
  return flaggableKeys(fit, ruleResultOf(fit.snapshot));
}

/** A copy of the fit whose snapshot lists `flagged`, under the trigger and this API build. */
export function flagCopy(
  fit: FitRow,
  flagged: string[],
  trigger: "signal_flagged" | "signal_unflagged",
  apiBuild: string,
): NewFit {
  const {
    id: _id,
    seq: _seq,
    companyId: _company,
    serviceId: _service,
    createdAt: _at,
    supersededAt: _sup,
    snapshot,
    ...copy
  } = fit;
  return { ...copy, snapshot: { ...snapshot, trigger, jobId: null, apiBuild, flagged } };
}

/** The company's current fits' service ids, in the order their fits are written. */
async function currentServices(tx: Tx, companyId: string): Promise<string[]> {
  const rows = await tx
    .select({ serviceId: fits.serviceId })
    .from(fits)
    .where(and(eq(fits.companyId, companyId), isNull(fits.supersededAt)))
    .orderBy(asc(fits.serviceId));
  return rows.map((r) => r.serviceId);
}

/** Supersedes each current fit whose snapshot's flagged set differs from the wanted one with a copy listing the wanted set: its keys whose signal is gone, kept as retention left them, and the live flags on its flaggable keys whose signal exists. Fits are written in service id order. Returns the fits written. */
export async function reconcileFlags(
  tx: Tx,
  companyId: string,
  now: Date,
  apiBuild: string,
): Promise<number> {
  const serviceIds = await currentServices(tx, companyId);
  if (serviceIds.length === 0) return 0;
  const keys = await tx
    .selectDistinct({ key: signals.key })
    .from(signals)
    .where(and(eq(signals.companyId, companyId), isNotNull(signals.key)));
  const existing = new Set(keys.map((k) => k.key));
  let written = 0;
  for (const serviceId of serviceIds) {
    const copy = await writeCurrentFit(tx, { companyId, serviceId }, now, (fit, flags) => {
      if (!fit) return null;
      const previous = flaggedOf(fit.snapshot);
      const live = flaggableOf(fit).filter((k) => flags.has(k) && existing.has(k));
      const wanted = new Set([...previous.filter((k) => !existing.has(k)), ...live]);
      const kept = previous.filter((k) => wanted.has(k));
      const added = [...wanted].filter((k) => !previous.includes(k));
      if (added.length === 0 && kept.length === previous.length) return null;
      const trigger = added.length > 0 ? "signal_flagged" : "signal_unflagged";
      return flagCopy(fit, [...kept, ...added], trigger, apiBuild);
    });
    if (copy) written++;
  }
  return written;
}

/** Supersedes each current fit of the company whose flaggable keys hold the signal with a copy whose snapshot takes the previous flagged set changed by this one flag; the caller holds the company row lock. Fits are written in service id order, as the pass writes them. Returns the fits written. */
export async function reflagFits(
  tx: Tx,
  companyId: string,
  signalKey: string,
  flagged: boolean,
  now: Date,
  apiBuild: string,
): Promise<number> {
  let written = 0;
  for (const serviceId of await currentServices(tx, companyId)) {
    const copy = await writeCurrentFit(tx, { companyId, serviceId }, now, (fit) => {
      if (!fit || !flaggableOf(fit).includes(signalKey)) return null;
      const others = flaggedOf(fit.snapshot).filter((k) => k !== signalKey);
      const trigger = flagged ? "signal_flagged" : "signal_unflagged";
      return flagCopy(fit, flagged ? [...others, signalKey] : others, trigger, apiBuild);
    });
    if (copy) written++;
  }
  return written;
}
