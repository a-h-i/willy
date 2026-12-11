import type { FitRating, LeadReadiness } from "@willy/shared";
import { currentView } from "../engine/view";
import type { DbOrTx } from "../jobs/queue";
import { leadReadiness } from "../leads/readiness";

interface CitedSource {
  kind: string;
  url: string | null;
  quote: string | null;
  flagged: boolean;
}

/** One service's latest fit as an agent reads it: the score, why it is disqualified, ratings and rationale with their cited sources. */
export interface FitOfService {
  service: { slug: string; name: string };
  score: number;
  disqualified: boolean;
  reasons: string[];
  ratings: { target: string; evidence: string; sources: CitedSource[] }[];
  rationale: { text: string; sources: CitedSource[] }[];
  createdAt: string;
}

/** A fit's ratings in target order (`t1`, `t2`, …), each with the target signal's text the row was judged on, or its key when it lists no such target. */
function ratingsInOrder(ratings: Record<string, FitRating>, targets: string[]) {
  const index = (key: string) => Number(key.slice(1)) - 1;
  return Object.entries(ratings)
    .sort(([a], [b]) => index(a) - index(b))
    .map(([key, rating]) => ({ target: targets[index(key)] ?? key, rating }));
}

/** The lead's latest fit per active service, best first, from the readiness read the lead page uses; ratings are labelled with the row's own target signals. */
function fitsOf(readiness: LeadReadiness): FitOfService[] {
  return readiness.services.map(({ service, score, disqualified, createdAt, detail, evidence }) => {
    const byRef = new Map(evidence.map((e) => [e.ref, e]));
    const sourcesOf = (refs: string[]): CitedSource[] =>
      refs.flatMap((ref) => {
        const cited = byRef.get(ref);
        return cited
          ? [{ kind: cited.kind, url: cited.url, quote: cited.quote, flagged: cited.flagged }]
          : [];
      });
    const { fit } = detail;
    return {
      service,
      score,
      disqualified,
      reasons: [
        ...detail.hits.filter((h) => h.effect.kind === "disqualify").map((h) => h.label),
        ...(fit?.disqualifiers.map((d) => d.text) ?? []),
      ],
      ratings: ratingsInOrder(fit?.ratings ?? {}, detail.service.targetSignals).map(
        ({ target, rating }) => ({
          target,
          evidence: rating.evidence,
          sources: sourcesOf(rating.citations),
        }),
      ),
      rationale: (fit?.rationale ?? []).map((c) => ({
        text: c.text,
        sources: sourcesOf(c.citations),
      })),
      createdAt,
    };
  });
}

const WITHOUT_SEARCH = "Written without web search, from the pages willy read.";

/** The company's current research brief (markdown and numbered sources, and a note when it was written without a web search) from its view, or null. */
export async function researchOf(db: DbOrTx, companyId: string) {
  const view = await currentView(db, { type: "company", id: companyId });
  const brief = view.findings["research.brief"];
  if (!brief || typeof brief.value !== "object" || brief.value === null) return null;
  const unsearched = (brief.value as { searched?: unknown }).searched === false;
  return { ...brief.value, seenAt: brief.seenAt, ...(unsearched ? { note: WITHOUT_SEARCH } : {}) };
}

/** The lead's fits, empty for an unknown lead. */
export async function leadFits(db: DbOrTx, companyId: string): Promise<FitOfService[]> {
  const readiness = await leadReadiness(db, companyId);
  return readiness ? fitsOf(readiness) : [];
}
