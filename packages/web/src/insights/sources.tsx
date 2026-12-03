import type { SourceRow } from "@willy/shared";
import { Inbox } from "lucide-react";
import { EmptyState } from "../ui/empty-state";
import { Section } from "../ui/section";
import { CountCell, FunnelCell, MedianCell } from "./cells";
import { tooFew } from "./format";
import { InsightsRow, InsightsTable, NameCell } from "./table";

const HEAD = [
  "Source",
  "admitted",
  "ready",
  "contacted",
  "in talks",
  "won",
  "to ready",
  "to close",
];

/** Every source's funnel from admitted to won, with its time to ready and to close. */
export function SourcesCard({ rows }: { rows: SourceRow[] }) {
  return (
    <Section
      title="Sources"
      caption="A lead counts toward every source that found it, so rows don't add up. Bars are shares of admitted; % is from the step before."
    >
      {rows.length === 0 ? (
        <EmptyState icon={Inbox} title="No companies came in during this period." />
      ) : (
        <InsightsTable label="Sources" head={HEAD}>
          {rows.map((r) => {
            const low = tooFew(r.admitted);
            return (
              <InsightsRow key={r.sourceId} low={low}>
                <NameCell name={r.name} low={low} />
                <CountCell value={r.admitted} />
                <FunnelCell count={r.ready} of={r.admitted} from={r.admitted} />
                <FunnelCell count={r.contacted} of={r.admitted} from={r.ready} />
                <FunnelCell count={r.inTalks} of={r.admitted} from={r.contacted} />
                <FunnelCell count={r.won} of={r.admitted} from={r.inTalks} />
                <MedianCell median={r.toReady} note="median" />
                <MedianCell median={r.toClose} note={`· ${r.toClose.of} closed`} />
              </InsightsRow>
            );
          })}
        </InsightsTable>
      )}
    </Section>
  );
}
