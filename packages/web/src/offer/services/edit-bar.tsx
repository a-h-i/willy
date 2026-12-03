import type { ServiceView } from "@willy/shared";
import { type ReactNode, type RefObject, useEffect, useRef } from "react";
import { Button } from "../../ui/button";

const FIRST_FIELD = "input:not([readonly]), textarea, select";

/** Returns a call that moves focus to the first editable field under `root` after the next render. */
export function useFocusFirstField(root: RefObject<HTMLElement | null>) {
  const pending = useRef(false);
  useEffect(() => {
    if (!pending.current) return;
    pending.current = false;
    root.current?.querySelector<HTMLElement>(FIRST_FIELD)?.focus();
  });
  return () => {
    pending.current = true;
  };
}

/** Focus moves to the first editable field when `editing` turns on, and back to the Edit button when it turns off. */
export function useEditFocus(editing: boolean) {
  const root = useRef<HTMLDivElement>(null);
  const previous = useRef(editing);
  useEffect(() => {
    if (previous.current === editing) return;
    previous.current = editing;
    const target = editing
      ? root.current?.querySelector<HTMLElement>(FIRST_FIELD)
      : root.current?.querySelector<HTMLElement>("[data-edit-button]");
    target?.focus();
  }, [editing]);
  return root;
}

/** The bottom bar of a tab: Edit when viewing; Cancel and Save when editing, with Delete service for an unactivated service and Deactivate or Activate for an activated service; `leading` is always shown and `extra` only while editing. */
export function EditBar({
  editing,
  editLabel,
  service,
  status,
  leading,
  extra,
  onEdit,
  onCancel,
  onDelete,
  onToggleActive,
}: {
  editing: boolean;
  editLabel: string;
  service: ServiceView;
  status?: string;
  leading?: ReactNode;
  extra?: ReactNode;
  onEdit: () => void;
  onCancel: () => void;
  onDelete: () => void;
  onToggleActive: (active: boolean) => void;
}) {
  return (
    <div className="flex min-h-7 flex-wrap items-center gap-2 border-t border-line px-6 py-4">
      {leading}
      {editing && extra}
      {editing && !service.activatedAt && (
        <Button
          size="sm"
          variant="danger"
          aria-label={`Delete service ${service.name}`}
          onClick={onDelete}
        >
          Delete service
        </Button>
      )}
      {editing && service.activatedAt && (
        <Button
          size="sm"
          aria-label={`${service.active ? "Deactivate" : "Activate"} ${service.name}`}
          onClick={() => onToggleActive(!service.active)}
        >
          {service.active ? "Deactivate" : "Activate"}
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
