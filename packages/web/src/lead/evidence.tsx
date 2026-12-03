import * as Collapsible from "@radix-ui/react-collapsible";
import { useQueryClient } from "@tanstack/react-query";
import {
  type CitationView,
  citationLabels,
  type LeadDetail,
  type LeadFit,
  type RequalifyResult,
  type RuleMatchView,
  type RuleMissView,
  ratingCounts,
  type ServiceEvaluationView,
} from "@willy/shared";
import { Check, ChevronDown, Clock, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { guarded } from "../api";
import { useClient } from "../client-context";
import { twoDecimals } from "../format";
import { Button } from "../ui/button";
import { ConfirmDialog } from "../ui/confirm-dialog";
import { EvidenceChip } from "./evidence-chip";
import { SKIP_REASONS } from "./signal-render";

type Flag = (key: string, flagged: boolean) => void;

/** A service's current fit with its live standing, flattened for rendering. */
type FitView = LeadFit["latest"] & { rulesPass: boolean; ranks: boolean; history: number };

const fitViewOf = (f: LeadFit): FitView => ({
  ...f.latest,
  serviceSlug: f.serviceSlug,
  serviceName: f.serviceName,
  rulesPass: f.rulesPass,
  ranks: f.ranks,
  history: f.total - 1,
});

const keyOf = (c: CitationView) => (c.source === "page" ? `page:${c.url}` : c.key);

function labelsOf(fit: FitView) {
  return citationLabels(
    [...fit.rationale, ...fit.disqualifiers].map((s) => ({ citationKeys: s.citations.map(keyOf) })),
  );
}

const chipId = (slug: string, label: string) => `ev-${slug}-${label}`;

/** Each citation's chip is listed once, under the first claim or disqualifier that cites it. */
function chipsByOwner(fit: FitView) {
  const seen = new Set<string>();
  const own = (citations: CitationView[]) =>
    citations.filter((c) => !seen.has(keyOf(c)) && seen.add(keyOf(c)));
  const claims = fit.rationale
    .filter((s) => s.citations.length > 0)
    .map((s) => ({ text: s.text, chips: own(s.citations) }));
  const disqualifiers = fit.disqualifiers.map((d) => ({ ...d, chips: own(d.citations) }));
  return { claims, disqualifiers };
}

function fitCaption(fit: FitView, cutoff: number) {
  if (!fit.rulesPass) return "rules no longer pass";
  if (fit.disqualifiers.some((d) => d.counts)) return "LLM disqualified";
  if (!fit.ranks) return "not ranked";
  return fit.adjustedScore >= cutoff ? `ready · cutoff ${cutoff}` : `below cutoff ${cutoff}`;
}

function citationSummary(fit: FitView) {
  if (fit.citationsTotal === 0) return "no citations";
  return `${fit.citationsHeld} of ${fit.citationsTotal} citations hold`;
}

interface Reveal {
  open: (slug: string, id: string) => void;
}

function ChipsFor({
  slug,
  citations,
  labels,
  openChips,
  setChipOpen,
  onFlag,
}: {
  slug: string;
  citations: CitationView[];
  labels: Map<string, string>;
  openChips: Set<string>;
  setChipOpen: (id: string, open: boolean) => void;
  onFlag: Flag;
}) {
  return (
    <div className="flex flex-wrap gap-2">
      {citations.flatMap((c) => {
        const key = keyOf(c);
        const label = labels.get(key);
        if (!label) return [];
        const id = chipId(slug, label);
        return [
          <EvidenceChip
            key={key}
            id={id}
            label={label}
            citation={c}
            open={openChips.has(id)}
            onOpenChange={(o) => setChipOpen(id, o)}
            onFlag={onFlag}
          />,
        ];
      })}
    </div>
  );
}

function Rationale({
  fit,
  labels,
  reveal,
}: {
  fit: FitView;
  labels: Map<string, string>;
  reveal: Reveal;
}) {
  return (
    <p className="m-0">
      {fit.rationale.map((s, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: sentences can repeat
        <span key={i}>
          {i > 0 && " "}
          {s.text}
          {s.uncited && <span className="ml-1 text-caption text-ink-muted">uncited</span>}
          {s.citations.map((c) => {
            const label = labels.get(keyOf(c));
            if (!label) return null;
            const id = chipId(fit.serviceSlug, label);
            return (
              <a
                key={id}
                href={`#${id}`}
                onClick={(e) => {
                  e.preventDefault();
                  reveal.open(fit.serviceSlug, id);
                }}
                className="ml-1 font-mono text-caption font-medium text-status-replied no-underline hover:underline"
              >
                [{label}]
              </a>
            );
          })}
        </span>
      ))}
    </p>
  );
}

const SUBHEAD = "m-0 text-label text-ink-muted";

type RuleSignal = RuleMatchView["signals"][number];

function SignalChips({
  slug,
  ruleId,
  signals,
  openChips,
  setChipOpen,
  onFlag,
}: {
  slug: string;
  ruleId: string;
  signals: RuleSignal[];
  openChips: Set<string>;
  setChipOpen: (id: string, open: boolean) => void;
  onFlag: Flag;
}) {
  return signals.map((s, i) => {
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
          firstSeenAt: s.firstSeenAt,
          flagged: s.flagged,
        }}
        open={openChips.has(id)}
        onOpenChange={(o) => setChipOpen(id, o)}
        onFlag={onFlag}
      />
    );
  });
}

