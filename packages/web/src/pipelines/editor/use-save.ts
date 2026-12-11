import { useQueryClient } from "@tanstack/react-query";
import type { PipelineDetail } from "@willy/shared/engine";
import { useState } from "react";
import { editConflict, failureLines, guarded } from "../../api";
import { useClient } from "../../client-context";
import type { Draft } from "./use-draft";

const FAILED = "Could not save the pipeline.";

/** Saves the draft as a new version of `pipelineId`, or as a new pipeline when there is none; reports what the server refused. */
export function useSave({
  pipelineId,
  basedOn,
  draft,
  onSaved,
}: {
  pipelineId?: string | undefined;
  basedOn?: number | undefined;
  draft: Draft;
  onSaved: (saved: PipelineDetail) => void;
}) {
  const client = useClient();
  const queryClient = useQueryClient();
  const [saving, setSaving] = useState(false);
  const [refused, setRefused] = useState<{ draft: Draft; lines: string[] } | null>(null);
  const [newer, setNewer] = useState<number | null>(null);
  const [seen, setSeen] = useState<number | null>(null);
  const onTopOf = seen ?? basedOn;
  const [failure, setFailure] = useState<string | null>(null);

  /** Sends the draft on top of `from`: `basedOn`, or the newest version a conflict showed. */
  const save = async (from = onTopOf) => {
    setSaving(true);
    setFailure(null);
    setNewer(null);
    await guarded(
      async () => {
        const name = draft.name.trim();
        const res = pipelineId
          ? await client.pipelines[":id"].$put({
              param: { id: pipelineId },
              json: { name, doc: draft.doc, ...(from === undefined ? {} : { basedOn: from }) },
            })
          : await client.pipelines.$post({ json: { name, doc: draft.doc } });
        if (res.ok) {
          const saved = (await res.json()) as PipelineDetail;
          await queryClient.invalidateQueries({ queryKey: ["pipelines"] });
          return onSaved(saved);
        }
        if (res.status === 409) {
          const conflict = await editConflict(res);
          const version = conflict && "changedSince" in conflict && conflict.changedSince.version;
          if (version) {
            setSeen(version);
            return setNewer(version);
          }
        }
        const lines = await failureLines(res, FAILED);
        if (res.status === 400) setRefused({ draft, lines });
        else setFailure(lines.join(" "));
      },
      (message) => setFailure(message),
    );
    setSaving(false);
  };

  return {
    save,
    saving,
    newer,
    /** The version a save now goes on top of. */
    onTopOf,
    failure,
    refused: refused?.draft === draft ? refused.lines : [],
  };
}
