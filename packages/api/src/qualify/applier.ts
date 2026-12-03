import { type Dossier, JOBS } from "@willy/shared";
import { and, eq, isNull } from "drizzle-orm";
import {
  type CitationSnapshot,
  companies,
  type FitRatingRow,
  type FitSentence,
  fits,
  ruleResults,
  services,
} from "../db/schema";
import type { AppliedJob } from "../jobs/appliers";
import type { Tx } from "../jobs/queue";
import { refreshLead } from "../leads/refresh";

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

/** Stores the fit as the current one for its company and service, stale when the facts changed since its dossier, keeping the previous one as superseded history, and refreshes the lead's rank. */
export async function applyQualifyFit(tx: Tx, job: AppliedJob, now: Date): Promise<void> {
  const payload = JOBS.qualify_fit.payload.parse(job.payload);
  const result = JOBS.qualify_fit.result.parse(job.result);
  const [company] = await tx
    .select({ id: companies.id, mergeSeq: companies.mergeSeq })
    .from(companies)
    .where(eq(companies.id, payload.companyId))
    .for("update");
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
  const rationale = toSentences(result.rationale);
  const disqualifiers = toSentences(result.disqualifiers);
  const ratings: FitRatingRow[] | null =
    result.ratings?.flatMap((r, i) => {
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
  const current = and(
    eq(fits.companyId, company.id),
    eq(fits.serviceId, payload.serviceId),
    isNull(fits.supersededAt),
  );
  await tx.update(fits).set({ supersededAt: now }).where(current);
  await tx.insert(fits).values({
    companyId: company.id,
    serviceId: payload.serviceId,
    score: result.score,
    rationale,
    disqualifiers,
    ratings,
    citations: [...cited.values()],
    ruleScore: rules?.score ?? 0,
    provider: result.provider,
    model: result.model,
    fragments: result.fragments,
    promptVersion: result.promptVersion,
    createdAt: now,
    staleAt: company.mergeSeq > (payload.mergeSeq ?? company.mergeSeq) ? now : null,
  });
  await refreshLead(tx, company.id, now);
}
