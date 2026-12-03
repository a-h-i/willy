import type { ServicesSection } from "@willy/shared";
import { DoorClosed, TriangleAlert } from "lucide-react";
import { EmptyState } from "../ui/empty-state";
import { Section } from "../ui/section";
import { Tooltip } from "../ui/tooltip";
import { CountCell, MedianCell, RateCell } from "./cells";
import { FitBands } from "./fit-bands";
import { tooFew } from "./format";
import { Cell, InsightsRow, InsightsTable, NameCell, useLow } from "./table";

const HEAD = [
  "Service",
  "ready",
  "contacted",
  "replied",
  "talking",
  "won",
  "lost",
  "win rate",
  "to close",
  "by fit",
];

function ReadyCell({ value }: { value: number }) {
  const low = useLow();
  return (
    <Cell>
      <span
        className={`font-mono text-evidence font-medium ${low ? "text-ink-faint" : "text-ink-muted"}`}
      >
        ({value})
      </span>
    </Cell>
  );
}

function DashCell() {
  return (
    <Cell>
      <span className="font-mono text-evidence font-medium text-ink-muted">—</span>
    </Cell>
  );
}

function UnlistedRow({ won }: { won: number }) {
  return (
    <InsightsRow>
      <NameCell
        name="Unlisted service"
        muted
        note="Wins where the client bought something willy doesn't list."
        icon={
          <Tooltip label="Not a willy service">
            {/* biome-ignore lint/a11y/noNoninteractiveTabindex: a focus target for the tooltip */}
            <span role="img" tabIndex={0} aria-label="Not a willy service" className="inline-flex">
              <TriangleAlert aria-hidden size={16} className="text-ink-muted" />
            </span>
          </Tooltip>
        }
      />
      <DashCell />
      <DashCell />
      <DashCell />
      <DashCell />
      <CountCell value={won} />
      <DashCell />
      <DashCell />
      <DashCell />
      <DashCell />
    </InsightsRow>
  );
}

/** Every service's funnel from contact to close, its win rate, time to close and wins by fit score. */
export function ServicesCard({ section }: { section: ServicesSection }) {
  const noContact =
    section.unlistedWon === 0 && section.rows.every((r) => r.contacted === 0 && r.won === 0);
  const empty = section.rows.length === 0 && section.unlistedWon === 0;
  return (
    <Section
      title="Services"
      caption="A lead counts toward every service you pitched, so rows don't add up."
    >
      {noContact && (
        <EmptyState
          icon={DoorClosed}
          title="Nobody's been called on yet."
          hint="Every salesman starts with one door."
        />
      )}
      {!empty && (
        <>
          <InsightsTable label="Services" head={HEAD}>
            {section.rows.map((r) => {
              const low = tooFew(r.contacted);
              return (
                <InsightsRow key={r.serviceId} low={low}>
                  <NameCell name={r.name} low={low} />
                  <ReadyCell value={r.ready} />
                  <CountCell value={r.contacted} />
                  <RateCell n={r.replied} of={r.contacted} />
                  <CountCell value={r.talking} />
                  <CountCell value={r.won} />
                  <CountCell value={r.lost} />
                  <RateCell n={r.wonPitched} of={r.contacted} />
                  <MedianCell median={r.toClose} note={`· ${r.toClose.of} closed`} />
                  <Cell>
                    <FitBands bands={r.fitBands} />
                  </Cell>
                </InsightsRow>
              );
            })}
            {section.unlistedWon > 0 && <UnlistedRow won={section.unlistedWon} />}
          </InsightsTable>
          <p className="m-0 text-caption text-ink-muted">
            Score bands: under 60 · 60–79 · 80+. Replies and losses: services pitched at the latest
            contact; wins: services picked at won. Ready: became ready in the period.
          </p>
        </>
      )}
    </Section>
  );
}
