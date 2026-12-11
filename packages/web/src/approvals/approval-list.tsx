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
  return (
    <Dialog
      title="Reject this approval?"
      description="Its run goes on along the rejected path."
      open={open}
      onOpenChange={onOpenChange}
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
            onOpenChange(false);
          }}
        >
          Reject
        </Button>
      </div>
    </Dialog>
  );
}

/** One pending approval: its question, company, pipeline and wait, with Approve and Reject. */
function ApprovalRow({ approval, now }: { approval: Approval; now: number }) {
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
      if (res.status === 409 || res.status === 404) {
        setError("This approval was already decided or its run stopped.");
      } else if (!res.ok) setError("Could not send the decision.");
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
          `${approval.pipelineName} v${approval.version}`,
          `held ${relativeTime(approval.heldSince, now)}`,
        ]}
        actions={
          <>
            <Button
              size="sm"
              variant="primary"
              disabled={sending}
              aria-label={`Approve ${approval.question}`}
              onClick={() => decide({ decision: "approve" })}
            >
              Approve
            </Button>
            <Button
              size="sm"
              disabled={sending}
              aria-label={`Reject ${approval.question}`}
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

/** The pending approvals, oldest first, and how many wait in all. */
export function ApprovalList() {
  const approvals = useApprovals();
  if (approvals.isError) return <p className="m-0 text-danger-text">Could not load approvals.</p>;
  if (!approvals.data) return null;
  const { items, total } = approvals.data;
  if (items.length === 0) {
    return (
      <Card>
        <EmptyState icon={Stamp} title="Nothing waits for a decision." />
      </Card>
    );
  }
  const now = Date.now();
  return (
    <div className="flex flex-col gap-3">
      <p className="m-0 text-caption text-ink-muted">
        {items.length < total
          ? `${total} waiting, oldest ${items.length} shown`
          : `${total} waiting`}
      </p>
      <ListWell label="Approvals">
        {items.map((approval) => (
          <ApprovalRow key={`${approval.runId}:${approval.nodeId}`} approval={approval} now={now} />
        ))}
      </ListWell>
    </div>
  );
}
