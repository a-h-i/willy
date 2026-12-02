import { type ReactNode, useEffect, useRef } from "react";
import { Button } from "../../ui/button";

/** Focus moves to the first editable field when `editing` turns on, and back to the Edit button when it turns off. */
export function useEditFocus(editing: boolean) {
  const root = useRef<HTMLDivElement>(null);
  const previous = useRef(editing);
  useEffect(() => {
    if (previous.current === editing) return;
    previous.current = editing;
    const target = editing
      ? root.current?.querySelector<HTMLElement>("input:not([readonly]), textarea, select")
      : root.current?.querySelector<HTMLElement>("[data-edit-button]");
    target?.focus();
  }, [editing]);
  return root;
}

/** The bottom bar of a tab: Edit when viewing; Delete service, Cancel and Save when editing; `extra` buttons lead it. */
export function EditBar({
  editing,
  editLabel,
  deleteLabel,
  status,
  extra,
  onEdit,
  onCancel,
  onDelete,
}: {
  editing: boolean;
  editLabel: string;
  deleteLabel: string;
  status?: string;
  extra?: ReactNode;
  onEdit: () => void;
  onCancel: () => void;
  onDelete: () => void;
}) {
  return (
    <div className="flex min-h-7 flex-wrap items-center gap-2 border-t border-line px-6 py-4">
      {editing && extra}
      {editing && (
        <Button size="sm" variant="danger" aria-label={deleteLabel} onClick={onDelete}>
          Delete service
        </Button>
      )}
      <p role="status" className="m-0 mr-auto text-caption text-ink-muted">
        {status}
      </p>
      {editing ? (
        <>
          <Button size="sm" variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
          <Button size="sm" type="submit">
            Save
          </Button>
        </>
      ) : (
        <Button size="sm" aria-label={editLabel} data-edit-button="" onClick={onEdit}>
          Edit
        </Button>
      )}
    </div>
  );
}
