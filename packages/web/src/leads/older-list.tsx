import { Link } from "@tanstack/react-router";
import type { LeadCard } from "@willy/shared";
import { StatusChip } from "../ui/status-chip";
import { closedText } from "./days";
import { FoundIn } from "./found-in";

/** Closed leads, most recent first, each with when it closed. */
export function OlderList({ leads }: { leads: LeadCard[] }) {
  return (
    <>
      {leads.map((lead) => (
        <Link
          key={lead.companyId}
          to="/leads/$id"
          params={{ id: lead.companyId }}
          className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-2 rounded-md px-4 py-3 no-underline transition-colors duration-160 ease-out hover:bg-raised"
        >
          <span className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
            <span className="text-body font-semibold">{lead.name}</span>
            <span className="font-mono text-evidence text-ink-muted">{lead.domain}</span>
            <StatusChip status={lead.status} />
            <FoundIn lead={lead} />
          </span>
          <span className="text-caption text-ink-muted">
            {closedText(lead.status, lead.statusAt, Date.now())}
          </span>
        </Link>
      ))}
    </>
  );
}
