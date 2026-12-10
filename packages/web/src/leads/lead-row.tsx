import { Link } from "@tanstack/react-router";
import type { LeadCard } from "@willy/shared";
import { motion } from "motion/react";
import { Button, buttonClass } from "../ui/button";
import { ProbablyColdFlag } from "../ui/flag";
import { cardDragListeners, DragHandle, useLeadDrag } from "./board-dnd";
import { FoundIn } from "./found-in";
import { useStatusChange } from "./status-change";

/** A ready lead: name, domain, where it was found and its moves. */
export function LeadRow({ lead, isNew }: { lead: LeadCard; isNew: boolean }) {
  const { requestMove } = useStatusChange();
  const drag = useLeadDrag(lead);
  return (
    <motion.article
      ref={drag.setNodeRef}
      {...cardDragListeners(drag)}
      layout="position"
      layoutId={lead.companyId}
      className={`${drag.isDragging ? "opacity-40 " : ""}grid grid-cols-[32px_minmax(0,1fr)] items-center gap-4 cursor-grab rounded-[calc(var(--radius-lg)-var(--space-3))] bg-raised p-4 transition-colors duration-160 ease-out hover:bg-overlay`}
    >
      <DragHandle lead={lead} drag={drag} />
      <div className="min-w-0">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-2">
          <Link
            to="/leads/$id"
            params={{ id: lead.companyId }}
            className="text-heading font-semibold no-underline"
          >
            {lead.name}
          </Link>
          <span className="font-mono text-evidence text-ink-muted">{lead.domain}</span>
          <FoundIn lead={lead} />
          {isNew && (
            <span className="inline-flex items-center gap-1 text-caption font-semibold text-accent">
              <span aria-hidden className="size-2 rounded-pill bg-accent" />
              new
            </span>
          )}
          {lead.probablyCold && <ProbablyColdFlag />}
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Button
            variant="pill"
            size="sm"
            data-move-focus={lead.companyId}
            onClick={() => requestMove(lead, "contacted")}
          >
            Mark contacted
          </Button>
          <Button variant="ghost" size="sm" onClick={() => requestMove(lead, "disqualified")}>
            Disqualify
          </Button>
          <Link
            to="/leads/$id"
            params={{ id: lead.companyId }}
            className={buttonClass("default", "sm")}
          >
            Open
          </Link>
        </div>
      </div>
    </motion.article>
  );
}
