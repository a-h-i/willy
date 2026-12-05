import {
  type CitationView,
  type FitHistoryPage,
  type FitResearch,
  type FitSnapshot,
  FitSnapshotSchema,
  FitSnapshotV1Schema,
  type FitSnapshotView,
  GRANDFATHERED,
  isWebKey,
  type RuleMatch,
  type RuleMiss,
  type Signal,
  SignalSchema,
  type SnapshotRuleMatchView,
  type SnapshotRuleMissView,
  type SnapshotRuleSignal,
} from "@willy/shared";
import { and, count, desc, eq, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { type CitationSnapshot, companies, fits, services } from "../db/schema";
import type { DbOrTx } from "../jobs/queue";
import { citationState, type FitRow, isPageKey } from "./rank";

type Dossier = NonNullable<FitSnapshot["dossier"]>;

function signalOfCitation(snap: Extract<CitationSnapshot, { source: "signal" }>) {
  return SignalSchema.safeParse({
    type: snap.type,
    step: snap.step,
    url: snap.url,
    observedAt: snap.observedAt,
    strength: snap.strength,
    evidence: snap.evidence,
    value: snap.value,
  });
}

/** What a snapshot knows about a signal key: the fit's citation snapshot first, else its dossier; null when neither parses. */
function signalOf(
  key: string,
  fit: FitRow,
  dossier: Dossier | null,
): { signal: Signal; firstSeenAt: string } | null {
  const cited = fit.citations.find((c) => c.key === key);
  const inDossier = dossier?.signals.find((s) => s.key === key);
  const fromCitation = cited?.source === "signal" ? signalOfCitation(cited) : null;
  if (cited?.source === "signal" && fromCitation?.success) {
    return {
      signal: fromCitation.data,
      firstSeenAt: inDossier?.firstSeenAt ?? cited.firstSeenAt,
    };
  }
  const parsed = inDossier ? SignalSchema.safeParse(inDossier) : null;
  return inDossier && parsed?.success
    ? { signal: parsed.data, firstSeenAt: inDossier.firstSeenAt }
    : null;
}

function citationView(
  key: string,
  fit: FitRow,
  dossier: Dossier | null,
  flagged: Set<string>,
): CitationView | undefined {
  if (isPageKey(key)) {
    const page = fit.citations.find((c) => c.key === key);
    return page?.source === "page"
      ? {
          source: "page",
          url: page.url,
          kind: page.kind,
          excerpt: page.excerpt,
          fetchedAt: page.fetchedAt,
        }
      : undefined;
  }
  if (isWebKey(key)) {
    const web = fit.citations.find((c) => c.key === key);
    return web?.source === "web"
      ? {
          source: "web",
          key: web.key,
          url: web.url,
          title: web.title,
          citedText: web.citedText,
          researchedAt: web.researchedAt,
        }
      : undefined;
  }
  const known = signalOf(key, fit, dossier);
  return known ? { source: "signal", key, ...known, flagged: flagged.has(key) } : undefined;
}

type Rules = NonNullable<FitSnapshotView["rules"]>;

function rulesView(
  snap: Pick<FitSnapshot, "ruleResult" | "dossier"> & { service: { llmThreshold: number } },
  fit: FitRow,
  flagged: Set<string>,
): Rules | null {
  const result = snap.ruleResult;
  if (!result) return null;
  const signals = (keys: string[]): SnapshotRuleSignal[] =>
    keys.map((key) => {
      const known = signalOf(key, fit, snap.dossier);
      return {
        key,
        signal: known?.signal ?? null,
        firstSeenAt: known?.firstSeenAt ?? null,
        flagged: flagged.has(key),
      };
    });
  const match = ({ signalKeys, ...m }: RuleMatch): SnapshotRuleMatchView => ({
    ...m,
    signals: signals(signalKeys),
  });
  const miss = ({ reason, ...m }: RuleMiss): SnapshotRuleMissView => {
    if (reason.kind === "short") {
      const { signalKeys, ...rest } = reason;
      return { ...m, reason: { ...rest, found: signalKeys.length, signals: signals(signalKeys) } };
    }
    if (reason.kind === "present") {
      return { ...m, reason: { kind: "present", signals: signals(reason.signalKeys) } };
    }
    return { ...m, reason };
  };
  return {
    score: result.score,
    threshold: snap.service.llmThreshold,
    passed: result.passed,
    disqualified: result.disqualified,
    matches: result.matches.map(match),
    misses: result.misses.map(miss),
  };
}

/** The snapshot's fields, or the readable ones of a snapshot that no longer parses, with its dossier and rule result dropped. */
function readSnapshot(fit: FitRow) {
  const parsed = FitSnapshotSchema.safeParse(fit.snapshot);
  if (parsed.success) return parsed.data;
  const raw = (fit.snapshot ?? {}) as Partial<Record<keyof FitSnapshot, unknown>>;
  const text = (v: unknown) => (typeof v === "string" ? v : "");
  const service = (raw.service ?? {}) as Partial<Record<string, unknown>>;
  const trigger = FitSnapshotV1Schema.shape.trigger.safeParse(raw.trigger);
  const lane = FitSnapshotV1Schema.shape.lane.safeParse(raw.lane);
  const flagged = FitSnapshotV1Schema.shape.flagged.safeParse(raw.flagged);
  return {
    trigger: trigger.success ? trigger.data : GRANDFATHERED,
    service: { slug: text(service.slug), name: text(service.name), llmThreshold: 0 },
    dossier: null,
    ruleResult: null,
    lane: lane.success ? lane.data : ("local_llm" as const),
    promptHash: text(raw.promptHash),
    workerBuild: text(raw.workerBuild),
    apiBuild: text(raw.apiBuild),
    flagged: flagged.success ? flagged.data : [],
  };
}

/** One fit as its snapshot recorded it; a snapshot that no longer parses renders from the row alone. */
export function snapshotView(fit: FitRow): FitSnapshotView {
  const snap = readSnapshot(fit);
  const flagged = new Set(snap.flagged);
  const citations = (keys: string[]) =>
    keys.flatMap((k) => citationView(k, fit, snap.dossier, flagged) ?? []);
  return {
    id: fit.id,
    seq: fit.seq,
    serviceSlug: snap.service.slug,
    serviceName: snap.service.name,
    createdAt: fit.createdAt.toISOString(),
    trigger: snap.trigger,
    score: fit.score,
    ...citationState(fit, flagged),
    rationale: fit.rationale.map((s) => ({
      text: s.text,
      citations: citations(s.citationKeys),
      uncited: s.citationKeys.length === 0,
    })),
    disqualifiers: fit.disqualifiers.map((d) => ({
      text: d.text,
      citations: citations(d.citationKeys),
      counts: d.citationKeys.some((k) => !isPageKey(k)),
    })),
    ratings:
      fit.ratings?.map(({ target, evidence, citationKeys }) => ({
        target,
        evidence,
        citations: citations(citationKeys),
      })) ?? null,
    rules: rulesView(snap, fit, flagged),
    ruleScore: fit.ruleScore,
    industries: snap.dossier?.company.industries ?? [],
    contactedAt: [],
    model: fit.model,
    lane: snap.lane,
    promptVersion: fit.promptVersion,
    promptHash: snap.promptHash,
    workerBuild: snap.workerBuild,
    apiBuild: snap.apiBuild,
    research: researchOf(snap),
  };
}

/** The research a snapshot recorded; a snapshot without it, or one that no longer parses, reads as none. */
function researchOf(snap: object): FitResearch {
  return "research" in snap && snap.research ? (snap.research as FitResearch) : { state: "none" };
}

/** Fit id to the time of each `contacted` transition for which that fit was its service's current one, oldest first. */
export async function contactedFits(db: DbOrTx, companyId: string): Promise<Map<string, Date[]>> {
  const rows = await db.execute<{ fit_id: string; at: Date }>(sql`
    SELECT x.id AS fit_id, t.at
    FROM lead_transitions t
    CROSS JOIN (SELECT DISTINCT service_id FROM fits WHERE company_id = ${companyId}) s
    CROSS JOIN LATERAL (
      SELECT f.id FROM fits f
      WHERE f.company_id = ${companyId} AND f.service_id = s.service_id AND f.created_at <= t.at
      ORDER BY f.seq DESC LIMIT 1
    ) x
    WHERE t.company_id = ${companyId} AND t.to_status = 'contacted'
    ORDER BY t.at, t.id
  `);
  const byFit = new Map<string, Date[]>();
  for (const r of rows) byFit.set(r.fit_id, [...(byFit.get(r.fit_id) ?? []), new Date(r.at)]);
  return byFit;
}

/** A page of one service's fits, newest first, or null when the company or the service does not exist. */
export async function fitHistory(
  db: Db,
  companyId: string,
  serviceSlug: string,
  offset: number,
  limit: number,
): Promise<FitHistoryPage | null> {
  const [[company], [service]] = await Promise.all([
    db.select({ id: companies.id }).from(companies).where(eq(companies.id, companyId)),
    db
      .select({ id: services.id, name: services.name })
      .from(services)
      .where(eq(services.slug, serviceSlug)),
  ]);
  if (!company || !service) return null;
  const mine = and(eq(fits.companyId, companyId), eq(fits.serviceId, service.id));
  const [[totals], rows, contacted] = await Promise.all([
    db.select({ n: count() }).from(fits).where(mine),
    db.select().from(fits).where(mine).orderBy(desc(fits.seq)).limit(limit).offset(offset),
    contactedFits(db, companyId),
  ]);
  return {
    total: totals?.n ?? 0,
    offset,
    items: rows.map((fit) => {
      const view = snapshotView(fit);
      return {
        ...view,
        serviceSlug: view.serviceSlug || serviceSlug,
        serviceName: view.serviceName || service.name,
        contactedAt: (contacted.get(fit.id) ?? []).map((d) => d.toISOString()),
      };
    }),
  };
}
