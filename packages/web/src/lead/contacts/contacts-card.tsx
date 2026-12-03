import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { ContactView } from "@willy/shared";
import { ChevronLeft, ChevronRight, UsersRound } from "lucide-react";
import { useState } from "react";
import { guarded } from "../../api";
import { useClient } from "../../client-context";
import { Button } from "../../ui/button";
import { ConfirmDialog } from "../../ui/confirm-dialog";
import { Dialog, DialogClose } from "../../ui/dialog";
import { EmptyState } from "../../ui/empty-state";
import { ExternalLink } from "../../ui/external-link";
import { FormErrors } from "../../ui/field";
import { FolderCard } from "../../ui/folder-card";
import { ContactForm } from "./contact-form";
import { ContactSheet } from "./contact-sheet";
import { contactsQuery } from "./contacts-query";

type Editing = { kind: "add" } | { kind: "edit"; id: string };

/** The lead's contacts as sheets, with Add contact, Hide, and the hidden ones to Unhide. */
export function ContactsCard({
  companyId,
  onUnsavedChange,
}: {
  companyId: string;
  onUnsavedChange?: (unsaved: boolean) => void;
}) {
  const client = useClient();
  const queryClient = useQueryClient();
  const contacts = useQuery(contactsQuery(client, companyId));
  const [currentId, setCurrentId] = useState<string | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [unsaved, setUnsaved] = useState(false);
  const [hiding, setHiding] = useState<ContactView | null>(null);
  const [lines, setLines] = useState<string[]>([]);

  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: ["lead", companyId, "contacts"] });
  const markUnsaved = (value: boolean) => {
    setUnsaved(value);
    onUnsavedChange?.(value);
  };

  const view = contacts.data;
  const list = view?.contacts ?? [];
  const found = list.findIndex((c) => c.id === currentId);
  const index = found === -1 ? 0 : found;
  const current = list[index];

  const change = (path: "hide" | "unhide", id: string, fallback: string) =>
    guarded(
      async () => {
        setLines([]);
        const res = await client.contacts[":id"][path].$post({ param: { id } });
        if (!res.ok) setLines([fallback]);
        await refresh();
      },
      (msg) => setLines([msg]),
    );

  const body = () => {
    if (contacts.isError && !view)
      return <p className="m-0 text-danger-text">Could not load contacts.</p>;
    if (!view) return <p className="m-0 text-ink-muted">Loading contacts…</p>;
    if (!current) {
      return (
        <EmptyState
          icon={UsersRound}
          title="No contacts yet"
          hint="Contacts arrive once enrichment finds them, or add one."
        />
      );
    }
    return (
      <ContactSheet
        contact={current}
        onChanged={refresh}
        onEdit={() => setEditing({ kind: "edit", id: current.id })}
        onHide={() => setHiding(current)}
      />
    );
  };

  const target = editing?.kind === "edit" ? list.find((c) => c.id === editing.id) : undefined;
  const open = (id: string) => {
    setCurrentId(id);
    setEditing(null);
    markUnsaved(false);
  };

  return (
    <FolderCard tab="Contacts" stacked>
      <div className="flex flex-col gap-4">
        {body()}
        <FormErrors lines={lines} />
        <div className="flex items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="pill" onClick={() => setEditing({ kind: "add" })}>
              Add contact
            </Button>
            {view?.peopleSearchUrl && (
              <ExternalLink href={view.peopleSearchUrl}>Find people</ExternalLink>
            )}
          </div>
          {list.length > 0 && (
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant="pill"
                aria-label="Previous sheet"
                disabled={index === 0}
                onClick={() => setCurrentId(list[index - 1]?.id ?? null)}
              >
                <ChevronLeft aria-hidden size={16} strokeWidth={1.75} />
              </Button>
              <span className="font-mono text-caption">
                {index + 1} / {list.length}
              </span>
              <Button
                size="sm"
                variant="pill"
                aria-label="Next sheet"
                disabled={index >= list.length - 1}
                onClick={() => setCurrentId(list[index + 1]?.id ?? null)}
              >
                <ChevronRight aria-hidden size={16} strokeWidth={1.75} />
              </Button>
            </div>
          )}
        </div>
        {view && view.hidden.length > 0 && (
          <details>
            <summary className="cursor-pointer text-caption">Hidden ({view.hidden.length})</summary>
            <ul className="m-0 mt-2 flex list-none flex-col gap-2 p-0">
              {view.hidden.map((h) => (
                <li key={h.id} className="flex items-center justify-between gap-2">
                  <span className="min-w-0 truncate">{h.name}</span>
                  <Button
                    size="sm"
                    variant="pill"
                    aria-label={`Unhide ${h.name}`}
                    onClick={() => change("unhide", h.id, `Could not unhide ${h.name}.`)}
                  >
                    Unhide
                  </Button>
                </li>
              ))}
            </ul>
          </details>
        )}
      </div>
      <Dialog
        title={target ? `Edit ${target.name}` : "Add contact"}
        open={editing !== null && (editing.kind === "add" || target !== undefined)}
        onOpenChange={(next) => {
          if (!next) setEditing(null);
        }}
        dismissible={!unsaved}
      >
        {editing && (editing.kind === "add" || target) && (
          <ContactForm
            companyId={companyId}
            contact={target}
            nameOf={(id) => list.find((c) => c.id === id)?.name}
            onOpen={open}
            onUnsavedChange={markUnsaved}
            onSaved={async (id) => {
              await refresh();
              setCurrentId(id);
              markUnsaved(false);
              setEditing(null);
            }}
            cancel={
              <DialogClose asChild>
                <Button>Cancel</Button>
              </DialogClose>
            }
          />
        )}
      </Dialog>
      <ConfirmDialog
        title={`Hide ${hiding?.name ?? ""}?`}
        description="Agents will not add this person again."
        confirmLabel="Hide"
        danger
        open={hiding !== null}
        onOpenChange={(next) => {
          if (!next) setHiding(null);
        }}
        onConfirm={() => {
          if (hiding) void change("hide", hiding.id, `Could not hide ${hiding.name}.`);
        }}
      />
    </FolderCard>
  );
}
