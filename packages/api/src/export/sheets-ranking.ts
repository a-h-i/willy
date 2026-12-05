import {
  type CitationView,
  fitVerdict,
  type LeadFit,
  type Rule,
  ruleMissText,
  type ServiceEvaluationView,
  type ServiceView,
} from "@willy/shared";
import { col, leadSheet } from "./lead-sheet";
import type { ExportLead, ExportSnapshot } from "./read";
import type { Cell, Sheet } from "./workbook";

function serviceState(service: ServiceView): string {
  if (service.active) return "active";
  return service.activatedAt ? "deactivated" : "unactivated";
}

function ruleCells(rule: Rule): Cell[] {
  const effect = rule.effect;
  const points = "points" in effect ? effect.points : null;
  const disqualifies = "disqualify" in effect;
  const rank = "rank" in effect ? effect.rank : null;
  if (rule.kind === "fact") {
    return [rule.id, rule.label, rule.kind, rule.expr, null, null, points, disqualifies, rank];
  }
  const count = rule.test.op === "exists" ? 1 : rule.test.op === "atLeast" ? rule.test.n : null;
  return [
    rule.id,
    rule.label,
    rule.kind,
    rule.filter,
    rule.test.op,
    count,
    points,
    disqualifies,
    rank,
  ];
}

const EMPTY_RULE: Cell[] = [null, null, null, null, null, null, null, null, null];

function offerSheet(s: ExportSnapshot): Sheet {
  const rows = s.services.flatMap((service): Cell[][] => {
    const head: Cell[] = [
      service.slug,
      service.name,
      serviceState(service),
      service.pitch,
      service.priceNotes,
      service.priorityWeight,
      service.llmThreshold,
    ];
    if (service.rules.length === 0) return [[...head, ...EMPTY_RULE]];
    return service.rules.map((rule) => [...head, ...ruleCells(rule)]);
  });
  return {
    name: "Offer",
    about: "Every service with its rules, one row per service and rule.",
    columns: [
      col("service_slug", "The service's slug", 24),
      col("service_name", "The service's name", 28),
      col("state", "active, deactivated or unactivated", 14),
      col("pitch", "The service's pitch", 50),
      col("price_notes", "The service's price notes", 36),
      col("priority_weight", "How much the service counts in a lead's score, 0 to 1", 12),
      col("rule_threshold", "Rule score a company needs for the service to qualify", 12),
      col("rule_id", "The rule's id, empty for a service without rules", 20),
      col("rule_label", "What the rule says", 40),
      col("rule_kind", "signal or fact", 10),
      col("rule_expression", "The rule's signal filter or fact expression", 50),
      col("rule_test_op", "How a signal rule counts matching signals", 12),
      col("rule_test_count", "How many signals a signal rule needs, empty for missing", 12),
      col("rule_points", "Points a match adds, empty for a disqualifying or rank rule", 10),
      col("rule_disqualifies", "True when a match disqualifies the service", 12),
      col("rule_rank", "Factor a match multiplies the lead score by, empty unless a rank rule", 10),
    ],
    rows,
  };
}

function offerTermsSheet(s: ExportSnapshot): Sheet {
  const rows = s.services.flatMap((service): Cell[][] => [
    ...service.targetSignals.map((text): Cell[] => [service.slug, "target_signal", text]),
    ...service.disqualifiers.map((text): Cell[] => [service.slug, "disqualifier", text]),
  ]);
  return {
    name: "Offer terms",
    about: "Each service's target signals and disqualifiers, one row per item.",
    columns: [
      col("service_slug", "The service's slug", 24),
      col("term", "target_signal or disqualifier", 16),
      col("text", "The target signal or disqualifier as written", 60),
    ],
    rows,
  };
}

