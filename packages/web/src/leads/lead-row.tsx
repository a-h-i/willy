import { Link } from "@tanstack/react-router";
import type { LeadCard } from "@willy/shared";
import { motion } from "motion/react";
import { Button, buttonClass } from "../ui/button";
import { ProbablyColdFlag } from "../ui/flag";
import { DragHandle, useLeadDrag } from "./board-dnd";
import { BreakdownPopover } from "./breakdown-popover";
import { useStatusChange } from "./status-change";

/** A ready lead: rank, name, service with its fit score, the cited why, the score breakdown and its moves. */
export function LeadRow({ lead, rank, isNew }: { lead: LeadCard; rank: number; isNew: boolean }) {
  const { why, topService } = lead;
  const { requestMove } = useStatusChange();
  const drag = useLeadDrag(lead);
  return (
    <motion.article
      ref={drag.setNodeRef}
      layout="position"
      layoutId={lead.companyId}
      className={`${drag.isDragging ? "opacity-40 " : ""}grid grid-cols-[32px_minmax(0,1fr)] items-start gap-4 rounded-[calc(var(--radius-lg)-var(--space-3))] bg-raised p-4 transition-colors duration-160 ease-out hover:bg-overlay`}
    >
      <span className="flex flex-col items-end gap-1 font-mono text-label text-ink-muted">
        {rank}
        <DragHandle lead={lead} drag={drag} />
      </span>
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
          {topService && (
            <span className="inline-flex h-6 items-center gap-2 rounded-pill bg-sunken py-0 pr-1 pl-3 text-caption font-semibold">
              {topService.name}
              <span className="inline-grid h-5 min-w-7 place-items-center rounded-pill bg-accent px-1.5 font-mono text-caption font-medium text-accent-ink">
                {topService.fitScore}
              </span>
            </span>
          )}
          {isNew && (
            <span className="inline-flex items-center gap-1 text-caption font-semibold text-accent">
              <span aria-hidden className="size-2 rounded-pill bg-accent" />
              new
            </span>
          )}
          {lead.probablyCold && <ProbablyColdFlag />}
        </div>
        {why && (
          <p className="m-0 mt-1 truncate text-ink-muted">
            <q className="text-ink">{why.text}</q>
            {why.label && why.key ? (
              <Link
                to="/leads/$id"
                params={{ id: lead.companyId }}
                search={{ cite: why.key }}
                className="ml-1 font-mono text-caption font-medium text-status-replied no-underline hover:underline"
              >
                {`[${why.label}]`}
              </Link>
            ) : (
              why.uncited && <span className="ml-2 text-caption">uncited</span>
            )}
          </p>
        )}
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <BreakdownPopover score={lead.score} factors={lead.breakdown} />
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
