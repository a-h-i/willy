import type { FitSnapshotView, RuleMissView, SnapshotRuleMissView } from "./leads";

/** Why a rule earned nothing, as the Lead page words it. */
export function ruleMissText(
  miss: Pick<RuleMissView | SnapshotRuleMissView, "points" | "disqualify" | "rank" | "reason">,
): string {
  const { reason } = miss;
  if (reason.kind === "unresearched") return "not researched yet";
  if (reason.kind === "pending") return `not checked yet · waiting on ${reason.steps.join(", ")}`;
  if (miss.disqualify)
    return reason.kind === "fact" && !reason.known
      ? "fact unknown · not triggered · disqualifies"
      : "not triggered · disqualifies";
  if (miss.rank != null) return `no match · rank ×${miss.rank} not applied`;
  const lost = `no match · 0 of ${miss.points} points`;
  if (reason.kind === "short") return `${lost} · found ${reason.found} of ${reason.needed}`;
  if (reason.kind === "present") return `${lost} · present, expected absent`;
  if (reason.kind === "fact") return `${lost} · ${reason.known ? "fact is false" : "fact unknown"}`;
  return lost;
}

/** The fit card's one-line verdict against the cutoff. */
export function fitVerdict(
  fit: Pick<FitSnapshotView, "disqualifiers" | "adjustedScore">,
  rulesPass: boolean,
  ranks: boolean,
  cutoff: number,
): string {
  if (!rulesPass) return "rules no longer pass";
  if (fit.disqualifiers.some((d) => d.counts)) return "LLM disqualified";
  if (!ranks) return "not ranked";
  return fit.adjustedScore >= cutoff ? `ready · cutoff ${cutoff}` : `below cutoff ${cutoff}`;
}