function leadsSheet(s: ExportSnapshot, webOrigin: string): Sheet {
  return leadSheet(
    s,
    "Leads",
    "The Ready leads in the board's order.",
    [
      col("rank", "Position in the Ready column when the export was taken", 8),
      col("domain", "The company's domain", 28),
      col("country", "Headquarters country code", 10),
      col("team_size", "Team size", 10),
      col("status", "The lead's status", 12),
      col("ready_since", "When the lead got its current status", 22),
      col("last_activity_at", "The lead's latest activity", 22),
      col("score", "The lead's score", 8),
      col("top_service_slug", "Slug of the service that ranks the lead", 24),
      col("top_service_name", "Name of the service that ranks the lead", 28),
      col("top_fit_score", "The top service's fit score", 10),
      col("why", "The lead's headline claim", 60),
      col("first_source", "The first source that found the company", 24),
      col("other_sources", "How many other sources found it", 10),
      col("probably_cold", "True when the lead is probably cold", 10),
      col("prospect", "True when the lead is a prospect", 10),
      col("lead_link", "Link to the Lead page", 44),
    ],
    (lead, index) => {
      const { card, detail } = lead;
      return [
        [
          index + 1,
          card.domain,
          detail.facts.hqCountry ?? null,
          detail.facts.teamSize ?? null,
          card.status,
          card.statusAt,
          card.lastActivityAt,
          card.score,
          card.topService?.slug ?? null,
          card.topService?.name ?? null,
          card.topService?.fitScore ?? null,
          card.why?.text ?? null,
          card.firstSource,
          card.otherSources,
          card.probablyCold,
          card.prospect,
          `${webOrigin}/leads/${card.companyId}`,
        ],
      ];
    },
  );
}

function pitchedSheet(s: ExportSnapshot): Sheet {
  return leadSheet(
    s,
    "Pitched",
    "The services of each lead's latest move to contacted.",
    [col("service_name", "Name of a pitched service", 28)],
    (lead) => lead.card.pitched.map((name): Cell[] => [name]),
  );
}

function breakdownSheet(s: ExportSnapshot): Sheet {
  return leadSheet(
    s,
    "Breakdown",
    "The factors behind each lead's score.",
    [
      col("factor", "The factor's name", 14),
      col("value", "The factor's value", 10),
      col("reason", "Why the factor has that value", 50),
    ],
    (lead) => lead.card.breakdown.map((f): Cell[] => [f.name, f.value, f.reason]),
  );
}

function industriesSheet(s: ExportSnapshot): Sheet {
  return leadSheet(
    s,
    "Industries",
    "The industries tagged on each lead.",
    [
      col("industry_key", "The industry's key", 24),
      col("industry_label", "The industry's label", 28),
      col("score", "How well the company matches the industry", 10),
    ],
    (lead) => lead.detail.industries.map((i): Cell[] => [i.key, i.label, i.score]),
  );
}

function researchSheet(s: ExportSnapshot): Sheet {
  return leadSheet(
    s,
    "Research",
    "The research brief of each lead that has one.",
    [
      col("researched_at", "When the research finished", 22),
      col("model", "The model that researched the company", 24),
      col("brief", "The research brief as the model wrote it", 80),
      col("source_count", "How many web sources the brief cites", 10),
    ],
    (lead) => {
      const r = lead.detail.research;
      return r ? [[r.researchedAt, r.model, r.brief, r.sources.length]] : [];
    },
  );
}

function traitsSheet(s: ExportSnapshot): Sheet {
  return leadSheet(
    s,
    "Traits",
    "The traits read from each lead's research brief.",
    [
      col("trait", "The trait's name", 20),
      col("value", "The trait's answer", 16),
      col("reason", "Why the model answered so", 60),
      col("sources", "The URLs of the brief's sources the answer rests on, one per line", 50),
    ],
    (lead) => {
      const r = lead.detail.research;
      if (!r) return [];
      const urlOf = new Map(r.sources.map((src) => [src.n, src.url]));
      return r.traits.map((t): Cell[] => [
        t.trait,
        t.answer,
        t.reason,
        t.sources.flatMap((n) => urlOf.get(n) ?? []).join("\n"),
      ]);
    },
  );
}

function sourcesSheet(s: ExportSnapshot): Sheet {
  return leadSheet(
    s,
    "Sources",
    "The sources that found each lead.",
    [
      col("source_name", "The source's name", 28),
      col("source_url", "Where the source listed the company", 50),
    ],
    (lead) => lead.detail.company.sources.map((src): Cell[] => [src.name, src.sourceUrl]),
  );
}

