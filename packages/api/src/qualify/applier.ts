import { createHash } from "node:crypto";
import {
  type Dossier,
  type FitOutputV3,
  type FitRating,
  type FitResearch,
  fitScore,
  JOBS,
  normaliseRatings,
} from "@willy/shared";
import { and, eq } from "drizzle-orm";
import { buildVersion } from "../config";
import {
  type CitationSnapshot,
  type FitRatingRow,
  type FitSentence,
  ruleResults,
  services,
  workerSessions,
} from "../db/schema";
import type { AppliedJob, ApplyContext } from "../jobs/appliers";
import type { Tx } from "../jobs/queue";
import { requestReevaluation } from "../reevaluation/mark";
import { writeCurrentFit } from "./current-fit";
import { readGate } from "./enqueue";
import type { PreparedFit } from "./prepare";
import { buildSnapshot } from "./snapshot";

/** The citation key of a web source. */
const webKey = (url: string): `web:${string}` =>
  `web:${createHash("sha1").update(url).digest("hex")}`;

/** The citation snapshot of every signal, page and web source in the dossier, by ref; web sources only from a brief the fit read. */
function citables(
  dossier: Dossier,
  research: FitResearch | undefined,
): Map<string, CitationSnapshot> {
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
  if (research?.state !== "done") return out;
  for (const w of dossier.research?.sources ?? []) {
    out.set(w.ref, {
      source: "web",
      key: webKey(w.url),
      url: w.url,
      title: w.title,
      citedText: w.citedText,
      researchedAt: research.researchedAt,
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

/** Stores the fit with its snapshot as the current one for its company and service, judged on the payload's merge, keeping the previous one as superseded history, then asks for a re-evaluation; throws without a prepared completion or a completing worker session. Locks in order: the job row (by `complete()`), the service key share, the previous fit row, the mark row. */
export async function applyQualifyFit(
  tx: Tx,
  job: AppliedJob,
  now: Date,
  ctx: ApplyContext,
): Promise<void> {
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
  const { companyId, serviceId } = payload;
  // The service is key-share locked before any fit row, the order a service delete cascades in.
  const [service] = await tx
    .select({ id: services.id })
    .from(services)
    .where(eq(services.id, serviceId))
    .for("key share");
  if (!service) return;

  const byRef = citables(payload.dossier, payload.research);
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
    .where(and(eq(ruleResults.companyId, companyId), eq(ruleResults.serviceId, serviceId)));
  const gate = payload.gate ?? (await readGate(tx, companyId, serviceId));
  if (!gate) return;
  const apiBuild = buildVersion();
  await writeCurrentFit(tx, { companyId, serviceId }, now, (_previous, flags) => ({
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
    staleAt: null,
    mergeSeq: payload.mergeSeq ?? null,
    snapshot: buildSnapshot({
      payload,
      prepared,
      jobId: job.id,
      gate,
      session,
      flags,
      fit: { rationale, disqualifiers, ratings },
      apiBuild,
    }),
  }));
  await requestReevaluation(tx, companyId, now, { logger: ctx.logger });
}
