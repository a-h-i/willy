import {
  type SourceRunPayload,
  signalKey,
  type TenderRecord,
  TenderSourceSchema,
  tenderSignal,
} from "@willy/shared";
import { eq, sql } from "drizzle-orm";
import { companies, signals, type sources } from "../db/schema";
import type { Tx } from "../jobs/queue";
import { requestReevaluation } from "../reevaluation/mark";

const DAY_MS = 86_400_000;
const FIRST_WINDOW_DAYS = 30;

/** Adds the tenders the company does not carry yet as tender signals; when any is new, counts a changed merge and marks the company; returns the signals added. */
export async function writeTenders(
  tx: Tx,
  company: { id: string },
  tenders: TenderRecord[],
  jobId: string,
  now: Date,
): Promise<number> {
  const byKey = new Map<string, ReturnType<typeof tenderSignal>>();
  for (const record of tenders) {
    const signal = tenderSignal(record);
    byKey.set(signalKey(signal), signal);
  }
  if (byKey.size === 0) return 0;
  const rows = [...byKey]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, s]) => ({
      companyId: company.id,
      step: s.step,
      type: s.type,
      value: s.value,
      url: s.url,
      strength: s.strength,
      observedAt: new Date(s.observedAt),
      key,
      evidence: s.evidence ?? null,
      jobId,
    }));
  const added = await tx
    .insert(signals)
    .values(rows)
    .onConflictDoNothing({
      target: [signals.companyId, signals.step, signals.key],
      where: sql`${signals.key} IS NOT NULL`,
    })
    .returning({ id: signals.id });
  if (added.length > 0) {
    await tx
      .update(companies)
      .set({ mergeSeq: sql`${companies.mergeSeq} + 1` })
      .where(eq(companies.id, company.id));
    await requestReevaluation(tx, company.id, now, { evidence: true, merge: true });
  }
  return added.length;
}

/** Whether a source kind reads tenders. */
export const isTenderKind = (kind: string): boolean => TenderSourceSchema.safeParse(kind).success;

/** The source_run payload of a source; a tender source asks from a day before its cursor, or 30 days back before its first run. */
export function sourceRunPayload(
  source: Pick<typeof sources.$inferSelect, "id" | "kind" | "config" | "cursorAt">,
  now: Date,
): SourceRunPayload {
  const payload = { sourceId: source.id, kind: source.kind, config: source.config };
  if (!isTenderKind(source.kind)) return payload as SourceRunPayload;
  const since = source.cursorAt
    ? new Date(source.cursorAt.getTime() - DAY_MS)
    : new Date(now.getTime() - FIRST_WINDOW_DAYS * DAY_MS);
  return { ...payload, since: since.toISOString() } as SourceRunPayload;
}
