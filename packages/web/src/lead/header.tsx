import type { LeadDetail, LeadStatus, UserStatus } from "@willy/shared";
import { ArrowLeft, Ellipsis } from "lucide-react";
import { entryTime } from "../format";
import { BoardLink } from "../leads/board-link";
import { BreakdownPopover } from "../leads/breakdown-popover";
import { type MovableLead, useStatusChange } from "../leads/status-change";
import { StatusMenu } from "../leads/status-menu";
import { Button, buttonClass } from "../ui/button";
import { ExternalLink } from "../ui/external-link";
import { ProbablyColdFlag } from "../ui/flag";
import { ServicePill } from "../ui/service-pill";
import { STATUS_WORDS, StatusChip } from "../ui/status-chip";
import { nextStates } from "./next-states";

const CLOSED: ReadonlySet<LeadStatus> = new Set(["won", "lost", "cold", "disqualified"]);

const capitalised = (status: UserStatus) =>
  STATUS_WORDS[status].replace(/^./, (c) => c.toUpperCase());

/** What the pending re-evaluation is doing, or nothing when none is pending. */
function evaluationText(lead: LeadDetail): string {
  if (!lead.evaluationPending) return "";
  if (lead.evaluationRetryAt) {
    return `Re-evaluation failed; retrying at ${entryTime(lead.evaluationRetryAt)}`;
  }
  return "Re-evaluating with the latest data";
}

/** The lead's name, domain, top service and status, with its likely next moves as buttons and the rest in a menu. */
export function LeadHeader({ lead }: { lead: LeadDetail }) {
  const { requestMove } = useStatusChange();
  const movable: MovableLead = {
    companyId: lead.company.id,
    name: lead.company.name,
    status: lead.status,
    prospect: lead.prospect,
    topService: lead.topService,
    pitched: lead.pitched.map((s) => s.name),
  };
  const next = nextStates(lead.status);
  const [primary, ...pills] = next;
  return (
    <section aria-label="Lead header" className="flex flex-col gap-3">
      <div className="flex items-center gap-3">
        <BoardLink className={`${buttonClass("ghost", "sm")} pl-2`}>
          <ArrowLeft aria-hidden size={16} strokeWidth={1.75} />
          Leads
        </BoardLink>
        <p role="status" className="m-0 min-w-0 text-caption text-ink-muted">
          {evaluationText(lead)}
        </p>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2">
          <h1 className="m-0 text-display">{lead.company.name}</h1>
          <span className="font-mono text-evidence text-ink-muted">
            <ExternalLink href={`https://${lead.company.domain}`}>
              {lead.company.domain}
            </ExternalLink>
          </span>
          {lead.topService && (
            <ServicePill name={lead.topService.name} score={lead.topService.fitScore} />
          )}
          <BreakdownPopover score={lead.score} factors={lead.breakdown} />
          <StatusChip status={lead.status} />
          {lead.probablyCold && <ProbablyColdFlag />}
        </div>
        {lead.status !== "do_not_contact" && (
          <div className="flex flex-wrap items-center gap-2">
            {primary && (
              <Button variant="primary" onClick={() => requestMove(movable, primary)}>
                {primary === "ready" && CLOSED.has(lead.status)
                  ? "Reopen"
                  : `Mark ${STATUS_WORDS[primary]}`}
              </Button>
            )}
            {pills.map((to) => (
              <Button key={to} variant="pill" onClick={() => requestMove(movable, to)}>
                {capitalised(to)}
              </Button>
            ))}
            <StatusMenu
              lead={movable}
              omit={next}
              trigger={
                <button
                  type="button"
                  aria-label="More statuses"
                  title="More statuses"
                  className={buttonClass("default", "icon")}
                >
                  <Ellipsis aria-hidden size={18} strokeWidth={1.75} />
                </button>
              }
            />
          </div>
        )}
      </div>
    </section>
  );
}
