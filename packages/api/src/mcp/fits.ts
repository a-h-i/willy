import type { LeadReadiness } from "@willy/shared";
import { currentView } from "../engine/view";
import type { DbOrTx } from "../jobs/queue";
import { leadReadiness } from "../leads/readiness";

interface CitedSource {
  kind: string;
  url: string;
  quote: string | null;
  flagged: boolean;
}

/** One service's latest fit as an agent reads it: the score, why it is disqualified, ratings and rationale with their cited sources. */
export interface FitOfService {
  service: { slug: string; name: string };
  score: number;
  disqualified: boolean;
  reasons: string[];
  ratings: Record<string, { evidence: string; sources: CitedSource[] }>;
  rationale: { text: string; sources: CitedSource[] }[];
  createdAt: string;
}

/** The lead's latest fit per active service, best first, from the readiness read the lead page uses. */
export function fitsOf(readiness: LeadReadiness): FitOfService[] {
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
      ratings: Object.fromEntries(
        Object.entries(fit?.ratings ?? {}).map(([key, r]) => [
          key,
          { evidence: r.evidence, sources: sourcesOf(r.citations) },
        ]),
      ),
      rationale: (fit?.rationale ?? []).map((c) => ({
        text: c.text,
        sources: sourcesOf(c.citations),
      })),
      createdAt,
    };
  });
}

/** The company's current research brief (markdown and numbered sources) from its view, or null. */
export async function researchOf(db: DbOrTx, companyId: string) {
  const view = await currentView(db, { type: "company", id: companyId });
  const brief = view.findings["research.brief"];
  if (!brief || typeof brief.value !== "object" || brief.value === null) return null;
  return { ...brief.value, seenAt: brief.seenAt };
}

/** The lead's fits, empty for an unknown lead. */
export async function leadFits(db: DbOrTx, companyId: string): Promise<FitOfService[]> {
  const readiness = await leadReadiness(db, companyId);
  return readiness ? fitsOf(readiness) : [];
}
