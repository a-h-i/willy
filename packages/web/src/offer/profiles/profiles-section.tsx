import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { CustomerProfileView } from "@willy/shared";
import { useRef, useState } from "react";
import { guarded } from "../../api";
import { useClient } from "../../client-context";
import { Button } from "../../ui/button";
import { ConfirmDialog } from "../../ui/confirm-dialog";
import { Dialog, DialogClose } from "../../ui/dialog";
import { FormErrors } from "../../ui/field";
import { ListWell, Section } from "../../ui/section";
import { useDeleteFocus } from "../../ui/use-delete-focus";
import { ProfileForm } from "./profile-form";
import { ProfileRow } from "./profile-row";
import { profilesQuery } from "./profiles-query";

/** The customer profiles by name, each expanding into its whole form with Save, Discard and Delete. */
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
  const [expanded, setExpanded] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const { wrapper, deleted } = useDeleteFocus(profiles.data);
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
      if (expanded === p.id) setExpanded(null);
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
        {profiles.data?.length === 0 && (
          <p className="m-0 text-caption text-ink-muted">No customer profiles yet.</p>
        )}
        {profiles.data && profiles.data.length > 0 && (
          <ListWell label="Customer profiles">
            {profiles.data.map((p) => (
              <ProfileRow
                key={p.id}
                profile={p}
                open={expanded === p.id}
                onOpenChange={(open) => setExpanded(open ? p.id : null)}
                onDelete={() => setConfirming(p.id)}
                onSaved={refresh}
                onUnsavedChange={markUnsaved(p.id)}
              />
            ))}
          </ListWell>
        )}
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
