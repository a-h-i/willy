import { useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { Approval, ApprovalDecisionRequest } from "@willy/shared/engine";
import { Stamp } from "lucide-react";
import { useState } from "react";
import { guarded } from "../api";
import { useClient } from "../client-context";
import { relativeTime } from "../format";
import { Button } from "../ui/button";
import { Card } from "../ui/card";
import { Dialog, DialogClose } from "../ui/dialog";
import { EmptyState } from "../ui/empty-state";
import { Field, Textarea } from "../ui/field";
import { RowCard } from "../ui/row-card";
import { ListWell } from "../ui/section";
import type { ApprovalsSearch } from "./search";
import { useApprovals } from "./use-approvals";

/** Asks for an optional note before rejecting. */
function RejectDialog({
  open,
  onOpenChange,
  onReject,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onReject: (note: string) => void;
}) {
  const [note, setNote] = useState("");
  const change = (next: boolean) => {
    if (!next) setNote("");
    onOpenChange(next);
  };
  return (
    <Dialog
      title="Reject this approval?"
      description="Its run goes on along the rejected path."
      open={open}
      onOpenChange={change}
    >
      <Field label="Note (optional)">
        <Textarea value={note} maxLength={1000} onChange={(e) => setNote(e.target.value)} />
      </Field>
      <div className="flex flex-wrap justify-end gap-2">
        <DialogClose asChild>
          <Button>Cancel</Button>
        </DialogClose>
        <Button
          variant="danger"
          onClick={() => {
            onReject(note);
            change(false);
          }}
        >
          Reject
        </Button>
      </div>
    </Dialog>
  );
}

/** One pending approval: its question, company, pipeline and wait, with Approve and Reject; `onGone` says it no longer waits. */
function ApprovalRow({
  approval,
  now,
  onGone,
}: {
  approval: Approval;
  now: number;
  onGone: (question: string) => void;
}) {
  const client = useClient();
  const queryClient = useQueryClient();
  const [rejecting, setRejecting] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const decide = async (json: ApprovalDecisionRequest) => {
    setSending(true);
    setError(null);
    await guarded(async () => {
      const res = await client.runs[":id"].nodes[":nodeId"].decision.$post({
        param: { id: approval.runId, nodeId: approval.nodeId },
        json,
      });
      if (res.status === 409 || res.status === 404) onGone(approval.question);
      else if (!res.ok) setError("Could not send the decision.");
      await queryClient.invalidateQueries({ queryKey: ["pipelines"] });
      await queryClient.invalidateQueries({ queryKey: ["runs"] });
    }, setError);
    setSending(false);
  };

  const company = approval.entity ? (
    <Link
      to="/leads/$id"
      params={{ id: approval.entity.id }}
      className="text-ink-muted hover:underline"
    >
      {approval.entity.name}
    </Link>
  ) : (
    "no company"
  );
  const named = `${approval.question} for ${approval.entity?.name ?? "no company"}`;

  return (
    <>
      <RowCard
        name={approval.question}
        chips={
          error && (
            <span role="status" className="text-caption text-danger-text">
              {error}
            </span>
          )
        }
        facts={[
          company,
          <Link
            key="pipeline"
            to="/pipelines/$id"
            params={{ id: approval.pipelineId }}
            search={{ version: approval.version, node: approval.nodeId, nodeState: "waiting" }}
            className="text-ink-muted hover:underline"
          >
            {`${approval.pipelineName} v${approval.version}`}
          </Link>,
          `held ${relativeTime(approval.heldSince, now)}`,
        ]}
        actions={
          <>
            <Button
              size="sm"
              variant="primary"
              disabled={sending}
              aria-label={`Approve ${named}`}
              onClick={() => decide({ decision: "approve" })}
            >
              Approve
            </Button>
            <Button
              size="sm"
              disabled={sending}
              aria-label={`Reject ${named}`}
              onClick={() => setRejecting(true)}
            >
              Reject
            </Button>
          </>
        }
      />
      <RejectDialog
        open={rejecting}
        onOpenChange={setRejecting}
        onReject={(note) =>
          decide(note.trim() ? { decision: "reject", note: note.trim() } : { decision: "reject" })
        }
      />
    </>
  );
}

/** The pending approvals, oldest first, of one run or node of it when the search names one, and how many wait in all. */
export function ApprovalList({ search = {} }: { search?: ApprovalsSearch }) {
  const approvals = useApprovals(search);
  const showAll = search.run && (
    <Link to="/approvals" className="text-caption text-ink-muted hover:underline">
      Show all approvals
    </Link>
  );
  const [gone, setGone] = useState<string | null>(null);
  const notice = gone && (
    <p role="status" className="m-0 text-caption text-danger-text">
      {`"${gone}" was already decided or its run stopped.`}
    </p>
  );
  if (approvals.isError) return <p className="m-0 text-danger-text">Could not load approvals.</p>;
  if (!approvals.data) return null;
  const { items, total } = approvals.data;
  if (items.length === 0) {
    return (
      <div className="flex flex-col gap-3">
        {notice}
        {showAll}
        <Card>
          <EmptyState icon={Stamp} title="Nothing waits for a decision." />
        </Card>
      </div>
    );
  }
  const now = Date.now();
  return (
    <div className="flex flex-col gap-3">
      {notice}
      {showAll}
      <p className="m-0 text-caption text-ink-muted">
        {items.length < total
          ? `${total} waiting, oldest ${items.length} shown`
          : `${total} waiting`}
      </p>
      <ListWell label="Approvals">
        {items.map((approval) => (
          <ApprovalRow
            key={`${approval.runId}:${approval.nodeId}`}
            approval={approval}
            now={now}
            onGone={setGone}
          />
        ))}
      </ListWell>
    </div>
  );
}
