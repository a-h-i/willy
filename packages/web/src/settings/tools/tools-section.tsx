import { useQueryClient } from "@tanstack/react-query";
import type { SavedHttpTool } from "@willy/shared/engine";
import { Wrench } from "lucide-react";
import { useState } from "react";
import { guarded } from "../../api";
import { useClient } from "../../client-context";
import { Button } from "../../ui/button";
import { ConfirmDialog } from "../../ui/confirm-dialog";
import { EmptyState } from "../../ui/empty-state";
import { RowCard } from "../../ui/row-card";
import { ListWell, Section } from "../../ui/section";
import { type UnsavedReporter, useUnsavedForms } from "../../ui/unsaved";
import { ToolForm } from "./tool-form";
import { HTTP_TOOLS_KEY, useHttpTools } from "./use-http-tools";

/** The HTTP tools the app defines: add, edit and delete. */
export function ToolsSection({ onUnsavedChange }: { onUnsavedChange?: UnsavedReporter } = {}) {
  const client = useClient();
  const queryClient = useQueryClient();
  const markUnsaved = useUnsavedForms(onUnsavedChange);
  const tools = useHttpTools();
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<SavedHttpTool | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const rows = tools.data ?? [];
  const refresh = () => queryClient.invalidateQueries({ queryKey: HTTP_TOOLS_KEY });

  const remove = (tool: SavedHttpTool) =>
    guarded(async () => {
      setActionError(null);
      const res = await client["http-tools"][":id"].$delete({ param: { id: tool.id } });
      if (!res.ok && res.status !== 404) return setActionError(`Could not delete ${tool.name}.`);
      await refresh();
    }, setActionError);

  return (
    <Section
      title="Tools"
      caption="HTTP tools a worker can call from a pipeline step."
      action={!adding && <Button onClick={() => setAdding(true)}>Add tool</Button>}
    >
      {actionError && (
        <p role="alert" className="m-0 text-caption text-danger-text">
          {actionError}
        </p>
      )}
      {tools.isError && (
        <p role="alert" className="m-0 text-caption text-danger-text">
          Could not load the tools.
        </p>
      )}
      {adding && (
        <ToolForm
          onClose={() => setAdding(false)}
          onSaved={refresh}
          onUnsavedChange={markUnsaved("new")}
        />
      )}
      {tools.data && rows.length === 0 && !adding && (
        <EmptyState
          icon={Wrench}
          title="No HTTP tools yet."
          hint="Add one to let a pipeline call an API."
        />
      )}
      {rows.length > 0 && (
        <ListWell label="HTTP tools">
          {rows.map((t) => (
            <RowCard
              key={t.id}
              name={t.name}
              facts={[`${t.method} ${t.url}`, t.description]}
              open={editing === t.id}
              onOpenChange={(open) => setEditing(open ? t.id : null)}
              actions={
                <Button
                  size="sm"
                  variant="danger"
                  aria-label={`Delete ${t.name}`}
                  onClick={() => setConfirming(t)}
                >
                  Delete
                </Button>
              }
            >
              <ToolForm
                tool={t}
                onClose={() => setEditing(null)}
                onSaved={refresh}
                onUnsavedChange={markUnsaved(t.id)}
              />
            </RowCard>
          ))}
        </ListWell>
      )}
      {confirming && (
        <ConfirmDialog
          title={`Delete ${confirming.name}?`}
          description="Pipelines that use this tool stop finding it, and workers stop offering it."
          confirmLabel="Delete"
          danger
          open
          onOpenChange={(open) => {
            if (!open) setConfirming(null);
          }}
          onConfirm={() => void remove(confirming)}
        />
      )}
    </Section>
  );
}
