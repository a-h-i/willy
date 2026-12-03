import {
  type Dossier,
  type FitOutputV3,
  type FitRating,
  fitScore,
  JOBS,
  normaliseRatings,
} from "@willy/shared";
import { and, eq, isNull, sql } from "drizzle-orm";
import { lockCompany } from "../companies/lock";
import { buildVersion } from "../config";
import {
  type CitationSnapshot,
  companies,
  type FitRatingRow,
  type FitSentence,
  fits,
  ruleResults,
  services,
  signalFlags,
  workerSessions,
} from "../db/schema";
import type { AppliedJob } from "../jobs/appliers";
import type { Tx } from "../jobs/queue";
import { refreshLead } from "../leads/refresh";
import { readGate } from "./enqueue";
import type { PreparedFit } from "./prepare";
import { buildSnapshot } from "./snapshot";

/** The citation snapshot of every signal and page in the dossier, by ref. */
function citables(dossier: Dossier): Map<string, CitationSnapshot> {
  const out = new Map<string, CitationSnapshot>();
  for (const s of dossier.signals) {
    out.set(s.ref, {
      source: "signal",
      key: s.key,
      type: s.type,
      step: s.step,
      strength: s.strength,
      value: s.value,
      url: s.url,
      ...(s.evidence === undefined ? {} : { evidence: s.evidence }),
      observedAt: s.observedAt,
      firstSeenAt: s.firstSeenAt,
    });
  }
  for (const p of dossier.pages) {
    out.set(p.ref, {
      source: "page",
      key: `page:${p.url}`,
      url: p.url,
      kind: p.kind,
      excerpt: p.excerpt,
      fetchedAt: p.fetchedAt,
    });
  }
  return out;
}

/** The score from the normalised ratings, or the model's own score when the service has no targets. */
function scoreOf(output: FitOutputV3): { score: number; rated: FitRating[] | null } {
  if (!("ratings" in output)) return { score: output.score, rated: null };
  const rated = normaliseRatings(output.ratings);
  return { score: fitScore(rated.map((r) => r.evidence)), rated };
}

/** Stores the fit with its snapshot as the current one for its company and service, stale when the facts changed since its dossier, keeping the previous one as superseded history and never dated before it, and refreshes the lead's rank; throws without a prepared completion or a completing worker session. */
export async function applyQualifyFit(tx: Tx, job: AppliedJob, now: Date): Promise<void> {
  const payload = JOBS.qualify_fit.payload.parse(job.payload);
  const prepared = job.prepared as PreparedFit | undefined;
  if (!prepared) throw new Error(`job ${job.id}: a fit lands only from a prepared completion`);
  const { output } = prepared;
  const [session] = job.sessionId
    ? await tx
        .select({ buildVersion: workerSessions.buildVersion })
        .from(workerSessions)
        .where(eq(workerSessions.id, job.sessionId))
    : [];
  if (!session) throw new Error(`job ${job.id}: a fit completes only under a worker session`);
  if (!(await lockCompany(tx, payload.companyId))) return;
  const [company] = await tx
    .select({ id: companies.id, mergeSeq: companies.mergeSeq })
    .from(companies)
    .where(eq(companies.id, payload.companyId));
  if (!company) return;
  // The service is key-share locked before any fit row, the order a service delete cascades in.
  const [service] = await tx
    .select({ id: services.id })
    .from(services)
    .where(eq(services.id, payload.serviceId))
    .for("key share");
  if (!service) return;

  const byRef = citables(payload.dossier);
  const cited = new Map<string, CitationSnapshot>();
  const keysOf = (citations: string[]): string[] => {
    const keys = new Set<string>();
    for (const ref of citations) {
      const snapshot = byRef.get(ref);
      if (!snapshot) continue;
      keys.add(snapshot.key);
      cited.set(snapshot.key, snapshot);
    }
    return [...keys];
  };
  const toSentences = (list: { text: string; citations: string[] }[]): FitSentence[] =>
    list.map(({ text, citations }) => ({ text, citationKeys: keysOf(citations) }));
  const rationale = toSentences(output.rationale);
  const disqualifiers = toSentences(output.disqualifiers);
  const { score, rated } = scoreOf(output);
  const ratings: FitRatingRow[] | null =
    rated?.flatMap((r, i) => {
      const target = payload.service.targetSignals[i];
      return target === undefined
        ? []
        : [{ target, evidence: r.evidence, citationKeys: keysOf(r.citations) }];
    }) ?? null;

  const [rules] = await tx
    .select({ score: ruleResults.score })
    .from(ruleResults)
    .where(
      and(eq(ruleResults.companyId, company.id), eq(ruleResults.serviceId, payload.serviceId)),
    );
  const gate = payload.gate ?? (await readGate(tx, company.id, payload.serviceId));
  if (!gate) return;
  const flags = await tx
    .select({ key: signalFlags.signalKey })
    .from(signalFlags)
    .where(eq(signalFlags.companyId, company.id));
  const snapshot = buildSnapshot({
    payload,
    prepared,
    jobId: job.id,
    gate,
    session,
    flags: new Set(flags.map((f) => f.key)),
    fit: { rationale, disqualifiers, ratings },
    apiBuild: buildVersion(),
  });
  const current = and(
    eq(fits.companyId, company.id),
    eq(fits.serviceId, payload.serviceId),
    isNull(fits.supersededAt),
  );
  const [previous] = await tx
    .update(fits)
    .set({ supersededAt: sql`greatest(${now.toISOString()}::timestamptz, ${fits.createdAt})` })
    .where(current)
    .returning({ at: sql<string>`${fits.supersededAt}::text` });
  const at = sql`${previous?.at ?? now.toISOString()}::timestamptz`;
  await tx.insert(fits).values({
    companyId: company.id,
    serviceId: payload.serviceId,
    score,
    rationale,
    disqualifiers,
    ratings,
    citations: [...cited.values()],
    ruleScore: rules?.score ?? 0,
    provider: prepared.llm.provider,
    model: prepared.llm.model,
    fragments: prepared.llm.fragments,
    promptVersion: prepared.llm.promptVersion,
    createdAt: at,
    staleAt: company.mergeSeq > (payload.mergeSeq ?? company.mergeSeq) ? at : null,
    mergeSeq: payload.mergeSeq ?? null,
    snapshot,
  });
  await refreshLead(tx, company.id, now);
}
