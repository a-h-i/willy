import { Card } from "../ui/card";

/** The drafts card; it holds nothing until contacts are found. */
export function DraftsPlaceholder() {
  return (
    <Card aria-labelledby="drafts-title" className="flex flex-col gap-3 rounded-lg bg-raised p-6">
      <h2 id="drafts-title" className="m-0 text-heading">
        Drafts
      </h2>
      <p className="m-0 text-ink-muted">Drafts arrive once contacts are found.</p>
    </Card>
  );
}
