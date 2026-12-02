import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useParams } from "@tanstack/react-router";
import type {
  CitationView,
  FitView,
  LeadDetail,
  RequalifyResult,
  RuleMatchView,
  ServiceEvaluationView,
  Signal,
} from "@willy/shared";
import { useState } from "react";
import { guarded } from "../api";
import { useClient } from "../client-context";
import { isHttpUrl, twoDecimals } from "../format";
import { DetailsCard } from "../lead/details-card";
import { LeadHeader } from "../lead/header";
import { LifecycleBar } from "../lead/lifecycle-bar";
import { nextStates } from "../lead/next-states";
import {
  AttachmentsPlaceholder,
  ContactsPlaceholder,
  DraftsPlaceholder,
} from "../lead/placeholders";
import { StatusLog } from "../lead/status-log";
import { useStatusChange } from "../leads/status-change";
import { buttonClass } from "../ui/button";
import { Card } from "../ui/card";
import { ExternalLink } from "../ui/external-link";
import { citationParts, renderSignalValue, SIGNAL_LABELS, SKIP_REASONS } from "./signal-render";

function skipLines(result: RequalifyResult): string[] {
  return result.skipped.map((s) => `${s.service}: ${SKIP_REASONS[s.reason]}`);
}

type Flag = (key: string, flagged: boolean) => void;

function SourceLink({ url }: { url: string }) {
  if (!isHttpUrl(url)) return <small className="muted">{url}</small>;
  return <ExternalLink href={url}>source</ExternalLink>;
}

function WrongToggle({
  signal,
  flagged,
  onToggle,
}: {
  signal: Signal;
  flagged: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={flagged}
      aria-label={`Flag ${SIGNAL_LABELS[signal.type]} ${renderSignalValue(signal)} as wrong`}
      onClick={onToggle}
    >
      wrong?
    </button>
  );
}

function CitationItem({ citation, flag }: { citation: CitationView; flag: Flag }) {
  const p = citationParts(citation);
  const signal = citation.source === "signal" ? citation : null;
  return (
    <li className="citation">
      <span>{p.value}</span> {p.evidence && <code className="evidence">{p.evidence}</code>}{" "}
      <SourceLink url={p.url} />{" "}
      <small className="muted">
        {p.dateLabel} {p.date}
      </small>
      {signal?.seen === "no_longer_seen" && <span className="badge weak">no longer seen</span>}
      {signal?.flagged && <span className="badge weak">flagged</span>}
      {signal && (
        <WrongToggle
          signal={signal.signal}
          flagged={signal.flagged}
          onToggle={() => flag(signal.key, !signal.flagged)}
        />
      )}
    </li>
  );
}

function Citations({ items, flag }: { items: CitationView[]; flag: Flag }) {
  if (items.length === 0) return null;
  return (
    <ul className="citations">
      {items.map((c, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: citations can repeat
        <CitationItem key={i} citation={c} flag={flag} />
      ))}
    </ul>
  );
}

