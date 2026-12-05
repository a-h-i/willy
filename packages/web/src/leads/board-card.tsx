import { Link } from "@tanstack/react-router";
import type { LeadCard } from "@willy/shared";
import { Ellipsis } from "lucide-react";
import { motion } from "motion/react";
import { useAuth } from "../auth/use-auth";
import { relativeTime } from "../format";
import { NotResearchedTag, ProbablyColdFlag } from "../ui/flag";
import { StatusChip } from "../ui/status-chip";
import { cardDragListeners, DragHandle, useLeadDrag } from "./board-dnd";
import { daysIn } from "./days";
import { FoundIn } from "./found-in";
import { StatusMenu } from "./status-menu";

/** A contacted or in-talks lead: name, the status chip in In talks, its status menu, domain, the pitched services, its latest entry with author and age, and the days in its state. */
export function BoardCard({ lead }: { lead: LeadCard }) {
  const days = daysIn(lead.statusAt, Date.now());
  const drag = useLeadDrag(lead);
  const { user } = useAuth();
  const entry = lead.latestEntry;
  const talks = lead.status !== "contacted";
  return (
    <motion.article
      ref={drag.setNodeRef}
      {...cardDragListeners(drag)}
      layout="position"
      layoutId={lead.companyId}
      className={`${drag.isDragging ? "opacity-40 " : ""}flex items-center gap-2 cursor-grab rounded-[calc(var(--radius-lg)-var(--space-3))] bg-raised p-4 shadow-raised transition-colors duration-160 ease-out hover:bg-overlay`}
    >
      <DragHandle lead={lead} drag={drag} />
      <div className="flex min-w-0 flex-1 flex-col gap-3">
        <div className="flex items-start gap-2">
          <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-3 gap-y-1">
            <Link
              to="/leads/$id"
              params={{ id: lead.companyId }}
              className="text-heading font-semibold no-underline"
            >
              {lead.name}
            </Link>
            {talks && (
              <StatusMenu
                lead={lead}
                trigger={
                  <button
                    type="button"
                    data-move-focus={lead.companyId}
                    className="cursor-pointer rounded-pill border-0 bg-transparent p-0"
                  >
                    <StatusChip status={lead.status} />
                    <span className="sr-only">Change status</span>
                  </button>
                }
              />
            )}
          </div>
          <StatusMenu
            lead={lead}
            trigger={
              <button
                type="button"
                aria-label="More actions, including do not contact"
                data-move-focus={talks ? undefined : lead.companyId}
                title="More actions"
                className="inline-grid size-7 shrink-0 cursor-pointer place-items-center rounded-pill border-0 bg-transparent text-ink-muted hover:bg-sunken hover:text-ink"
              >
                <Ellipsis aria-hidden size={18} strokeWidth={1.75} />
              </button>
            }
          />
        </div>
        <span className="font-mono text-evidence text-ink-muted">{lead.domain}</span>
        <FoundIn lead={lead} />
        {lead.notResearched && (
          <div>
            <NotResearchedTag />
          </div>
        )}
        {lead.pitched.length > 0 && <p className="m-0">{lead.pitched.join(", ")}</p>}
        {entry && (
          <p dir="auto" className="m-0 line-clamp-2 break-words">
            {entry.text}
          </p>
        )}
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          {lead.probablyCold ? (
            <ProbablyColdFlag />
          ) : (
            <span className="text-caption text-ink-muted">
              {days === 0
                ? `${lead.status} today`
                : `${days} ${days === 1 ? "day" : "days"} in ${lead.status}`}
            </span>
          )}
          {entry && (
            <span dir="auto" className="min-w-0 truncate text-caption text-ink-muted">
              {`${entry.author.id === user.id ? "you" : entry.author.name} · ${relativeTime(entry.at, Date.now())}`}
            </span>
          )}
        </div>
      </div>
    </motion.article>
  );
}
