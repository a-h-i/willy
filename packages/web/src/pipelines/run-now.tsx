import { useQueryClient } from "@tanstack/react-query";
import type { PipelineDoc, RunEntity } from "@willy/shared/engine";
import { useEffect, useRef, useState } from "react";
import { guarded } from "../api";
import { useClient } from "../client-context";
import { Button } from "../ui/button";
import { Dialog } from "../ui/dialog";
import { CompanyPicker } from "./company-picker";

const START_BY_ITSELF = new Set(["source", "intake"]);

/** How a pipeline's click trigger starts a run: with no company, on a picked company, or not at all. */
export type ClickStart = "none" | "bare" | "company";

/** Where a click trigger leads: a source or intake node needs no company, the manual node has no Run now, anything else runs on a company. */
export function clickStart(doc: PipelineDoc): ClickStart {
  const type = new Map(doc.nodes.map((n) => [n.id, n.type]));
  const targets = doc.edges
    .filter((edge) => type.get(edge.from.node) === "click")
    .map((edge) => type.get(edge.to.node) ?? "");
  if (targets.some((t) => START_BY_ITSELF.has(t))) return "bare";
  return targets.some((t) => t !== "manual") ? "company" : "none";
}

/** Posts a click run of a pipeline and keeps the note the person reads: `started`, already running, or why it did not start. */
export function useStartRun(pipelineId: string, started: string) {
  const client = useClient();
  const queryClient = useQueryClient();
  const [sending, setSending] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  const start = async (entity?: RunEntity) => {
    setSending(true);
    setNote(null);
    await guarded(async () => {
      const res = await client.pipelines[":id"].runs.$post({
        param: { id: pipelineId },
        json: entity ? { entity } : {},
      });
      if (res.status === 409) {
        const body = (await res.json()) as { error?: string };
        setNote(
          body.error === "no_click_trigger"
            ? "This pipeline no longer starts by click."
            : "Already running",
        );
      } else setNote(res.ok ? started : "Could not start the run.");
      await queryClient.invalidateQueries({ queryKey: ["runs"] });
      await queryClient.invalidateQueries({ queryKey: ["pipelines"] });
    }, setNote);
    setSending(false);
  };

  return { start, sending, note };
}

function Note({ text }: { text: string | null }) {
  if (!text) return null;
  return (
    <span role="status" className="text-caption text-ink-muted">
      {text}
    </span>
  );
}

/** Starts a run of a pipeline with a click trigger, on a company the person picks unless the click feeds a source or intake node; says when one is already running. */
export function RunNow({ pipelineId, kind }: { pipelineId: string; kind: ClickStart }) {
  const { start, sending, note } = useStartRun(pipelineId, "Started");
  const [picking, setPicking] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const refocus = useRef(false);
  useEffect(() => {
    if (sending || !refocus.current) return;
    refocus.current = false;
    button.current?.focus();
  }, [sending]);
  if (kind === "none") return null;

  return (
    <div className="flex items-center gap-3">
      <Note text={note} />
      <Button
        ref={button}
        variant="primary"
        disabled={sending}
        onClick={kind === "company" ? () => setPicking(true) : () => start()}
      >
        Run now
      </Button>
      {kind === "company" && (
        <Dialog
          title="Run on a company"
          description="Search for the company to run this pipeline on."
          open={picking}
          onOpenChange={setPicking}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (button.current?.disabled) refocus.current = true;
            else button.current?.focus();
          }}
        >
          <CompanyPicker
            onPick={(companyId) => {
              setPicking(false);
              void start({ type: "company", id: companyId });
            }}
          />
        </Dialog>
      )}
    </div>
  );
}

/** A button that runs a pipeline on one company; says when one is already running. */
export function RunOnCompany({
  pipelineId,
  companyId,
  label,
}: {
  pipelineId: string;
  companyId: string;
  label: string;
}) {
  const { start, sending, note } = useStartRun(pipelineId, `${label} started`);
  return (
    <div className="flex items-center gap-3">
      <Note text={note} />
      <Button disabled={sending} onClick={() => start({ type: "company", id: companyId })}>
        {label}
      </Button>
    </div>
  );
}
