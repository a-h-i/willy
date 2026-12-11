import type { LeadCard } from "@willy/shared";

/** The pipeline that found the lead first and how many others found it; nothing when none did. */
export function FoundIn({ lead }: { lead: Pick<LeadCard, "firstFoundBy" | "otherFoundBy"> }) {
  const { firstFoundBy, otherFoundBy } = lead;
  if (firstFoundBy === null) return null;
  const others =
    otherFoundBy === 0 ? "" : ` + ${otherFoundBy} ${otherFoundBy === 1 ? "other" : "others"}`;
  return <span className="text-caption text-ink-muted">{`Found in ${firstFoundBy}${others}`}</span>;
}
