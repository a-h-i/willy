import { useQueryClient } from "@tanstack/react-query";
import type { PipelineDoc } from "@willy/shared/engine";
import { useState } from "react";
import { guarded } from "../api";
import { useClient } from "../client-context";
import { Button } from "../ui/button";

/** True when a click trigger feeds a source node: a pipeline a person can start with no company. */
export function startsFromClick(doc: PipelineDoc): boolean {
  const type = new Map(doc.nodes.map((n) => [n.id, n.type]));
  return doc.edges.some(
    (edge) => type.get(edge.from.node) === "click" && type.get(edge.to.node) === "source",
  );
}

/** Starts a run of a source pipeline with no company; says when one is already running. */
export function RunNow({ pipelineId }: { pipelineId: string }) {
  const client = useClient();
  const queryClient = useQueryClient();
  const [sending, setSending] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  const start = async () => {
    setSending(true);
    setNote(null);
    await guarded(async () => {
      const res = await client.pipelines[":id"].runs.$post({
        param: { id: pipelineId },
        json: {},
      });
      if (res.status === 409) {
        const body = (await res.json()) as { error?: string };
        setNote(
          body.error === "no_click_trigger"
            ? "This pipeline no longer starts by click."
            : "Already running",
        );
      } else if (!res.ok) setNote("Could not start the run.");
      await queryClient.invalidateQueries({ queryKey: ["runs"] });
      await queryClient.invalidateQueries({ queryKey: ["pipelines"] });
    }, setNote);
    setSending(false);
  };

  return (
    <div className="flex items-center gap-3">
      {note && (
        <span role="status" className="text-caption text-ink-muted">
          {note}
        </span>
      )}
      <Button variant="primary" disabled={sending} onClick={start}>
        Run now
      </Button>
    </div>
  );
}
