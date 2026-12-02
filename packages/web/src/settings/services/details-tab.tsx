import { type Service, ServicePatchSchema } from "@willy/shared";
import { type SubmitEvent, useState } from "react";
import { guarded } from "../../api";
import { useClient } from "../../client-context";
import { Form, FormErrors } from "../../ui/field";
import { useProblems } from "../../ui/form-problems";
import { EditBar, useEditFocus } from "./edit-bar";
import {
  type FormState,
  SERVICE_ERROR_KEYS,
  ServiceFields,
  toCandidate,
  toFormState,
} from "./service-form";

/** The Details tab: the service's fields, read-only until Edit, saved on their own with the latest rules and threshold. */
export function DetailsTab({
  service,
  draft,
  setDraft,
  onSaved,
  onDelete,
}: {
  service: Service;
  draft: FormState | null;
  setDraft: (draft: FormState | null) => void;
  onSaved: () => Promise<unknown>;
  onDelete: () => void;
}) {
  const client = useClient();
  const problems = useProblems(SERVICE_ERROR_KEYS);
  const [saved, setSaved] = useState(false);
  const editing = draft !== null;
  const root = useEditFocus(editing);

  const save = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!draft) return;
    return guarded(
      async () => {
        const { slug: _slug, active: _active, ...fields } = toCandidate(draft);
        const parsed = ServicePatchSchema.safeParse(fields);
        if (!parsed.success) return problems.issues(parsed.error.issues);
        const res = await client.services[":slug"].$patch({
          param: { slug: service.slug },
          json: parsed.data,
        });
        if (!res.ok) return problems.reply(res, "Could not save the service.");
        problems.clear();
        await onSaved();
        setDraft(null);
        setSaved(true);
      },
      (msg) => problems.reject(msg),
    );
  };

  return (
    <div ref={root}>
      <Form wide aria-label={`Details for ${service.name}`} onSubmit={save} className="gap-0">
        <div className="flex flex-col gap-6 p-6">
          <ServiceFields
            state={draft ? { ...draft, active: service.active } : toFormState(service)}
            setState={(update) => draft && setDraft(update(draft))}
            errors={problems.fields}
            editing={editing}
            existing
          />
          <FormErrors lines={problems.lines} attempt={problems.attempt} />
        </div>
        <EditBar
          editing={editing}
          editLabel={`Edit ${service.name}`}
          deleteLabel={`Delete service ${service.name}`}
          status={saved && !editing ? "Saved" : ""}
          onEdit={() => {
            problems.clear();
            setSaved(false);
            setDraft(toFormState(service));
          }}
          onCancel={() => {
            problems.clear();
            setDraft(null);
          }}
          onDelete={onDelete}
        />
      </Form>
    </div>
  );
}
