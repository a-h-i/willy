import { bestScore, type ServiceView } from "@willy/shared";
import { col, leadSheet } from "./lead-sheet";
import type { ExportSnapshot } from "./read";
import type { Cell, Sheet } from "./workbook";

function serviceState(service: ServiceView): string {
  if (service.active) return "active";
  return service.activatedAt ? "deactivated" : "unactivated";
}

function offerSheet(s: ExportSnapshot): Sheet {
  const rows = s.services.map((service): Cell[] => [
    service.slug,
    service.name,
    serviceState(service),
    service.pitch,
    service.priceNotes,
    service.priorityWeight,
  ]);
  return {
    name: "Offer",
    about: "Every service, one row each.",
    columns: [
      col("service_slug", "The service's slug", 24),
      col("service_name", "The service's name", 28),
      col("state", "active, deactivated or unactivated", 14),
      col("pitch", "The service's pitch", 50),
      col("price_notes", "The service's price notes", 36),
      col("priority_weight", "The service's priority, 0 to 1", 12),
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
      col("domain", "The company's domain", 28),
      col("status", "The lead's status", 12),
      col("ready_since", "When the lead got its current status", 22),
      col("last_activity_at", "The lead's latest activity", 22),
      col("first_found_by", "The first pipeline that found the company", 24),
      col("other_found_by", "How many other pipelines found it", 10),
      col("probably_cold", "True when the lead is probably cold", 10),
      col("prospect", "True when the lead is a prospect", 10),
      col("best_score", "The lead's best score for an active service; empty with none", 10),
      col(
        "services",
        "Each service at or above the cutoff with its score, best first, joined with a comma",
        36,
      ),
      col("lead_link", "Link to the Lead page", 44),
    ],
    ({ card }) => {
      const best = bestScore(card);
      const fitting = card.readiness.filter((r) => !r.disqualified && r.score >= s.query.cutoff);
      return [
        [
          card.domain,
          card.status,
          card.statusAt,
          card.lastActivityAt,
          card.firstFoundBy,
          card.otherFoundBy,
          card.probablyCold,
          card.prospect,
          best < 0 ? null : best,
          fitting.length === 0
            ? null
            : fitting.map((r) => `${r.service.name} (${r.score})`).join(", "),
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

function foundBySheet(s: ExportSnapshot): Sheet {
  return leadSheet(
    s,
    "Found by",
    "The pipelines that found each lead, the first finder first.",
    [
      col("pipeline", "The pipeline's name", 28),
      col("source_url", "Where the pipeline found the company", 50),
      col("first_seen_at", "When the pipeline first found it", 22),
    ],
    (lead) => lead.detail.company.foundBy.map((f): Cell[] => [f.name, f.sourceUrl, f.firstSeenAt]),
  );
}

/** The services on offer and the Ready leads with their pitches and the pipelines that found them. */
export function offerSheets(s: ExportSnapshot, webOrigin: string): Sheet[] {
  return [
    offerSheet(s),
    offerTermsSheet(s),
    leadsSheet(s, webOrigin),
    pitchedSheet(s),
    foundBySheet(s),
  ];
}
