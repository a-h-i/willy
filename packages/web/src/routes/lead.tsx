import { useQuery } from "@tanstack/react-query";
import { useBlocker, useParams, useSearch } from "@tanstack/react-router";
import type { LeadDetail } from "@willy/shared";
import { useMemo, useRef, useState } from "react";
import { useClient } from "../client-context";
import { Attachments } from "../lead/attachments";
import { ContactsCard } from "../lead/contacts/contacts-card";
import { DetailsCard } from "../lead/details-card";
import { DraftsCard } from "../lead/drafts/drafts-card";
import { EntryLog } from "../lead/entry-log";
import { Evidence } from "../lead/evidence";
import { LeadHeader } from "../lead/header";
import { LifecycleBar } from "../lead/lifecycle-bar";
import { nextStates } from "../lead/next-states";
import { QuickEntry } from "../lead/quick-entry";
import { SignalsAndLinks } from "../lead/signals";
import { BoardLink } from "../leads/board-link";
import { overlayLead } from "../leads/optimistic";
import { useStatusChange } from "../leads/status-change";
import { buttonClass } from "../ui/button";
import { Card } from "../ui/card";
import { ConfirmDialog } from "../ui/confirm-dialog";

const FIT_POLL_MS = 5000;

function LeadView({ id }: { id: string }) {
  const client = useClient();
  const { pending, sending, moves } = useStatusChange();
  const { cite } = useSearch({ strict: false });
  const [unsavedContacts, setUnsavedContacts] = useState(false);
  const [unsavedDraft, setUnsavedDraft] = useState(false);
  const [showFit, setShowFit] = useState<{ slug: string; n: number } | undefined>();
  const unsaved = unsavedContacts || unsavedDraft;
  const leaving = useRef(false);
  const blocker = useBlocker({
    shouldBlockFn: () => true,
    disabled: !unsaved,
    enableBeforeUnload: () => unsaved,
    withResolver: true,
  });

  const lead = useQuery({
    queryKey: ["lead", id],
    refetchOnWindowFocus: pending === null && !sending,
    refetchInterval: (query) => {
      if (pending !== null || sending) return false;
      const d = query.state.data;
      if ((d?.activeFitJobs.length ?? 0) > 0) return FIT_POLL_MS;
      if (d?.evaluationPending !== true) return false;
      if (!d.evaluationRetryAt) return FIT_POLL_MS;
      return Math.max(Date.parse(d.evaluationRetryAt) - Date.now(), FIT_POLL_MS);
    },
    queryFn: async () => {
      const res = await client.leads[":companyId"].$get({ param: { companyId: id } });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`request failed (${res.status})`);
      return (await res.json()) as LeadDetail;
    },
  });

  const data = useMemo(
    () => overlayLead(lead.data, moves, lead.dataUpdatedAt),
    [lead.data, moves, lead.dataUpdatedAt],
  );

  if (lead.isError && lead.data === undefined) {
    return <p className="text-danger-text">Could not load the lead.</p>;
  }
  if (data === null) return <LeadNotFound />;
  if (!data) return null;

  return (
    <div className="flex flex-col gap-6">
      {lead.isError && <p className="m-0 text-danger-text">Could not refresh the lead.</p>}
      <LeadHeader lead={data} />
      <LifecycleBar
        segments={data.lifecycle}
        next={nextStates(data.status)[0]}
        probablyCold={data.probablyCold}
        days={data.probablyColdDays}
      />
      <div className="flex flex-wrap items-start gap-6">
        <div className="flex min-w-0 flex-[1_1_280px] flex-col gap-6">
          <DetailsCard lead={data} />
          <ContactsCard companyId={id} onUnsavedChange={setUnsavedContacts} />
        </div>
        <EntryLog companyId={id} footer={<QuickEntry companyId={id} />} />
        <Attachments companyId={id} />
      </div>
      <div className="flex flex-wrap items-start gap-6">
        <div className="flex min-w-0 flex-[999_1_600px] flex-col gap-6">
          <Evidence lead={data} cite={cite} showFit={showFit} />
          <SignalsAndLinks company={data.company} />
        </div>
        <div className="flex min-w-0 flex-[1_1_360px] flex-col gap-6">
          <DraftsCard
            companyId={id}
            domain={data.company.domain}
            onShowFit={(slug) => setShowFit({ slug, n: (showFit?.n ?? 0) + 1 })}
            onUnsavedChange={setUnsavedDraft}
          />
        </div>
      </div>
      <ConfirmDialog
        title="Leave without saving?"
        description="Your unsaved changes will be lost."
        confirmLabel="Leave"
        cancelLabel="Stay"
        open={blocker.status === "blocked"}
        onOpenChange={(open) => {
          if (!open && !leaving.current) blocker.reset?.();
          leaving.current = false;
        }}
        onConfirm={() => {
          leaving.current = true;
          blocker.proceed?.();
        }}
      />
    </div>
  );
}

function LeadNotFound() {
  return (
    <Card className="flex max-w-md flex-col items-start gap-4">
      <p className="m-0">Lead not found</p>
      <BoardLink className={buttonClass("default", "sm")}>Leads</BoardLink>
    </Card>
  );
}

export function LeadScreen() {
  const { id } = useParams({ from: "/leads/$id" });
  return <LeadView key={id} id={id} />;
}

export { LeadView };
