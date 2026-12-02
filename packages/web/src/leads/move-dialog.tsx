import { useQuery } from "@tanstack/react-query";
import { type Service, transitionIssue, type UserStatus } from "@willy/shared";
import { type SubmitEvent, useId, useRef } from "react";
import { unwrap } from "../api";
import { useClient } from "../client-context";
import { Button } from "../ui/button";
import { Dialog, DialogClose } from "../ui/dialog";
import type { MovableLead } from "./status-change";

export interface MoveDetails {
  services: string[];
  reason?: string;
}

export interface MoveDraft {
  reason: string;
  picked: string[] | null;
}

export const EMPTY_DRAFT: MoveDraft = { reason: "", picked: null };

type Asking = { lead: MovableLead; to: UserStatus };

const REASON_MAX = 500;

type TransitionIssue = NonNullable<ReturnType<typeof transitionIssue>>;

const ISSUE_TEXT: Record<TransitionIssue, string> = {
  services_required: "Tick at least one service.",
  services_not_allowed: "This move takes no services.",
};

function title({ lead, to }: Asking) {
  if (to === "disqualified") return `Disqualify ${lead.name}`;
  if (to === "do_not_contact") return `Do not contact ${lead.name}?`;
  if (to === "contacted" && lead.status === "contacted") return `Mark ${lead.name} contacted again`;
  return `Mark ${lead.name} ${to}`;
}

const DESCRIPTION: Partial<Record<UserStatus, string>> = {
  contacted: "Tick the services you pitched.",
  won: "Tick the services they bought.",
  disqualified: "The lead leaves the board. You can say why.",
  do_not_contact: "This is permanent: the lead can never be moved again, and there is no undo.",
};

/** The dialog a move asks before it is made: services, a reason or a confirmation. */
export function MoveDialog({
  asking,
  draft,
  onDraft,
  onConfirm,
  onCancel,
}: {
  asking: Asking | null;
  draft: MoveDraft;
  onDraft: (draft: MoveDraft) => void;
  onConfirm: (details: MoveDetails) => void;
  onCancel: () => void;
}) {
  const confirmed = useRef(false);
  return (
    <Dialog
      open={asking !== null}
      onOpenChange={(open) => !open && onCancel()}
      onCloseAutoFocus={(e) => {
        if (confirmed.current) e.preventDefault();
        confirmed.current = false;
      }}
      title={asking ? title(asking) : ""}
      description={asking && DESCRIPTION[asking.to]}
    >
      {asking && (
        <MoveForm
          key={`${asking.lead.companyId}-${asking.to}`}
          {...asking}
          draft={draft}
          onDraft={onDraft}
          onConfirm={(details) => {
            confirmed.current = true;
            onConfirm(details);
          }}
        />
      )}
    </Dialog>
  );
}

function MoveForm({
  lead,
  to,
  draft: { reason, picked },
  onDraft,
  onConfirm,
}: Asking & {
  draft: MoveDraft;
  onDraft: (draft: MoveDraft) => void;
  onConfirm: (details: MoveDetails) => void;
}) {
  const setReason = (next: string) => onDraft({ reason: next, picked });
  const setPicked = (next: string[]) => onDraft({ reason, picked: next });
  const asksServices = to === "contacted" || to === "won";
  const services = useServices(asksServices);
  const preselected =
    to === "contacted"
      ? lead.topService
        ? [lead.topService.slug]
        : []
      : (services.data ?? []).filter((s) => lead.pitched.includes(s.name)).map((s) => s.slug);
  const selected = picked ?? preselected;
  const issue = asksServices ? transitionIssue(lead.status, to, selected) : null;
  const ready = !asksServices || services.isSuccess;

  const submit = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (issue || !ready) return;
    const trimmed = reason.trim();
    onConfirm({ services: asksServices ? selected : [], ...(trimmed && { reason: trimmed }) });
  };

  const danger = to === "disqualified" || to === "do_not_contact";
  const confirmLabel =
    to === "disqualified"
      ? "Disqualify"
      : to === "do_not_contact"
        ? "Do not contact"
        : `Mark ${to}`;

  return (
    <form onSubmit={submit} className="flex flex-col gap-4">
      {asksServices && (
        <ServicePicker
          services={(services.data ?? []).filter((s) => s.active || preselected.includes(s.slug))}
          loading={services.isPending}
          failed={services.isError}
          selected={selected}
          onChange={setPicked}
          allowNone={to === "won"}
          issue={issue}
        />
      )}
      {to === "disqualified" && (
        <label className="flex flex-col gap-2 text-label">
          Reason (optional)
          <textarea
            value={reason}
            maxLength={REASON_MAX}
            rows={3}
            onChange={(e) => setReason(e.target.value)}
            className="resize-y rounded-md bg-sunken p-3 font-sans text-body text-ink inset-ring inset-ring-line-strong"
          />
        </label>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <DialogClose asChild>
          <Button autoFocus={to === "do_not_contact"}>Cancel</Button>
        </DialogClose>
        <Button
          type="submit"
          variant={danger ? "danger" : "primary"}
          disabled={issue !== null || !ready}
        >
          {confirmLabel}
        </Button>
      </div>
    </form>
  );
}

function useServices(enabled: boolean) {
  const client = useClient();
  return useQuery({
    queryKey: ["services"],
    enabled,
    queryFn: async () => unwrap<Service[]>(await client.services.$get()),
  });
}

function ServicePicker({
  services,
  loading,
  failed,
  selected,
  onChange,
  allowNone,
  issue,
}: {
  services: Service[];
  loading: boolean;
  failed: boolean;
  selected: string[];
  onChange: (slugs: string[]) => void;
  allowNone: boolean;
  issue: TransitionIssue | null;
}) {
  const hintId = useId();
  const toggle = (slug: string, on: boolean) =>
    onChange(on ? [...selected, slug] : selected.filter((s) => s !== slug));
  const row = "flex items-center gap-3 rounded-md px-2 py-1.5 hover:bg-raised";
  return (
    <fieldset
      className="m-0 flex flex-col gap-1 border-0 p-0"
      aria-describedby={issue ? hintId : undefined}
    >
      <legend className="sr-only">Services</legend>
      {loading && <p className="m-0 text-caption text-ink-muted">Loading services…</p>}
      {failed && <p className="m-0 text-danger-text">Could not load the services.</p>}
      {services.map((s) => (
        <label key={s.slug} className={row}>
          <input
            type="checkbox"
            className="size-4 accent-[var(--accent)]"
            checked={selected.includes(s.slug)}
            onChange={(e) => toggle(s.slug, e.target.checked)}
          />
          {s.name}
        </label>
      ))}
      {allowNone && (
        <label className={row}>
          <input
            type="checkbox"
            className="size-4 accent-[var(--accent)]"
            checked={selected.length === 0}
            disabled={selected.length === 0}
            onChange={() => onChange([])}
          />
          None of these
        </label>
      )}
      {issue && (
        <p id={hintId} className="m-0 text-caption text-ink-muted">
          {ISSUE_TEXT[issue]}
        </p>
      )}
    </fieldset>
  );
}
