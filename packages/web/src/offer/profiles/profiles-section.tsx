import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { CustomerProfileView } from "@willy/shared";
import { useEffect, useRef, useState } from "react";
import { guarded } from "../../api";
import { useClient } from "../../client-context";
import { Button } from "../../ui/button";
import { ConfirmDialog } from "../../ui/confirm-dialog";
import { Dialog, DialogClose } from "../../ui/dialog";
import { FormErrors } from "../../ui/field";
import { RowCard } from "../../ui/row-card";
import { ListWell, Section } from "../../ui/section";
import { ServicePill } from "../../ui/service-pill";
import { useDeleteFocus } from "../../ui/use-delete-focus";
import { lastChangeLine } from "../services/changed-since";
import { ProfileForm } from "./profile-form";
import { profilesQuery } from "./profiles-query";

/** "10–200 people", "from 10 people", "up to 200 people", or nothing when neither is set. */
function sizeLine({ sizeMin, sizeMax }: CustomerProfileView): string | null {
  if (sizeMin !== null && sizeMax !== null) return `${sizeMin}–${sizeMax} people`;
  if (sizeMin !== null) return `from ${sizeMin} people`;
  if (sizeMax !== null) return `up to ${sizeMax} people`;
  return null;
}

function facts(p: CustomerProfileView): string[] {
  return [
    sizeLine(p),
    p.regions.length > 0 ? p.regions.join(", ") : null,
    p.roleKinds.length > 0 ? p.roleKinds.join(", ") : null,
    lastChangeLine(p),
  ].filter((f): f is string => f !== null);
}

/** The customer profiles by name, each with its services, an in-place edit form and Delete. */
export function ProfilesSection({
  onUnsavedChange,
}: {
  onUnsavedChange?: (unsaved: boolean) => void;
}) {
  const client = useClient();
  const queryClient = useQueryClient();
  const profiles = useQuery(profilesQuery(client));
  const unsavedForms = useRef(new Set<string>());
  const markUnsaved = (form: string) => (unsaved: boolean) => {
    if (unsaved) unsavedForms.current.add(form);
    else unsavedForms.current.delete(form);
    onUnsavedChange?.(unsavedForms.current.size > 0);
  };
  const [adding, setAdding] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const { wrapper, deleted } = useDeleteFocus(profiles.data);
  const list = useRef<HTMLDivElement>(null);
  const [saved, setSaved] = useState<string | null>(null);
  useEffect(() => {
    if (saved === null || editingId !== null) return;
    const name = profiles.data?.find((p) => p.id === saved)?.name;
    setSaved(null);
    if (!name) return;
    list.current
      ?.querySelector<HTMLElement>(`[data-row-toggle][aria-label="Edit ${CSS.escape(name)}"]`)
      ?.focus();
  }, [saved, editingId, profiles.data]);
  const deleting = profiles.data?.find((p) => p.id === confirming);
  const refresh = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: ["profiles"] }),
      queryClient.invalidateQueries({ queryKey: ["services"] }),
    ]);

  const remove = (p: CustomerProfileView) =>
    guarded(async () => {
      setActionError(null);
      const res = await client.offer.profiles[":id"].$delete({ param: { id: p.id } });
      setConfirming(null);
      if (!res.ok && res.status !== 404) return setActionError(`Could not delete ${p.name}.`);
      if (editingId === p.id) setEditingId(null);
      deleted(p.id);
      await refresh();
    }, setActionError);

  const errors = [
    ...(actionError ? [actionError] : []),
    ...(profiles.isError ? ["Could not load the customer profiles."] : []),
  ];

  return (
    <div ref={wrapper}>
      <Section
        title="Customer profiles"
        action={
          <Dialog
            title="Add profile"
            open={adding}
            onOpenChange={setAdding}
            trigger={<Button>Add profile</Button>}
          >
            <ProfileForm
              submitLabel="Add profile"
              onUnsavedChange={markUnsaved("new")}
              cancel={
                <DialogClose asChild>
                  <Button>Cancel</Button>
                </DialogClose>
              }
              onSaved={async () => {
                await refresh();
                setAdding(false);
              }}
            />
          </Dialog>
        }
      >
        <FormErrors lines={errors} />
        <div ref={list} className="contents">
          {profiles.data?.length === 0 && (
            <p className="m-0 text-caption text-ink-muted">No customer profiles yet.</p>
          )}
          {profiles.data && profiles.data.length > 0 && (
            <ListWell label="Customer profiles">
              {profiles.data.map((p) => (
                <RowCard
                  key={p.id}
                  name={p.name}
                  facts={facts(p)}
                  chips={p.services.map((s) => <ServicePill key={s.slug} name={s.name} />)}
                  open={editingId === p.id}
                  onOpenChange={(open) => setEditingId(open ? p.id : null)}
                  actions={
                    <Button
                      size="sm"
                      variant="danger"
                      aria-label={`Delete ${p.name}`}
                      onClick={() => setConfirming(p.id)}
                    >
                      Delete
                    </Button>
                  }
                >
                  <ProfileForm
                    profile={p}
                    submitLabel="Save"
                    onUnsavedChange={markUnsaved(p.id)}
                    cancel={<Button onClick={() => setEditingId(null)}>Cancel</Button>}
                    onSaved={async () => {
                      await refresh();
                      setEditingId(null);
                      setSaved(p.id);
                    }}
                  />
                </RowCard>
              ))}
            </ListWell>
          )}
        </div>
      </Section>
      {deleting && (
        <ConfirmDialog
          title={`Delete ${deleting.name}?`}
          description="Its links to services go with it."
          confirmLabel="Delete profile"
          danger
          open
          onOpenChange={(open) => {
            if (!open) setConfirming(null);
          }}
          onConfirm={() => remove(deleting)}
        />
      )}
    </div>
  );
}
