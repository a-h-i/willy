import { type InsightsPeriod, MIN_SAMPLE, type SignalRow } from "@willy/shared";
import { Radar } from "lucide-react";
import { useState } from "react";
import { Button } from "../ui/button";
import { EmptyState } from "../ui/empty-state";
import { InlineSelect } from "../ui/field";
import { Section } from "../ui/section";
import { CountCell, DeltaCell, RateCell } from "./cells";
import { InsightsRow, InsightsTable, NameCell } from "./table";
import { useSignals } from "./use-signals";

const HEAD = ["Signal", "leads", "reply rate", "vs without", "win rate", "vs without"];

export interface ServiceOption {
  slug: string;
  name: string;
}

function SignalLine({ row, low }: { row: SignalRow; low: boolean }) {
  return (
    <InsightsRow low={low}>
      <NameCell name={row.feature} mono low={low} />
      <CountCell value={row.leads} />
      <RateCell n={row.replied} of={row.leads} />
      <DeltaCell pts={row.replyDeltaPts} />
      <RateCell n={row.won} of={row.leads} />
      <DeltaCell pts={row.winDeltaPts} />
    </InsightsRow>
  );
}

function evidenceNote(withoutEvidence: number): string {
  if (withoutEvidence === 0) return "";
  return withoutEvidence === 1
    ? " 1 contacted lead had none by its contact and is left out."
    : ` ${withoutEvidence} contacted leads had none by their contact and are left out.`;
}

/** Which signals go with replies and wins among contacted leads, for all services or one. */
export function SignalsCard({
  period,
  service,
  options,
  onService,
}: {
  period: InsightsPeriod;
  service: string | undefined;
  options: ServiceOption[];
  onService: (slug: string | undefined) => void;
}) {
  const signals = useSignals(period, service);
  const [showLow, setShowLow] = useState(false);
  const data = signals.data;
  const selected = options.find((o) => o.slug === service);
  const shown = data?.rows.filter((r) => r.leads >= MIN_SAMPLE && r.leadsWithout >= MIN_SAMPLE);
  const low = data?.rows.filter((r) => r.leads < MIN_SAMPLE || r.leadsWithout < MIN_SAMPLE);
  const hasRows = (shown?.length ?? 0) > 0 || (showLow && (low?.length ?? 0) > 0);
  const thin = Boolean(data && selected && data.base < MIN_SAMPLE);
  return (
    <Section
      title="Signals"
      caption="Correlation, not cause. Points against contacted leads without it."
      action={
        <InlineSelect
          label="Service"
          value={service ?? ""}
          onChange={(e) => onService(e.target.value === "" ? undefined : e.target.value)}
        >
          <option value="">All</option>
          {options.map((o) => (
            <option key={o.slug} value={o.slug}>
              {o.name}
            </option>
          ))}
        </InlineSelect>
      }
    >
      {signals.isError && (
        <p role="alert" className="m-0 text-danger-text">
          Could not load signals.
        </p>
      )}
      {data && data.base === 0 && !selected && (
        <EmptyState icon={Radar} title="No contacted leads with evidence in this period." />
      )}
      {data && (data.base > 0 || selected) && (
        <>
          {thin && selected && !signals.isPlaceholderData && (
            <p className="m-0 text-body text-ink-muted">
              Too few contacted leads pitched {selected.name} in this period to tell.
            </p>
          )}
          {hasRows && (
            <div className={thin || signals.isPlaceholderData ? "text-ink-faint" : ""}>
              <InsightsTable label="Signals" head={HEAD}>
                {shown?.map((r) => (
                  <SignalLine key={r.feature} row={r} low={false} />
                ))}
                {showLow && low?.map((r) => <SignalLine key={r.feature} row={r} low={!thin} />)}
              </InsightsTable>
            </div>
          )}
          {low && low.length > 0 && (
            <Button
              variant="ghost"
              size="sm"
              className="self-start"
              aria-expanded={showLow}
              onClick={() => setShowLow(!showLow)}
            >
              {showLow ? "Hide" : `Show ${low.length} with too few to tell`}
            </Button>
          )}
          <p className="m-0 text-caption text-ink-muted">
            Evidence willy has since dropped no longer counts.{evidenceNote(data.withoutEvidence)}
          </p>
        </>
      )}
    </Section>
  );
}
