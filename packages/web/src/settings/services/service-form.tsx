import { type Service, ServiceSchema } from "@willy/shared";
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
  Textarea,
  TextInput,
} from "../../ui/field";
import { useProblems } from "../../ui/form-problems";
import { Switch } from "../../ui/switch";

interface FormState {
  slug: string;
  name: string;
  pitch: string;
  priceNotes: string;
  targetSignals: string;
  disqualifiers: string;
  priorityWeight: string;
  active: boolean;
}

const EMPTY: FormState = {
  slug: "",
  name: "",
  pitch: "",
  priceNotes: "",
  targetSignals: "",
  disqualifiers: "",
  priorityWeight: "0.5",
  active: true,
};

const ERROR_KEYS = [
  "slug",
  "name",
  "pitch",
  "priceNotes",
  "targetSignals",
  "disqualifiers",
  "priorityWeight",
] as const;

const toLines = (text: string) =>
  text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

function toFormState(s: Service): FormState {
  return {
    slug: s.slug,
    name: s.name,
    pitch: s.pitch,
    priceNotes: s.priceNotes,
    targetSignals: s.targetSignals.join("\n"),
    disqualifiers: s.disqualifiers.join("\n"),
    priorityWeight: String(s.priorityWeight),
    active: s.active,
  };
}

function toCandidate(f: FormState) {
  return {
    ...f,
    targetSignals: toLines(f.targetSignals),
    disqualifiers: toLines(f.disqualifiers),
    priorityWeight: f.priorityWeight.trim() === "" ? Number.NaN : Number(f.priorityWeight),
  };
}

/** The service fields: creates a service, or edits `service` while carrying its latest rules and threshold. */
export function ServiceForm({
  service,
  submitLabel,
  primary,
  cancel,
  onSaved,
  ...props
}: {
  service?: Service;
  submitLabel: string;
  primary?: boolean;
  cancel: ReactNode;
  onSaved: () => Promise<unknown>;
  "aria-label": string;
}) {
  const client = useClient();
  const [state, setState] = useState(() => (service ? toFormState(service) : EMPTY));
  const problems = useProblems(ERROR_KEYS);

  const text = (key: keyof Omit<FormState, "active">) => ({
    value: state[key],
    onChange: (e: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
      setState((cur) => ({ ...cur, [key]: e.target.value })),
  });

  const save = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    return guarded(
      async () => {
        const parsed = ServiceSchema.safeParse({
          ...toCandidate(state),
          ...(service && {
            active: service.active,
            rules: service.rules,
            llmThreshold: service.llmThreshold,
          }),
        });
        if (!parsed.success) return problems.issues(parsed.error.issues);
        const res = service
          ? await client.services[":slug"].$put({
              param: { slug: service.slug },
              json: parsed.data,
            })
          : await client.services.$post({ json: parsed.data });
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
      <FieldGrid>
        <Field label="Slug" error={problems.fields.slug}>
          <TextInput {...text("slug")} readOnly={service !== undefined} />
        </Field>
        <Field label="Name" error={problems.fields.name}>
          <TextInput {...text("name")} />
        </Field>
      </FieldGrid>
      <Field label="Pitch" error={problems.fields.pitch}>
        <Textarea {...text("pitch")} />
      </Field>
      <Field label="Price notes" error={problems.fields.priceNotes}>
        <Textarea {...text("priceNotes")} />
      </Field>
      <Field label="Target signals" error={problems.fields.targetSignals}>
        <Textarea {...text("targetSignals")} placeholder="One per line" />
      </Field>
      <Field label="Disqualifiers" error={problems.fields.disqualifiers}>
        <Textarea {...text("disqualifiers")} placeholder="One per line" />
      </Field>
      <Field label="Priority weight" error={problems.fields.priorityWeight}>
        <NumberInput step="0.1" min="0" max="1" {...text("priorityWeight")} />
      </Field>
      {!service && (
        <Switch
          label="Active"
          checked={state.active}
          onCheckedChange={(active) => setState((cur) => ({ ...cur, active }))}
        />
      )}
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