interface ServiceStanding {
  slug: string;
  evaluation: ServiceEvaluationView | undefined;
  fit: LeadFit | undefined;
}

/** A lead's services that have an evaluation or a fit, evaluations first. */
function standings(lead: ExportLead): ServiceStanding[] {
  const fits = new Map(lead.detail.fits.map((f) => [f.serviceSlug, f]));
  const result: ServiceStanding[] = lead.detail.evaluations.map((evaluation) => ({
    slug: evaluation.serviceSlug,
    evaluation,
    fit: fits.get(evaluation.serviceSlug),
  }));
  const seen = new Set(result.map((r) => r.slug));
  for (const fit of lead.detail.fits) {
    if (!seen.has(fit.serviceSlug))
      result.push({ slug: fit.serviceSlug, evaluation: undefined, fit });
  }
  return result;
}

function verdictOf(standing: ServiceStanding, cutoff: number): string {
  const { fit, evaluation } = standing;
  if (fit) return fitVerdict(fit.latest, fit.rulesPass, fit.ranks, cutoff);
  if (evaluation?.disqualified) return "disqualified by a rule";
  if (evaluation && !evaluation.passed) {
    return `rule score ${evaluation.score} below threshold ${evaluation.threshold}`;
  }
  return "no fit yet";
}

function fitRow(standing: ServiceStanding, cutoff: number): Cell[] {
  const { fit, evaluation } = standing;
  const latest = fit?.latest;
  const rules = latest?.rules ?? null;
  return [
    standing.slug,
    fit?.serviceName ?? evaluation?.serviceName ?? standing.slug,
    latest ? latest.ruleScore : (evaluation?.score ?? null),
    latest ? (rules?.threshold ?? null) : (evaluation?.threshold ?? null),
    latest ? (rules?.passed ?? null) : (evaluation?.passed ?? false),
    latest ? (rules?.disqualified ?? null) : (evaluation?.disqualified ?? false),
    latest?.id ?? null,
    latest?.score ?? null,
    latest?.adjustedScore ?? null,
    fit ? fit.ranks : null,
    verdictOf(standing, cutoff),
    latest ? latest.rationale.map((r) => r.text).join(" ") : null,
    latest?.citationsHeld ?? null,
    latest?.citationsTotal ?? null,
    latest?.model ?? null,
    latest?.promptVersion ?? null,
    latest?.createdAt ?? null,
  ];
}

function fitsSheet(s: ExportSnapshot): Sheet {
  return leadSheet(
    s,
    "Fits",
    "Each lead's standing with every service that has a rule result or a fit.",
    [
      col("service_slug", "The service's slug", 24),
      col("service_name", "The service's name", 28),
      col("rule_score", "The rule score the fit was made with, or the live one without a fit", 10),
      col("rule_threshold", "Rule score the service needs", 10),
      col("rules_passed", "True when the rules passed for the fit, or pass now without one", 10),
      col("rule_disqualified", "True when a rule disqualifies the service", 12),
      col("fit_id", "The current fit's id, empty without a fit", 38),
      col("fit_score", "The fit's score", 10),
      col("adjusted_score", "The fit's score after the lead's weights", 10),
      col("ranks", "True when the fit counts toward ranking", 10),
      col("verdict", "Where the service stands against the cutoff", 36),
      col("reason", "The fit's rationale", 60),
      col("citations_held", "Citations that still resolve", 10),
      col("citations_total", "Citations the fit made", 10),
      col("model", "The model that made the fit", 24),
      col("prompt_version", "The prompt version of the fit", 14),
      col("fitted_at", "When the fit was made", 22),
    ],
    (lead) => standings(lead).map((st) => fitRow(st, s.cutoff)),
  );
}

