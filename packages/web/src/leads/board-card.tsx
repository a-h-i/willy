import { Link } from "@tanstack/react-router";
import type { LeadCard } from "@willy/shared";
import { ProbablyColdFlag } from "../ui/flag";
import { StatusChip } from "../ui/status-chip";
import { daysIn } from "./days";

/** A contacted or in-talks lead: name, domain, the pitched services and the days in its state. */
export function BoardCard({ lead, showStatus }: { lead: LeadCard; showStatus: boolean }) {
  const days = daysIn(lead.statusAt, Date.now());
  return (
    <article className="flex flex-col gap-3 rounded-[calc(var(--radius-lg)-var(--space-3))] bg-raised p-4 shadow-raised transition-colors duration-160 ease-out hover:bg-overlay">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <Link
          to="/leads/$id"
          params={{ id: lead.companyId }}
          className="text-heading font-semibold no-underline"
        >
          {lead.name}
        </Link>
        {showStatus && <StatusChip status={lead.status} />}
      </div>
      <span className="font-mono text-evidence text-ink-muted">{lead.domain}</span>
      {lead.pitched.length > 0 && <p className="m-0">{lead.pitched.join(", ")}</p>}
      <div className="flex items-center justify-between gap-2">
        {lead.probablyCold ? (
          <ProbablyColdFlag />
        ) : (
          <span className="text-caption text-ink-muted">
            {`${days} ${days === 1 ? "day" : "days"} in ${lead.status}`}
          </span>
        )}
      </div>
    </article>
  );
}
