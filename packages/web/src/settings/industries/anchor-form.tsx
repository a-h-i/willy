import { useQueryClient } from "@tanstack/react-query";
import { AnchorInputSchema, type IndustryAnchorView } from "@willy/shared";
import { type ReactNode, type SubmitEvent, useEffect, useState } from "react";
import { guarded } from "../../api";
import { useClient } from "../../client-context";
import { Button } from "../../ui/button";
import { Field, Form, FormActions, FormErrors, ReadField, TextInput } from "../../ui/field";
import { useProblems } from "../../ui/form-problems";

const FIELDS = ["label", "description"] as const;
type AnchorField = (typeof FIELDS)[number];

/** Adds an industry anchor, or edits `anchor`; the key is read-only. */
export function AnchorForm({
  anchor,
  submitLabel,
  cancel,
  onSaved,
  onUnsavedChange,
}: {
  anchor?: IndustryAnchorView;
  submitLabel: string;
  cancel?: ReactNode;
  onSaved: () => Promise<unknown>;
  onUnsavedChange?: (unsaved: boolean) => void;
}) {
  const client = useClient();
  const queryClient = useQueryClient();
  const initial = { label: anchor?.label ?? "", description: anchor?.description ?? "" };
  const [state, setState] = useState(initial);
  const [touched, setTouched] = useState<ReadonlySet<AnchorField>>(new Set());
  const problems = useProblems(FIELDS);
  const unsaved = state.label !== initial.label || state.description !== initial.description;

  // biome-ignore lint/correctness/useExhaustiveDependencies: reports only when `unsaved` changes
  useEffect(() => {
    onUnsavedChange?.(unsaved);
    return () => onUnsavedChange?.(false);
  }, [unsaved]);

  const parsed = AnchorInputSchema.safeParse(state);
  const liveErrors: Partial<Record<AnchorField, string>> = {};
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const field = issue.path[0] as AnchorField;
      if (touched.has(field)) liveErrors[field] ??= issue.message;
    }
  }
  const errorOf = (field: AnchorField) => liveErrors[field] ?? problems.fields[field];
  const bind = (field: AnchorField) => ({
    value: state[field],
    onChange: (e: { target: { value: string } }) => {
      setState({ ...state, [field]: e.target.value });
      setTouched(new Set(touched).add(field));
      problems.clear();
    },
  });

  const save = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    return guarded(
      async () => {
        setTouched(new Set(FIELDS));
        if (!parsed.success) return problems.clear();
        const res = anchor
          ? await client.industries[":id"].$put({ param: { id: anchor.id }, json: parsed.data })
          : await client.industries.$post({ json: parsed.data });
        if (res.status === 409) return problems.reject("Could not pick a key; try again.");
        if (!res.ok) return problems.reply(res, "Could not save the industry.");
        problems.clear();
        await queryClient.invalidateQueries({ queryKey: ["industries"] });
        if (!anchor) {
          setState(initial);
          setTouched(new Set());
        }
        await onSaved();
      },
      (msg) => problems.reject(msg),
    );
  };

  return (
    <Form wide aria-label={anchor ? `Edit ${anchor.label}` : submitLabel} onSubmit={save}>
      {anchor && (
        <ReadField label="Key" mono>
          {anchor.key}
        </ReadField>
      )}
      <Field label="Label" error={errorOf("label")}>
        <TextInput {...bind("label")} />
      </Field>
      <Field
        label="Description"
        help="Example phrases for this industry; companies are matched to it by meaning."
        error={errorOf("description")}
      >
        <TextInput {...bind("description")} />
      </Field>
      <FormErrors lines={problems.lines} attempt={problems.attempt} />
      <FormActions>
        <Button type="submit" variant="primary">
          {submitLabel}
        </Button>
        {cancel}
      </FormActions>
    </Form>
  );
}
