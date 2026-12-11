import { useQueryClient } from "@tanstack/react-query";
import type { PipelineDetail } from "@willy/shared/engine";
import { useState } from "react";
import { editConflict, failureLines, guarded, issueLine } from "../../api";
import { useClient } from "../../client-context";
import type { Draft } from "./use-draft";

const FAILED = "Could not save the pipeline.";

/** One issue of a refused save: under a node of the sent draft, or a line of its own. */
export type Refusal = { nodeId: string; field: string; message: string } | { line: string };

/** An API issue as a refusal, its `doc.nodes.<i>` path named by the node of `draft` it points at. */
function refusalOf(issue: unknown, draft: Draft): Refusal {
  const { path = [], message = "invalid" } = issue as { path?: PropertyKey[]; message?: string };
  const node =
    path[0] === "doc" && path[1] === "nodes" && typeof path[2] === "number"
      ? draft.doc.nodes[path[2]]
      : undefined;
  if (!node) return { line: issueLine(issue) };
  const rest = path.slice(3);
  return {
    nodeId: node.id,
    field: (rest[0] === "config" ? rest.slice(1) : rest).map(String).join("."),
    message,
  };
}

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
  const [refused, setRefused] = useState<{ draft: Draft; issues: Refusal[] } | null>(null);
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
        if (res.status === 400) {
          const body = (await res.json()) as { issues?: unknown[] };
          if (body.issues?.length) {
            return setRefused({ draft, issues: body.issues.map((i) => refusalOf(i, draft)) });
          }
        }
        setFailure((await failureLines(res, FAILED)).join(" "));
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
    refused: refused?.draft === draft ? refused.issues : [],
  };
}
