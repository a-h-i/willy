import type { LeadCard } from "@willy/shared";

/** Where the lead was first found and how many other sources saw it; nothing when no source is known. */
export function FoundIn({ lead }: { lead: Pick<LeadCard, "firstSource" | "otherSources"> }) {
  const { firstSource, otherSources } = lead;
  if (firstSource === null) return null;
  const others =
    otherSources === 0 ? "" : ` + ${otherSources} ${otherSources === 1 ? "other" : "others"}`;
  return <span className="text-caption text-ink-muted">{`Found in ${firstSource}${others}`}</span>;
}
