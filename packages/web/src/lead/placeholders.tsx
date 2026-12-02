import { ChevronLeft, ChevronRight } from "lucide-react";
import { Button } from "../ui/button";
import { Card } from "../ui/card";
import { FolderCard } from "../ui/folder-card";

/** The contacts folder, paged like sheets; it holds nothing until contacts are found. */
export function ContactsPlaceholder() {
  return (
    <FolderCard tab="Contacts" stacked>
      <div className="flex flex-col gap-4">
        <p className="m-0 text-ink-muted">Contacts arrive once enrichment finds them.</p>
        <div className="flex items-center justify-between gap-2">
          <span className="text-caption text-ink-muted">turns like a page</span>
          <div className="flex items-center gap-2">
            <Button size="sm" variant="pill" disabled aria-label="Previous sheet">
              <ChevronLeft aria-hidden size={16} strokeWidth={1.75} />
            </Button>
            <span className="font-mono text-caption">0 / 0</span>
            <Button size="sm" variant="pill" disabled aria-label="Next sheet">
              <ChevronRight aria-hidden size={16} strokeWidth={1.75} />
            </Button>
          </div>
        </div>
      </div>
    </FolderCard>
  );
}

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