function rulesSheet(s: ExportSnapshot): Sheet {
  return leadSheet(
    s,
    "Rules",
    "Each service's rules for each lead, matched or missed.",
    [
      col("service_slug", "The service's slug", 24),
      col("rule_id", "The rule's id", 20),
      col("rule_label", "What the rule says", 40),
      col("matched", "True when the rule matched", 10),
      col("points", "Points the rule is worth, empty for a disqualifying or rank rule", 10),
      col("disqualifies", "True when a match disqualifies the service", 12),
      col("rank", "Factor a match multiplies the lead score by, empty unless a rank rule", 10),
      col("detail", "Why a missed rule earned nothing", 50),
    ],
    (lead) => {
      const fitted = new Set(lead.detail.fits.map((f) => f.serviceSlug));
      const live = lead.detail.evaluations.filter((ev) => !fitted.has(ev.serviceSlug));
      const stored = lead.detail.fits.flatMap((f) =>
        f.latest.rules ? [{ serviceSlug: f.serviceSlug, ...f.latest.rules }] : [],
      );
      const all = [...stored, ...live].sort((x, y) => x.serviceSlug.localeCompare(y.serviceSlug));
      return all.flatMap((ev): Cell[][] => [
        ...ev.matches.map((m): Cell[] => [
          ev.serviceSlug,
          m.ruleId,
          m.label,
          true,
          m.points,
          m.disqualify,
          m.rank ?? null,
          null,
        ]),
        ...ev.misses.map((m): Cell[] => [
          ev.serviceSlug,
          m.ruleId,
          m.label,
          false,
          m.points,
          m.disqualify,
          m.rank ?? null,
          ruleMissText(m),
        ]),
      ]);
    },
  );
}

function citationCells(citation: CitationView): Cell[] {
  if (citation.source === "signal") {
    return [
      "signal",
      citation.key,
      citation.signal.url,
      citation.firstSeenAt,
      citation.signal.evidence ?? "",
    ];
  }
  if (citation.source === "web") {
    return ["web", null, citation.url, citation.researchedAt, citation.citedText];
  }
  return ["page", null, citation.url, citation.fetchedAt, citation.excerpt];
}

function evidenceRows(
  slug: string,
  part: string,
  sentences: { text: string; citations: CitationView[] }[],
): Cell[][] {
  return sentences.flatMap((sentence, i): Cell[][] => {
    const head: Cell[] = [slug, part, i + 1, sentence.text];
    if (sentence.citations.length === 0) return [[...head, null, null, null, null, null]];
    return sentence.citations.map((c) => [...head, ...citationCells(c)]);
  });
}

function evidenceSheet(s: ExportSnapshot): Sheet {
  return leadSheet(
    s,
    "Evidence",
    "Each sentence of a fit's rationale and disqualifiers with the signal, page or web source it cites.",
    [
      col("service_slug", "The service's slug", 24),
      col("part", "rationale or disqualifier", 14),
      col("sentence_no", "The sentence's position in its part, from 1", 10),
      col("sentence", "The sentence", 60),
      col("citation", "signal, page or web, empty for an uncited sentence", 10),
      col("signal_key", "The cited signal's key", 30),
      col("url", "The cited signal's, page's or web source's URL", 44),
      col(
        "date",
        "When the signal was first seen, the page fetched or the web source researched",
        22,
      ),
      col(
        "excerpt",
        "The signal's evidence, the page's excerpt or the web source's cited text",
        60,
      ),
    ],
    (lead) =>
      lead.detail.fits.flatMap((fit) => [
        ...evidenceRows(fit.serviceSlug, "rationale", fit.latest.rationale),
        ...evidenceRows(fit.serviceSlug, "disqualifier", fit.latest.disqualifiers),
      ]),
  );
}

/** The sheets that rank and explain each lead, plus the services on offer. */
export function rankingSheets(s: ExportSnapshot, webOrigin: string): Sheet[] {
  return [
    offerSheet(s),
    offerTermsSheet(s),
    leadsSheet(s, webOrigin),
    pitchedSheet(s),
    breakdownSheet(s),
    industriesSheet(s),
    researchSheet(s),
    traitsSheet(s),
    sourcesSheet(s),
    fitsSheet(s),
    rulesSheet(s),
    evidenceSheet(s),
  ];
}
