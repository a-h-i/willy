import { ChevronLeft, ChevronRight, Paperclip } from "lucide-react";
import { Button } from "../ui/button";
import { Card } from "../ui/card";
import { FolderCard } from "../ui/folder-card";
import { ScrollPanel } from "../ui/scroll-panel";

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

/** The attachments panel; files arrive with entries. */
export function AttachmentsPlaceholder() {
  return (
    <section
      aria-labelledby="attachments-title"
      className="flex min-w-0 flex-[1_1_240px] flex-col gap-4"
    >
      <div className="flex items-baseline justify-between gap-3">
        <h2 id="attachments-title" className="m-0 text-title">
          Your attachments
        </h2>
        <span className="text-caption text-ink-muted">0 files</span>
      </div>
      <ScrollPanel label="Attachments">
        <p className="m-0 text-ink-muted">Files you attach to entries show here.</p>
      </ScrollPanel>
    </section>
  );
}

/** The entry bar, disabled until entries exist. */
export function QuickEntryPlaceholder() {
  return (
    <form
      aria-label="Add an entry"
      onSubmit={(e) => e.preventDefault()}
      className="flex items-center gap-2 rounded-pill bg-overlay py-2 pr-2 pl-4 shadow-float"
    >
      <Paperclip aria-hidden size={18} strokeWidth={1.75} className="shrink-0 text-ink-muted" />
      <input
        type="text"
        disabled
        aria-label="Note"
        placeholder="Notes and files arrive with entries"
        className="min-w-0 flex-1 border-0 bg-transparent text-body text-ink outline-none placeholder:text-ink-muted"
      />
      <Button type="submit" disabled>
        Add entry
      </Button>
    </form>
  );
}
