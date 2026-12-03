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
  NumberInput,
  ReadField,
  ReadTags,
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
  priorityWeight: string;
  active: boolean;
}

const EMPTY: FormState = {
  slug: "",
  name: "",
  pitch: "",
  priceNotes: "",
  targetSignals: [],
  disqualifiers: [],
  priorityWeight: "0.5",
  active: false,
};

export const SERVICE_ERROR_KEYS = [
  "slug",
  "name",
  "pitch",
  "priceNotes",
  "targetSignals",
  "disqualifiers",
  "priorityWeight",
] as const;

export function toFormState(s: ServiceView): FormState {
  return {
    slug: s.slug,
    name: s.name,
    pitch: s.pitch,
    priceNotes: s.priceNotes,
    targetSignals: s.targetSignals,
    disqualifiers: s.disqualifiers,
    priorityWeight: String(s.priorityWeight),
    active: s.active,
  };
}

export function toCandidate(f: FormState) {
  return {
    ...f,
    priorityWeight: f.priorityWeight.trim() === "" ? Number.NaN : Number(f.priorityWeight),
  };
}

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
  const text = (key: "slug" | "name" | "pitch" | "priceNotes" | "priorityWeight") => ({
    value: state[key],
    onChange: (e: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
      setState((cur) => ({ ...cur, [key]: e.target.value })),
  });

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
          <ReadField label="Priority weight" mono>
            {state.priorityWeight}
          </ReadField>
          <ReadField label="Active">
            {state.active ? "Yes, new leads are fitted against it" : "No"}
          </ReadField>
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
            <TextInput {...text("name")} />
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
          <Field label="Target signals" error={errors.targetSignals}>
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
          <Field label="Disqualifiers" error={errors.disqualifiers}>
            <TagInput
              maxLength={TAG_MAX_LENGTH}
              tags={state.disqualifiers}
              onChange={(disqualifiers) => setState((cur) => ({ ...cur, disqualifiers }))}
            />
          </Field>
        )}
      </FieldGrid>
      <FieldGrid>
        <Field label="Priority weight" error={errors.priorityWeight}>
          <NumberInput
            step="0.1"
            min="0"
            max="1"
            className="font-mono"
            {...text("priorityWeight")}
          />
        </Field>
        {existing && (
          <ReadField label="Active">
            {state.active ? "Yes, new leads are fitted against it" : "No"}
          </ReadField>
        )}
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
        const parsed = ServiceCreateSchema.safeParse(toCandidate(state));
        if (!parsed.success) return problems.issues(parsed.error.issues);
        const res = await client.services.$post({
          json: copyOf
            ? { ...parsed.data, rules: copyOf.rules, llmThreshold: copyOf.llmThreshold }
            : parsed.data,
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
