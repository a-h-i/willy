import {
  companyFacts,
  type Dossier,
  type DossierPage,
  type DossierResearch,
  type DossierSignal,
  factSignalsOf,
  type PageKind,
  type SignalStrength,
  truncate,
} from "@willy/shared";
import type { EvalSignal } from "@willy/shared/cel";
import { and, asc, eq, sql } from "drizzle-orm";
import { companies, companyPages, companySources, ruleResults, sources } from "../db/schema";
import { storedIndustries } from "../industry/read";
import type { Tx } from "../jobs/queue";
import { unflaggedSignals } from "../rules/evaluate";

export const MAX_DOSSIER_SIGNALS = 150;
export const MAX_PER_TYPE = 30;
export const MAX_SIGNALS_PER_RULE = 50;
export const MAX_DOSSIER_PAGES = 8;
export const MAX_DOSSIER_SEARCH_PAGES = 3;
export const PAGE_EXCERPT_CHARS = 1500;
export const PAGES_TOTAL_CHARS = 8000;

const STRENGTH_ORDER: Record<SignalStrength, number> = { strong: 0, medium: 1, weak: 2 };
const PAGE_ORDER: PageKind[] = [
  "home",
  "about",
  "security",
  "trust",
  "subprocessors",
  "careers",
  "team",
  "privacy",
  "status",
  "search",
  "sitemap",
];

/** Strongest first, then newest first-seen, then newest observation, then key. */
function byStrengthThenNewest(a: EvalSignal, b: EvalSignal): number {
  return (
    STRENGTH_ORDER[a.strength] - STRENGTH_ORDER[b.strength] ||
    b.firstSeenAt.localeCompare(a.firstSeenAt) ||
    b.observedAt.localeCompare(a.observedAt) ||
    a.key.localeCompare(b.key)
  );
}

/** Rule-matched signals first (each rule's capped), then the rest under the per-type cap, up to the total cap less the traits, then every trait. */
function selectSignals(all: EvalSignal[], matchedKeys: string[][]): EvalSignal[] {
  const traits = all.filter((s) => s.type === "trait").sort(byStrengthThenNewest);
  const sorted = all.filter((s) => s.type !== "trait").sort(byStrengthThenNewest);
  const cap = MAX_DOSSIER_SIGNALS - traits.length;
  const chosen = new Map<string, EvalSignal>();
  const perType = new Map<string, number>();
  const take = (s: EvalSignal) => {
    chosen.set(s.key, s);
    perType.set(s.type, (perType.get(s.type) ?? 0) + 1);
  };
  for (const keys of matchedKeys) {
    const wanted = new Set(keys);
    let taken = 0;
    for (const s of sorted) {
      if (chosen.size >= cap || taken >= MAX_SIGNALS_PER_RULE) break;
      if (!wanted.has(s.key)) continue;
      taken++;
      if (!chosen.has(s.key)) take(s);
    }
  }
  for (const s of sorted) {
    if (chosen.size >= cap) break;
    if (chosen.has(s.key) || (perType.get(s.type) ?? 0) >= MAX_PER_TYPE) continue;
    take(s);
  }
  return [...chosen.values(), ...traits];
}

function toDossierSignal(s: EvalSignal, ref: string): DossierSignal {
  return {
    ref,
    key: s.key,
    type: s.type,
    step: s.step,
    strength: s.strength,
    url: s.url,
    ...(s.evidence === undefined ? {} : { evidence: s.evidence }),
    observedAt: s.observedAt,
    firstSeenAt: s.firstSeenAt,
    value: s.value,
  } as DossierSignal;
}

/** Site pages in kind order, then the company search pages with the best scores; each excerpt and all together within the character caps. */
async function dossierPages(tx: Tx, companyId: string): Promise<DossierPage[]> {
  const site = await tx
    .select({
      url: companyPages.url,
      kind: companyPages.kind,
      text: companyPages.text,
      fetchedAt: companyPages.fetchedAt,
    })
    .from(companyPages)
    .where(and(eq(companyPages.companyId, companyId), eq(companyPages.source, "site")))
    .orderBy(asc(companyPages.url));
  site.sort((a, b) => PAGE_ORDER.indexOf(a.kind) - PAGE_ORDER.indexOf(b.kind));
  const search = await tx
    .select({
      url: companyPages.url,
      kind: companyPages.kind,
      text: sql<string>`coalesce(${companyPages.snippet}, '')`,
      fetchedAt: companyPages.fetchedAt,
    })
    .from(companyPages)
    .where(
      and(
        eq(companyPages.companyId, companyId),
        eq(companyPages.source, "search"),
        eq(companyPages.purpose, "company"),
      ),
    )
    .orderBy(sql`${companyPages.score} DESC NULLS LAST`, asc(companyPages.url))
    .limit(MAX_DOSSIER_SEARCH_PAGES);
  const pages: DossierPage[] = [];
  let budget = PAGES_TOTAL_CHARS;
  for (const row of [...site, ...search]) {
    if (pages.length >= MAX_DOSSIER_PAGES || budget <= 0) break;
    const excerpt = truncate(row.text, Math.min(PAGE_EXCERPT_CHARS, budget));
    budget -= excerpt.length;
    pages.push({
      ref: `p${pages.length + 1}`,
      url: row.url,
      kind: row.kind,
      excerpt,
      fetchedAt: row.fetchedAt.toISOString(),
    });
  }
  return pages;
}

/** What the LLM sees about a company for one service: facts, capped signals and pages with refs, the service's rule matches, and the research brief when there is one. */
export async function buildDossier(
  tx: Tx,
  companyId: string,
  serviceId: string,
  research: DossierResearch | null = null,
): Promise<Dossier> {
  const [company] = await tx
    .select({ name: companies.name, domain: companies.domain })
    .from(companies)
    .where(eq(companies.id, companyId));
  if (!company) throw new Error(`company ${companyId} not found`);
  const sourceRows = await tx
    .select({ source: sources.name, facts: companySources.facts })
    .from(companySources)
    .innerJoin(sources, eq(sources.id, companySources.sourceId))
    .where(eq(companySources.companyId, companyId))
    .orderBy(asc(sources.name));
  const [result] = await tx
    .select({ matches: ruleResults.matches })
    .from(ruleResults)
    .where(and(eq(ruleResults.companyId, companyId), eq(ruleResults.serviceId, serviceId)));
  const matches = (result?.matches ?? []).filter((m) => m.rank == null);
  const unflagged = await unflaggedSignals(tx, companyId);
  const chosen = selectSignals(
    unflagged,
    matches.map((m) => m.signalKeys),
  );
  const industries = (await storedIndustries(tx, [companyId])).get(companyId) ?? [];
  const refOf = new Map(chosen.map((s, i) => [s.key, `s${i + 1}`]));
  return {
    company: {
      name: company.name,
      domain: company.domain,
      facts: companyFacts(sourceRows, factSignalsOf(unflagged)),
      sourceFacts: sourceRows,
      industries: industries.map(({ key, label, score }) => ({ key, label, score })),
    },
    signals: chosen.map((s) => toDossierSignal(s, refOf.get(s.key) as string)),
    ruleMatches: matches.map((m) => {
      const keys = new Set(m.signalKeys);
      return {
        label: m.label,
        points: m.points,
        signalRefs: chosen.flatMap((s) => (keys.has(s.key) ? [refOf.get(s.key) as string] : [])),
      };
    }),
    pages: await dossierPages(tx, companyId),
    ...(research ? { research } : {}),
  };
}
