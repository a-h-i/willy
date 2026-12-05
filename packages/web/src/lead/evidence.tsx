import { useQueryClient } from "@tanstack/react-query";
import type { LeadDetail, RequalifyResult } from "@willy/shared";
import { useEffect, useRef, useState } from "react";
import { guarded } from "../api";
import { useClient } from "../client-context";
import { Button } from "../ui/button";
import { ConfirmDialog } from "../ui/confirm-dialog";
import { type CardState, chipIdOf, FitCard, Item, labelsOf } from "./fit-card";
import { ResearchPanel } from "./research";
import { openKey, RuleMatches } from "./rule-matches";
import { SKIP_REASONS } from "./signal-render";

function Requalify({ lead }: { lead: LeadDetail }) {
  const client = useClient();
  const queryClient = useQueryClient();
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const active = lead.activeFitJobs.length > 0;
  const wasActive = useRef(false);

  useEffect(() => {
    if (wasActive.current && !active) setNotice(null);
    wasActive.current = active;
  }, [active]);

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
      {active && <span className="text-caption text-ink-muted">re-qualify queued</span>}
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
export function Evidence({
  lead,
  cite,
  showFit,
}: {
  lead: LeadDetail;
  cite?: string;
  showFit?: { slug: string; n: number };
}) {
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
  const reveal: CardState["reveal"] = {
    open: (slug, id, fitId) => {
      setFitOpen(slug, true);
      setChipOpen(openKey(fitId, id), true);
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

  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when a new request arrives
  useEffect(() => {
    if (!showFit) return;
    setFitOpen(showFit.slug, true);
    setScrollTo(`fit-${showFit.slug}`);
  }, [showFit]);

  const topFit = lead.fits.find((f) => f.serviceSlug === topSlug);
  // biome-ignore lint/correctness/useExhaustiveDependencies: reveal only sets state
  useEffect(() => {
    if (!cite || !topFit || handledCite.current === cite) return;
    handledCite.current = cite;
    const label = labelsOf(topFit.latest).get(cite);
    if (label)
      reveal.open(topFit.serviceSlug, chipIdOf(topFit.serviceSlug, label), topFit.latest.id);
  }, [cite, topFit]);

  const onFlag: CardState["onFlag"] = (signalKey, flagged) =>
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

  const ruleOnly = lead.evaluations.filter(
    (e) => !lead.fits.some((f) => f.serviceSlug === e.serviceSlug),
  );
  const marks = Object.entries(lead.flagCounts);
  const state: CardState = { openChips, setChipOpen, onFlag, reveal };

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
        {lead.fits.map((service) => (
          <FitCard
            key={service.serviceSlug}
            lead={lead}
            service={service}
            open={openFits.has(service.serviceSlug)}
            onOpenChange={(o) => setFitOpen(service.serviceSlug, o)}
            state={state}
          />
        ))}
        {ruleOnly.map((e) => (
          <Item
            key={e.serviceSlug}
            id={`fit-${e.serviceSlug}`}
            name={e.serviceName}
            badge={e.score}
            caption={`rules only · ${e.disqualified ? "disqualified" : e.passed ? "passes" : "fails"}`}
            open={openFits.has(e.serviceSlug)}
            onOpenChange={(o) => setFitOpen(e.serviceSlug, o)}
          >
            <p className="m-0 text-ink-muted">No fits yet</p>
            <RuleMatches
              result={e}
              slug={e.serviceSlug}
              fitId="live"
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
      <ResearchPanel research={lead.research} />
    </section>
  );
}