function FitSection({ fit, flag }: { fit: FitView; flag: Flag }) {
  return (
    <section aria-label={`${fit.serviceName} fit`}>
      <h4>{fit.serviceName}</h4>
      <p>
        Score {fit.score}
        {fit.adjustedScore !== fit.score && ` (adjusted ${twoDecimals(fit.adjustedScore)})`} ·{" "}
        <span>
          {fit.citationsTotal === 0
            ? "no citations"
            : `${fit.citationsHeld} of ${fit.citationsTotal} citations hold`}
        </span>
        {fit.history > 0 && ` · ${fit.history} earlier fits`}
      </p>
      {!fit.rulesPass && <p className="error">rules no longer pass</p>}
      {!fit.ranks && <p className="muted">This fit does not rank.</p>}
      <ul>
        {fit.rationale.map((s, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: sentences can repeat
          <li key={i}>
            {s.text}
            {s.uncited && <span className="badge weak">uncited</span>}
            <Citations items={s.citations} flag={flag} />
          </li>
        ))}
      </ul>
      {fit.disqualifiers.length > 0 && (
        <>
          <h5>Disqualifiers</h5>
          <ul>
            {fit.disqualifiers.map((d, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: sentences can repeat
              <li key={i}>
                {d.text}
                {!d.counts && <span className="badge weak">not counted</span>}
                <Citations items={d.citations} flag={flag} />
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

function checkedLine(match: RuleMatchView) {
  const steps = match.checked.map((c) => c.step).join(", ");
  const at = match.checked
    .map((c) => c.at)
    .sort()
    .at(-1);
  return `checked ${steps}${at ? ` on ${at.slice(0, 10)}` : ""}, none found`;
}

function MatchItem({ match, flag }: { match: RuleMatchView; flag: Flag }) {
  return (
    <li>
      {match.label}
      {match.points !== null && ` (${match.points} points)`}
      {match.disqualify && <span className="badge weak">disqualifies</span>}
      {match.signals.length === 0 && match.checked.length > 0 && (
        <small className="muted"> {checkedLine(match)}</small>
      )}
      {match.signals.length > 0 && (
        <ul className="citations">
          {match.signals.map((s) => (
            <li key={s.key} className="citation">
              <span>{renderSignalValue(s.signal)}</span>{" "}
              {s.signal.evidence && <code className="evidence">{s.signal.evidence}</code>}{" "}
              <SourceLink url={s.signal.url} />
              {s.flagged && <span className="badge weak">flagged</span>}
              <WrongToggle
                signal={s.signal}
                flagged={s.flagged}
                onToggle={() => flag(s.key, !s.flagged)}
              />
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

function Evaluation({ evaluation, flag }: { evaluation: ServiceEvaluationView; flag: Flag }) {
  return (
    <section aria-label={`${evaluation.serviceName} rules`}>
      <h4>{evaluation.serviceName}</h4>
      <p>
        Rules score {evaluation.score} of {evaluation.threshold}
        {evaluation.disqualified ? " · disqualified" : evaluation.passed ? " · passes" : " · fails"}
      </p>
      <ul>
        {evaluation.matches.map((m) => (
          <MatchItem key={m.ruleId} match={m} flag={flag} />
        ))}
      </ul>
    </section>
  );
}

function SignalLine({ signal }: { signal: Signal }) {
  return (
    <li>
      {SIGNAL_LABELS[signal.type]}: {renderSignalValue(signal)}{" "}
      {signal.evidence && <code className="evidence">{signal.evidence}</code>}{" "}
      <SourceLink url={signal.url} />
    </li>
  );
}

function Requalify({ lead, onChanged }: { lead: LeadDetail; onChanged: () => Promise<void> }) {
  const client = useClient();
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const requalify = () =>
    guarded(async () => {
      setError(null);
      const res = await client.leads[":companyId"].requalify.$post({
        param: { companyId: lead.company.id },
        json: {},
      });
      if (res.status === 409) return setError("Re-qualifying is not allowed in this state.");
      if (!res.ok) return setError("Could not re-qualify the lead.");
      const result = (await res.json()) as RequalifyResult;
      setNotice([`${result.queued} queued`, ...skipLines(result)].join("; "));
      await onChanged();
    }, setError);

  return (
    <>
      <div className="actions">
        <button type="button" onClick={requalify}>
          Re-qualify
        </button>
        {lead.activeFitJobs.length > 0 && <span className="badge">re-qualify queued</span>}
      </div>
      {notice && <p className="notice">{notice}</p>}
      {error && <p className="error">{error}</p>}
    </>
  );
}

function LeadView({ id }: { id: string }) {
  const client = useClient();
  const queryClient = useQueryClient();
  const { pending, sending } = useStatusChange();
  const [error, setError] = useState<string | null>(null);

  const lead = useQuery({
    queryKey: ["lead", id],
    refetchOnWindowFocus: pending === null && !sending,
    queryFn: async () => {
      const res = await client.leads[":companyId"].$get({ param: { companyId: id } });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`request failed (${res.status})`);
      return (await res.json()) as LeadDetail;
    },
  });
  const refresh = async () => {
    await queryClient.invalidateQueries({ queryKey: ["lead", id] });
    await queryClient.invalidateQueries({ queryKey: ["leads"] });
  };
  const flag: Flag = (signalKey, flagged) =>
    guarded(async () => {
      setError(null);
      const res = await client.leads[":companyId"].flags.$post({
        param: { companyId: id },
        json: { signalKey, flagged },
      });
      if (!res.ok) return setError("Could not flag the signal.");
      await refresh();
    }, setError);

  if (lead.isError) return <p className="error">Could not load the lead.</p>;
  if (lead.data === null) return <LeadNotFound />;
  const data = lead.data;
  if (!data) return null;
  const flags = Object.entries(data.flagCounts);

  return (
    <div className="flex flex-col gap-6">
      <LeadHeader lead={data} />
      <LifecycleBar
        segments={data.lifecycle}
        next={nextStates(data.status)[0]}
        probablyCold={data.probablyCold}
        days={data.probablyColdDays}
      />
      <div className="flex flex-wrap items-start gap-6">
        <div className="flex min-w-0 flex-[1_1_280px] flex-col gap-6">
          <DetailsCard lead={data} />
          <ContactsPlaceholder />
        </div>
        <StatusLog companyId={id} />
        <AttachmentsPlaceholder />
      </div>
      <DraftsPlaceholder />

      <div className="legacy">
        <section>
          {flags.length > 0 && (
            <p className="muted">Wrong? marks: {flags.map(([t, n]) => `${t} ${n}`).join(", ")}</p>
          )}
          <Requalify lead={data} onChanged={refresh} />
          {error && <p className="error">{error}</p>}

          <h3>Fits</h3>
          {data.fits.length === 0 && <p>No fits yet.</p>}
          {data.fits.map((f) => (
            <FitSection key={f.serviceSlug} fit={f} flag={flag} />
          ))}

          <h3>Rules</h3>
          {data.evaluations.map((e) => (
            <Evaluation key={e.serviceSlug} evaluation={e} flag={flag} />
          ))}

          <h3>Signals</h3>
          {data.company.signals
            .filter((g) => g.signals.length > 0)
            .map((g) => (
              <section key={g.step} aria-label={`${g.step} signals`}>
                <h4>{g.step}</h4>
                <ul>
                  {g.signals.map((s, i) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: signals can repeat
                    <SignalLine key={i} signal={s} />
                  ))}
                </ul>
              </section>
            ))}
        </section>
      </div>
    </div>
  );
}

function LeadNotFound() {
  return (
    <Card className="flex max-w-md flex-col items-start gap-4">
      <p className="m-0">Lead not found</p>
      <Link to="/" className={buttonClass("default", "sm")}>
        Leads
      </Link>
    </Card>
  );
}

export function LeadScreen() {
  const { id } = useParams({ from: "/leads/$id" });
  return <LeadView key={id} id={id} />;
}

export { LeadView };
