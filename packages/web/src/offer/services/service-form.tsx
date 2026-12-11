import { ServiceCreateSchema, type ServiceView, TAG_MAX_LENGTH } from "@willy/shared";
import { type ChangeEvent, type ReactNode, type SubmitEvent, useState } from "react";
import { guarded } from "../../api";
import { useClient } from "../../client-context";
import { Button } from "../../ui/button";
import {
  Field,
  FieldGrid,
  Form,
  FormActions,
  FormErrors,
  ReadField,
  ReadTags,
  TAG_HELP,
  TagInput,
  Textarea,
  TextInput,
} from "../../ui/field";
import { useProblems } from "../../ui/form-problems";

export interface FormState {
  slug: string;
  name: string;
  pitch: string;
  priceNotes: string;
  targetSignals: string[];
  disqualifiers: string[];
  active: boolean;
}

const EMPTY: FormState = {
  slug: "",
  name: "",
  pitch: "",
  priceNotes: "",
  targetSignals: [],
  disqualifiers: [],
  active: false,
};

export const SERVICE_ERROR_KEYS = [
  "slug",
  "name",
  "pitch",
  "priceNotes",
  "targetSignals",
  "disqualifiers",
] as const;

export function toFormState(s: ServiceView): FormState {
  return {
    slug: s.slug,
    name: s.name,
    pitch: s.pitch,
    priceNotes: s.priceNotes,
    targetSignals: s.targetSignals,
    disqualifiers: s.disqualifiers,
    active: s.active,
  };
}

const slugOf = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/, "");

const GROWING = "field-sizing-content";

/** The service fields, as inputs when `editing` and as same-size read-only values otherwise. */
export function ServiceFields({
  state,
  setState,
  errors,
  editing,
  existing,
  frozen = false,
}: {
  state: FormState;
  setState: (update: (cur: FormState) => FormState) => void;
  errors: Record<string, string>;
  editing: boolean;
  existing: boolean;
  frozen?: boolean;
}) {
  const text = (key: "slug" | "name" | "pitch" | "priceNotes") => ({
    value: state[key],
    onChange: (e: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
      setState((cur) => ({ ...cur, [key]: e.target.value })),
  });

  const rename = (e: ChangeEvent<HTMLInputElement>) =>
    setState((cur) => ({
      ...cur,
      name: e.target.value,
      slug: !existing && cur.slug === slugOf(cur.name) ? slugOf(e.target.value) : cur.slug,
    }));

  if (!editing) {
    return (
      <>
        <FieldGrid>
          <ReadField label="Name">{state.name}</ReadField>
          <ReadField label="Slug" mono>
            {state.slug}
          </ReadField>
        </FieldGrid>
        <ReadField label="Pitch" block>
          {state.pitch}
        </ReadField>
        <ReadField label="Price notes" block>
          {state.priceNotes}
        </ReadField>
        <FieldGrid>
          <ReadTags label="Target signals" tags={state.targetSignals} />
          <ReadTags label="Disqualifiers" tags={state.disqualifiers} />
        </FieldGrid>
        <FieldGrid>
          <ReadField label="Active">{state.active ? "Yes" : "No"}</ReadField>
        </FieldGrid>
      </>
    );
  }

  return (
    <>
      <FieldGrid>
        {frozen ? (
          <ReadField label="Name">{state.name}</ReadField>
        ) : (
          <Field label="Name" error={errors.name}>
            <TextInput {...text("name")} onChange={rename} />
          </Field>
        )}
        <Field label="Slug" error={errors.slug}>
          <TextInput {...text("slug")} readOnly={existing} className="font-mono" />
        </Field>
      </FieldGrid>
      {frozen ? (
        <ReadField label="Pitch" block>
          {state.pitch}
        </ReadField>
      ) : (
        <Field label="Pitch" error={errors.pitch}>
          <Textarea {...text("pitch")} className={GROWING} />
        </Field>
      )}
      <Field label="Price notes" error={errors.priceNotes}>
        <Textarea {...text("priceNotes")} className={GROWING} />
      </Field>
      <FieldGrid>
        {frozen ? (
          <ReadTags label="Target signals" tags={state.targetSignals} />
        ) : (
          <Field label="Target signals" error={errors.targetSignals} help={TAG_HELP}>
            <TagInput
              maxLength={TAG_MAX_LENGTH}
              tags={state.targetSignals}
              onChange={(targetSignals) => setState((cur) => ({ ...cur, targetSignals }))}
            />
          </Field>
        )}
        {frozen ? (
          <ReadTags label="Disqualifiers" tags={state.disqualifiers} />
        ) : (
          <Field label="Disqualifiers" error={errors.disqualifiers} help={TAG_HELP}>
            <TagInput
              maxLength={TAG_MAX_LENGTH}
              tags={state.disqualifiers}
              onChange={(disqualifiers) => setState((cur) => ({ ...cur, disqualifiers }))}
            />
          </Field>
        )}
      </FieldGrid>
      <FieldGrid>
        {existing && <ReadField label="Active">{state.active ? "Yes" : "No"}</ReadField>}
      </FieldGrid>
    </>
  );
}

/** The form that creates an unactivated service, prefilled from `copyOf` with an empty slug when given. */
export function ServiceForm({
  submitLabel,
  primary,
  cancel,
  onSaved,
  copyOf,
  ...props
}: {
  submitLabel: string;
  primary?: boolean;
  cancel: ReactNode;
  onSaved: () => Promise<unknown>;
  copyOf?: ServiceView;
  "aria-label": string;
}) {
  const client = useClient();
  const [state, setState] = useState<FormState>(
    copyOf ? { ...toFormState(copyOf), slug: "", active: false } : EMPTY,
  );
  const problems = useProblems(SERVICE_ERROR_KEYS);

  const save = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    return guarded(
      async () => {
        const parsed = ServiceCreateSchema.safeParse(state);
        if (!parsed.success) return problems.issues(parsed.error.issues);
        const res = await client.services.$post({
          json: parsed.data,
        });
        if (res.status === 409) return problems.fieldError("slug", "Slug is already taken.");
        if (!res.ok) return problems.reply(res, "Could not save the service.");
        problems.clear();
        await onSaved();
      },
      (msg) => problems.reject(msg),
    );
  };

  return (
    <Form {...props} onSubmit={save}>
      <ServiceFields
        state={state}
        setState={setState}
        errors={problems.fields}
        editing
        existing={false}
      />
      <FormErrors lines={problems.lines} attempt={problems.attempt} />
      <FormActions>
        <Button type="submit" variant={primary ? "primary" : undefined}>
          {submitLabel}
        </Button>
        {cancel}
      </FormActions>
    </Form>
  );
}
