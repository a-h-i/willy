import type { OfferedCapability } from "@willy/shared";
import type { PipelineDoc } from "@willy/shared/engine";
import { configJsonSchema, NODE_TYPES } from "@willy/shared/nodes";
import { Trash2 } from "lucide-react";
import { Button } from "../../ui/button";
import { ReadField } from "../../ui/field";
import { ConfigFields } from "./config-form";
import { Connections } from "./connections";
import { TYPE_HELP } from "./palette";
import { type Edge, type FieldProblem, problemOn } from "./use-draft";

/** One node's settings: its type, id and a form from its type's config schema, its connections and Remove node. */
export function ConfigPanel({
  doc,
  nodeId,
  problems,
  offers,
  onConfig,
  unparsedText,
  onUnparsed,
  onConnect,
  onDisconnect,
  onRemove,
}: {
  doc: PipelineDoc;
  nodeId: string;
  problems: FieldProblem[];
  offers: OfferedCapability[];
  onConfig: (config: unknown) => void;
  unparsedText: (field: string) => string | undefined;
  onUnparsed: (field: string, text: string | null) => void;
  onConnect: (edge: Edge) => void;
  onDisconnect: (edge: Edge) => void;
  onRemove: () => void;
}) {
  const node = doc.nodes.find((n) => n.id === nodeId);
  if (!node) return null;
  const def = NODE_TYPES.get(node.type);
  const config = (
    typeof node.config === "object" && node.config !== null && !Array.isArray(node.config)
      ? node.config
      : {}
  ) as Record<string, unknown>;
  const own = problems.filter((p) => p.field === "");
  return (
    <aside
      aria-label={`Settings of ${nodeId}`}
      className="nokey flex max-h-[720px] w-96 shrink-0 flex-col gap-5 overflow-y-auto rounded-lg bg-raised p-6 shadow-raised"
    >
      <div className="flex flex-col gap-1">
        <h2 className="m-0 text-heading">{def?.label ?? node.type}</h2>
        <p className="m-0 text-caption text-ink-muted">
          {TYPE_HELP[node.type] ?? "An unknown node type."}
        </p>
      </div>
      <ReadField label="Node id" mono>
        {nodeId}
      </ReadField>
      {own.map((p) => (
        <p key={p.message} className="m-0 text-caption text-danger-text">
          {p.message}
        </p>
      ))}
      {def && (
        <ConfigFields
          schema={configJsonSchema(def)}
          value={config}
          path={[]}
          onChange={onConfig}
          ctx={{
            config,
            offers,
            problemOn: (field) => problemOn(problems, field),
            unparsedText,
            setUnparsed: onUnparsed,
          }}
        />
      )}
      <Connections doc={doc} nodeId={nodeId} onConnect={onConnect} onDisconnect={onDisconnect} />
      <div className="border-t border-line pt-4">
        <Button variant="danger" size="sm" onClick={onRemove}>
          <Trash2 aria-hidden size={14} /> Remove node
        </Button>
      </div>
    </aside>
  );
}