interface ChipProps {
  slug: string;
  openChips: Set<string>;
  setChipOpen: (id: string, open: boolean) => void;
  onFlag: Flag;
}

function MatchItem({ match, ...chips }: { match: RuleMatchView } & ChipProps) {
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

function missText(miss: RuleMissView): string {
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

function MissItem({ miss, ...chips }: { miss: RuleMissView } & ChipProps) {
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

function RuleMatches({
  evaluation,
  openChips,
  setChipOpen,
  onFlag,
}: {
  evaluation: ServiceEvaluationView;
  openChips: Set<string>;
  setChipOpen: (id: string, open: boolean) => void;
  onFlag: Flag;
}) {
  const chips = { slug: evaluation.serviceSlug, openChips, setChipOpen, onFlag };
  const verdict = evaluation.disqualified ? "disqualified" : evaluation.passed ? "passes" : "fails";
  return (
    <>
      <div className="flex flex-wrap items-baseline gap-3">
        <h4 className={SUBHEAD}>Rule matches</h4>
        <span className="text-caption text-ink-muted">
          rules score {evaluation.score} · passes at {evaluation.threshold} · {verdict}
        </span>
      </div>
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        {evaluation.matches.map((m) => (
          <MatchItem key={m.ruleId} match={m} {...chips} />
        ))}
        {evaluation.misses.map((m) => (
          <MissItem key={m.ruleId} miss={m} {...chips} />
        ))}
      </ul>
    </>
  );
}

interface ItemProps {
  name: string;
  badge: number;
  caption: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: React.ReactNode;
}

function Item({ name, badge, caption, open, onOpenChange, children }: ItemProps) {
  return (
    <Collapsible.Root
      open={open}
      onOpenChange={onOpenChange}
      className="overflow-hidden rounded-lg bg-raised"
    >
      <h3 className="m-0">
        <Collapsible.Trigger className="group flex w-full cursor-pointer items-center gap-3 border-0 bg-transparent px-6 py-4 text-left font-sans text-heading text-ink transition-colors duration-160 ease-out hover:bg-overlay">
          <span>{name}</span>
          <span className="inline-grid h-5 min-w-7 place-items-center rounded-pill bg-accent px-1.5 font-mono text-caption font-medium text-accent-ink">
            {twoDecimals(badge)}
          </span>
          <span className="text-caption font-medium text-ink-muted">{caption}</span>
          <ChevronDown
            aria-hidden
            size={20}
            strokeWidth={1.75}
            className="ml-auto shrink-0 text-ink-muted transition-transform duration-200 ease-out group-data-[state=open]:rotate-180"
          />
        </Collapsible.Trigger>
      </h3>
      <Collapsible.Content className="flex flex-col gap-3 px-6 pb-6">
        {children}
      </Collapsible.Content>
    </Collapsible.Root>
  );
}

function Requalify({ lead }: { lead: LeadDetail }) {
  const client = useClient();
  const queryClient = useQueryClient();
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);

  const requalify = () =>
    guarded(async () => {
      setError(null);
      const res = await client.leads[":companyId"].requalify.$post({
        param: { companyId: lead.company.id },
        json: {},
      });
      if (!res.ok) return setError("Could not re-qualify the lead.");
      const result = (await res.json()) as RequalifyResult;
      const skipped = result.skipped.map((s) => `${s.service}: ${SKIP_REASONS[s.reason]}`);
      setNotice([`${result.queued} queued`, ...skipped].join("; "));
      await queryClient.invalidateQueries({ queryKey: ["lead", lead.company.id] });
      await queryClient.invalidateQueries({ queryKey: ["leads"] });
    }, setError);

  return (
    <div className="flex flex-wrap items-center gap-3">
      <Button size="sm" onClick={() => (lead.prospect ? requalify() : setAsking(true))}>
        Re-qualify
      </Button>
      {lead.activeFitJobs.length > 0 && (
        <span className="text-caption text-ink-muted">re-qualify queued</span>
      )}
      {notice && <span className="text-caption text-ink-muted">{notice}</span>}
      {error && (
        <span role="alert" className="text-caption text-danger-text">
          {error}
        </span>
      )}
      <ConfirmDialog
        title="Re-qualify this lead?"
        description="It goes back to new and is assessed again from scratch. Its history and old fits are kept."
        confirmLabel="Re-qualify"
        open={asking}
        onOpenChange={setAsking}
        onConfirm={requalify}
      />
    </div>
  );
}

const prefersReducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** One accordion item per service with its fit, claims and cited evidence, rule matches and Re-qualify. */
export function Evidence({ lead, cite }: { lead: LeadDetail; cite?: string }) {
  const client = useClient();
  const queryClient = useQueryClient();
  const companyId = lead.company.id;
  const topSlug = lead.topService?.slug ?? lead.fits[0]?.serviceSlug;
  const [openFits, setOpenFits] = useState(() => new Set(topSlug ? [topSlug] : []));
  const [openChips, setOpenChips] = useState(() => new Set<string>());
  const [scrollTo, setScrollTo] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const handledCite = useRef<string | undefined>(undefined);

  const toggle = (set: Set<string>, value: string, on: boolean) => {
    const next = new Set(set);
    if (on) next.add(value);
    else next.delete(value);
    return next;
  };
  const setFitOpen = (slug: string, on: boolean) => setOpenFits((s) => toggle(s, slug, on));
  const setChipOpen = (id: string, on: boolean) => setOpenChips((s) => toggle(s, id, on));
  const reveal: Reveal = {
    open: (slug, id) => {
      setFitOpen(slug, true);
      setChipOpen(id, true);
      setScrollTo(id);
    },
  };

  useEffect(() => {
    if (!scrollTo) return;
    const target = document.getElementById(scrollTo);
    target?.scrollIntoView({
      behavior: prefersReducedMotion() ? "auto" : "smooth",
      block: "center",
    });
    target?.querySelector("button")?.focus({ preventScroll: true });
    setScrollTo(null);
  }, [scrollTo]);

  const fitViews = lead.fits.map(fitViewOf);
  const topFit = fitViews.find((f) => f.serviceSlug === topSlug);
  // biome-ignore lint/correctness/useExhaustiveDependencies: reveal only sets state
  useEffect(() => {
    if (!cite || !topFit || handledCite.current === cite) return;
    handledCite.current = cite;
    const label = labelsOf(topFit).get(cite);
    if (label) reveal.open(topFit.serviceSlug, chipId(topFit.serviceSlug, label));
  }, [cite, topFit]);

  const onFlag: Flag = (signalKey, flagged) =>
    guarded(async () => {
      setError(null);
      const res = await client.leads[":companyId"].flags.$post({
        param: { companyId },
        json: { signalKey, flagged },
      });
      if (!res.ok) return setError("Could not flag the signal.");
      await queryClient.invalidateQueries({ queryKey: ["lead", companyId] });
      await queryClient.invalidateQueries({ queryKey: ["leads"] });
    }, setError);

  const evaluationOf = (slug: string) => lead.evaluations.find((e) => e.serviceSlug === slug);
  const ruleOnly = lead.evaluations.filter(
    (e) => !lead.fits.some((f) => f.serviceSlug === e.serviceSlug),
  );
  const marks = Object.entries(lead.flagCounts);

  return (
    <section aria-labelledby="ev-title" className="flex min-w-0 flex-col gap-4">
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <h2 id="ev-title" className="m-0 text-title">
          Fit evaluation
        </h2>
        <span className="text-caption text-ink-muted">
          willy's fit per service, with the signals it cites
          {marks.length > 0 && ` · wrong? marks: ${marks.map(([t, n]) => `${t} ${n}`).join(", ")}`}
        </span>
      </div>
      {error && (
        <p role="alert" className="m-0 text-danger-text">
          {error}
        </p>
      )}
      <div className="flex flex-col gap-2">
        {fitViews.map((fit) => {
          const labels = labelsOf(fit);
          const evaluation = evaluationOf(fit.serviceSlug);
          const { claims, disqualifiers } = chipsByOwner(fit);
          const chips = {
            slug: fit.serviceSlug,
            labels,
            openChips,
            setChipOpen,
            onFlag,
          };
          return (
            <Item
              key={fit.serviceSlug}
              name={fit.serviceName}
              badge={fit.score}
              caption={fitCaption(fit, lead.qualifyCutoff)}
              open={openFits.has(fit.serviceSlug)}
              onOpenChange={(o) => setFitOpen(fit.serviceSlug, o)}
            >
              <p className="m-0 text-caption text-ink-muted">
                {citationSummary(fit)}
                {fit.adjustedScore !== fit.score && ` · adjusted ${twoDecimals(fit.adjustedScore)}`}
                {fit.history > 0 && ` · ${fit.history} earlier fits`}
              </p>
              {fit.ratings && fit.ratings.length > 0 && (
                <p className="m-0 text-caption text-ink-muted">
                  {ratingCounts(fit.ratings.map((r) => r.evidence))}
                </p>
              )}
              <Rationale fit={fit} labels={labels} reveal={reveal} />
              {fit.ratings && fit.ratings.length > 0 && (
                <>
                  <h4 id={`targets-${fit.serviceSlug}`} className={SUBHEAD}>
                    Targets
                  </h4>
                  <ul
                    aria-labelledby={`targets-${fit.serviceSlug}`}
                    className="m-0 flex list-none flex-col gap-2 p-0"
                  >
                    {fit.ratings.map((r, i) => (
                      // biome-ignore lint/suspicious/noArrayIndexKey: targets can repeat
                      <li key={i}>
                        {r.target} — {r.evidence}
                      </li>
                    ))}
                  </ul>
                </>
              )}
              {claims.length > 0 && (
                <>
                  <h4 className={SUBHEAD}>Claims</h4>
                  <ul className="m-0 flex list-none flex-col gap-3 p-0">
                    {claims.map((s, i) => (
                      // biome-ignore lint/suspicious/noArrayIndexKey: sentences can repeat
                      <li key={i} className="flex flex-col gap-2 border-line border-t pt-3">
                        <span>{s.text}</span>
                        <ChipsFor citations={s.chips} {...chips} />
                      </li>
                    ))}
                  </ul>
                </>
              )}
              {disqualifiers.length > 0 && (
                <>
                  <h4 className={SUBHEAD}>Disqualifiers</h4>
                  <ul className="m-0 flex list-none flex-col gap-3 p-0">
                    {disqualifiers.map((d, i) => (
                      // biome-ignore lint/suspicious/noArrayIndexKey: sentences can repeat
                      <li key={i} className="flex flex-col gap-2 border-line border-t pt-3">
                        <span>
                          {d.text}
                          {!d.counts && (
                            <span className="ml-2 text-caption text-ink-muted">not counted</span>
                          )}
                        </span>
                        <ChipsFor citations={d.chips} {...chips} />
                      </li>
                    ))}
                  </ul>
                </>
              )}
              {evaluation && (
                <RuleMatches
                  evaluation={evaluation}
                  openChips={openChips}
                  setChipOpen={setChipOpen}
                  onFlag={onFlag}
                />
              )}
            </Item>
          );
        })}
        {ruleOnly.map((e) => (
          <Item
            key={e.serviceSlug}
            name={e.serviceName}
            badge={e.score}
            caption={`rules only · ${e.disqualified ? "disqualified" : e.passed ? "passes" : "fails"}`}
            open={openFits.has(e.serviceSlug)}
            onOpenChange={(o) => setFitOpen(e.serviceSlug, o)}
          >
            <RuleMatches
              evaluation={e}
              openChips={openChips}
              setChipOpen={setChipOpen}
              onFlag={onFlag}
            />
          </Item>
        ))}
        {lead.fits.length === 0 && ruleOnly.length === 0 && (
          <p className="m-0 text-ink-muted">No fits yet.</p>
        )}
      </div>
      <Requalify lead={lead} />
    </section>
  );
}
