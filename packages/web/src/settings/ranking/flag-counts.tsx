import { useQuery } from "@tanstack/react-query";
import type { FlagCounts } from "@willy/shared";
import { unwrap } from "../../api";
import { useClient } from "../../client-context";
import { RowCard } from "../../ui/row-card";
import { ListWell, Section } from "../../ui/section";

/** How many signals are flagged, per signal type. */
export function FlagCountsList() {
  const client = useClient();
  const counts = useQuery({
    queryKey: ["signals", "flag-counts"],
    queryFn: async () => unwrap<FlagCounts>(await client.signals["flag-counts"].$get()),
  });
  const entries = Object.entries(counts.data ?? {});
  return (
    <Section title="Flagged signals by type">
      {counts.isError && (
        <p role="alert" className="m-0 text-caption text-danger-text">
          Could not load the flagged signals.
        </p>
      )}
      {counts.data && entries.length === 0 && (
        <p className="m-0 text-caption text-ink-muted">No signals flagged.</p>
      )}
      {entries.length > 0 && (
        <ListWell label="Flagged signals by type">
          {entries.map(([type, count]) => (
            <RowCard key={type} name={type} facts={[`${count} flagged`]} />
          ))}
        </ListWell>
      )}
    </Section>
  );
}
