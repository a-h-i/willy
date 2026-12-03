import { FROZEN_SERVICE_FIELDS, ServicePatchSchema, type ServiceView } from "@willy/shared";
import { type SubmitEvent, useState } from "react";
import { type ChangedSince, editConflict, guarded } from "../../api";
import { useClient } from "../../client-context";
import { Button } from "../../ui/button";
import { Form, FormErrors } from "../../ui/field";
import { useProblems } from "../../ui/form-problems";
import { ChangedSinceNotice, editedFields, useReloadService } from "./changed-since";
import { EditBar, useEditFocus, useFocusFirstField } from "./edit-bar";
import {
  type FormState,
  SERVICE_ERROR_KEYS,
  ServiceFields,
  toCandidate,
  toFormState,
} from "./service-form";

const omit = <T extends object>(obj: T, keys: readonly string[]) =>
  Object.fromEntries(Object.entries(obj).filter(([key]) => !keys.includes(key)));

/** Details being edited, with the service they were loaded from. */
export interface DetailsDraft {
  fields: FormState;
  from: ServiceView;
}

export const toDetailsDraft = (s: ServiceView): DetailsDraft => ({
  fields: toFormState(s),
  from: s,
});

/** The Details tab: the service's fields, read-only until Edit, saved on their own with the latest rules and threshold. */
export function DetailsTab({
  service,
  draft,
  setDraft,
  onSaved,
  onDelete,
  onToggleActive,
  onDuplicate,
}: {
  service: ServiceView;
  draft: DetailsDraft | null;
  setDraft: (draft: DetailsDraft | null) => void;
  onSaved: () => Promise<unknown>;
  onDelete: () => void;
  onToggleActive: (active: boolean) => void;
  onDuplicate: () => void;
}) {
  const client = useClient();
  const problems = useProblems(SERVICE_ERROR_KEYS);
  const [saved, setSaved] = useState(false);
  const [changed, setChanged] = useState<ChangedSince | null>(null);
  const reloadService = useReloadService();
  const editing = draft !== null;
  const root = useEditFocus(editing);
  const focusFirstField = useFocusFirstField(root);
  const frozen = service.activatedAt !== null;

  const save = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!draft) return;
    return guarded(
      async () => {
        const { slug: _slug, active: _active, ...candidate } = toCandidate(draft.fields);
        const fields = frozen ? omit(candidate, FROZEN_SERVICE_FIELDS) : candidate;
        const parsed = ServicePatchSchema.safeParse({ ...fields, basedOn: draft.from.updatedAt });
        if (!parsed.success) return problems.issues(parsed.error.issues);
        const res = await client.services[":slug"].$patch({
          param: { slug: service.slug },
          json: parsed.data,
        });
        const conflict = await editConflict(res);
        if (conflict && "changedSince" in conflict) {
          problems.clear();
          return setChanged(conflict.changedSince);
        }
        if (conflict) return problems.reject(conflict.frozen);
        if (!res.ok) return problems.reply(res, "Could not save the service.");
        problems.clear();
        setChanged(null);
        await onSaved();
        setDraft(null);
        setSaved(true);
      },
      (msg) => problems.reject(msg),
    );
  };

  const reload = () =>
    guarded(
      async () => {
        const fresh = await reloadService(service.slug);
        if (!fresh || !draft) return problems.reject("Could not reload the service.");
        const edited = editedFields(draft.fields, toFormState(draft.from));
        setDraft({ fields: { ...toFormState(fresh), ...edited }, from: fresh });
        setChanged(null);
        focusFirstField();
      },
      (msg) => problems.reject(msg),
    );

  return (
    <div ref={root}>
      <Form wide aria-label={`Details for ${service.name}`} onSubmit={save} className="gap-0">
        <div className="flex flex-col gap-6 p-6">
          <ServiceFields
            state={draft ? { ...draft.fields, active: service.active } : toFormState(service)}
            setState={(update) => draft && setDraft({ ...draft, fields: update(draft.fields) })}
            errors={problems.fields}
            editing={editing}
            existing
            frozen={frozen}
          />
          <FormErrors lines={problems.lines} attempt={problems.attempt} />
          {changed && <ChangedSinceNotice changed={changed} onReload={reload} />}
        </div>
        <EditBar
          editing={editing}
          editLabel={`Edit ${service.name}`}
          service={service}
          leading={
            frozen && (
              <Button size="sm" aria-label={`Duplicate ${service.name}`} onClick={onDuplicate}>
                Duplicate
              </Button>
            )
          }
          status={saved && !editing ? "Saved" : ""}
          onEdit={() => {
            problems.clear();
            setSaved(false);
            setDraft(toDetailsDraft(service));
          }}
          onCancel={() => {
            problems.clear();
            setChanged(null);
            setDraft(null);
          }}
          onDelete={onDelete}
          onToggleActive={onToggleActive}
        />
      </Form>
    </div>
  );
}
