import type { FitIndustry, KeywordOrigin, LeadIndustry } from "@willy/shared";
import { TagChip } from "../ui/tag-chip";

const ORIGIN_LABELS: Record<KeywordOrigin, string> = {
  site_meta: "site",
  facts_model: "facts model",
  wikidata: "Wikidata",
  tender: "tender",
  source_tag: "source tag",
};

const matchedFrom = (tag: LeadIndustry) =>
  tag.keyword === null || tag.origin === null
    ? undefined
    : `matched from: ${tag.keyword}, ${ORIGIN_LABELS[tag.origin]}`;

/** Up to three industry chips, each naming the keyword it matched from when it is known. */
export function IndustryChips({ industries }: { industries: (LeadIndustry | FitIndustry)[] }) {
  return (
    <ul aria-label="Industry" className="m-0 flex list-none flex-wrap gap-2 p-0">
      {industries.slice(0, 3).map((tag) => (
        <li key={tag.key}>
          <TagChip label={tag.label} title={"keyword" in tag ? matchedFrom(tag) : undefined} />
        </li>
      ))}
    </ul>
  );
}

/** A company's industry tags with where each matched from, or a note that it has none. */
export function IndustrySection({ industries }: { industries: LeadIndustry[] }) {
  return (
    <div className="mt-3 grid gap-1">
      <span className="text-caption opacity-75">Industry</span>
      {industries.length > 0 ? (
        <IndustryChips industries={industries} />
      ) : (
        <span className="font-medium">No industry yet</span>
      )}
    </div>
  );
}
