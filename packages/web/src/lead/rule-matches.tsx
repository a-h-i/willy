import type {
  SnapshotRuleMatchView,
  SnapshotRuleMissView,
  SnapshotRuleSignal,
} from "@willy/shared";
import { Check, Clock, X } from "lucide-react";
import { EvidenceChip } from "./evidence-chip";

/** The open-state key of a chip: the same label is a different chip in another fit. */
export const openKey = (fitId: string, id: string) => `${fitId}:${id}`;

export const SUBHEAD = "m-0 text-label text-ink-muted";

/** A rule result as a fit's snapshot stores it; a live evaluation fits it too. */
export interface RuleResult {
  score: number;
  threshold: number;
  passed: boolean;
  disqualified: boolean;
  matches: SnapshotRuleMatchView[];
  misses: SnapshotRuleMissView[];
}

export interface ChipProps {
  slug: string;
  fitId: string;
  openChips: Set<string>;
  setChipOpen: (id: string, open: boolean) => void;
  onFlag?: (key: string, flagged: boolean) => void;
}

function SignalChips({
  slug,
  fitId,
  ruleId,
  signals,
  openChips,
  setChipOpen,
  onFlag,
}: ChipProps & { ruleId: string; signals: SnapshotRuleSignal[] }) {
  return signals.map((s, i) => {
    if (!s.signal) {
      return (
        <code key={s.key} className="font-mono text-evidence text-ink-muted">
          {s.key}
        </code>
      );
    }
    const id = `ev-${slug}-rule-${ruleId}-${i}`;
    return (
      <EvidenceChip
        key={s.key}
        id={id}
        label=""
        citation={{
          source: "signal",
          key: s.key,
          signal: s.signal,
          firstSeenAt: s.firstSeenAt ?? s.signal.observedAt,
          flagged: s.flagged,
        }}
        open={openChips.has(openKey(fitId, id))}
        onOpenChange={(o) => setChipOpen(openKey(fitId, id), o)}
        onFlag={onFlag}
        observed={s.firstSeenAt === null}
      />
    );
  });
}

function MatchItem({ match, ...chips }: { match: SnapshotRuleMatchView } & ChipProps) {
  const steps = match.checked.map((c) => c.step).join(", ");
  const at = match.checked
    .map((c) => c.at)
    .sort()
    .at(-1);
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-2">
      <Check aria-hidden size={16} strokeWidth={1.75} className="text-accent" />
      <code className="font-mono text-evidence">{match.label}</code>
      <span className="text-caption text-ink-muted">
        matched
        {match.points !== null && ` · ${match.points} points`}
        {match.disqualify && " · disqualifies"}
        {match.checked.length > 0 &&
          ` · none found after ${steps}${at ? ` (checked ${at.slice(0, 10)})` : ""}`}
      </span>
      <SignalChips ruleId={match.ruleId} signals={match.signals} {...chips} />
    </li>
  );
}

function missText(miss: SnapshotRuleMissView): string {
  const { reason } = miss;
  if (reason.kind === "pending") return `not checked yet · waiting on ${reason.steps.join(", ")}`;
  if (miss.disqualify)
    return reason.kind === "fact" && !reason.known
      ? "fact unknown · not triggered · disqualifies"
      : "not triggered · disqualifies";
  const lost = `no match · 0 of ${miss.points} points`;
  if (reason.kind === "short") return `${lost} · found ${reason.found} of ${reason.needed}`;
  if (reason.kind === "present") return `${lost} · present, expected absent`;
  if (reason.kind === "fact") return `${lost} · ${reason.known ? "fact is false" : "fact unknown"}`;
  return lost;
}

function MissItem({ miss, ...chips }: { miss: SnapshotRuleMissView } & ChipProps) {
  const pending = miss.reason.kind === "pending";
  const notFired = miss.disqualify && !pending;
  const Icon = pending ? Clock : notFired ? Check : X;
  const signals = "signals" in miss.reason ? miss.reason.signals : [];
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-2">
      <Icon
        aria-hidden
        size={16}
        strokeWidth={1.75}
        className={pending || notFired ? "text-ink-muted" : "text-danger-text"}
      />
      <code className="font-mono text-evidence">{miss.label}</code>
      <span className="text-caption text-ink-muted">{missText(miss)}</span>
      <SignalChips ruleId={miss.ruleId} signals={signals} {...chips} />
    </li>
  );
}

/** A rule result: its score line, then the rules that matched and those that missed. */
export function RuleMatches({ result, ...chips }: { result: RuleResult } & ChipProps) {
  const verdict = result.disqualified ? "disqualified" : result.passed ? "passes" : "fails";
  return (
    <>
      <div className="flex flex-wrap items-baseline gap-3">
        <h4 className={SUBHEAD}>Rule matches</h4>
        <span className="text-caption text-ink-muted">
          rules score {result.score} · passes at {result.threshold} · {verdict}
        </span>
      </div>
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        {result.matches.map((m) => (
          <MatchItem key={m.ruleId} match={m} {...chips} />
        ))}
        {result.misses.map((m) => (
          <MissItem key={m.ruleId} miss={m} {...chips} />
        ))}
      </ul>
    </>
  );
}
