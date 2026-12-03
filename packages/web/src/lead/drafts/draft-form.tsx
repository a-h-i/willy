import {
  type ContactRole,
  DRAFT_CHANNELS_MAX_BYTES,
  type DraftSave,
  type DraftView,
  draftChannelsBytes,
} from "@willy/shared";
import { type ReactNode, type SubmitEvent, useEffect, useState } from "react";
import { guarded } from "../../api";
import { useClient } from "../../client-context";
import { Button } from "../../ui/button";
import { Field, Form, FormActions, FormErrors, Select, Textarea, TextInput } from "../../ui/field";
import { useProblems } from "../../ui/form-problems";

const KEYS = [
  "contactId",
  "channels.email.subject",
  "channels.email.body",
  "channels.linkedinNote",
  "channels.linkedinFollowup",
] as const;

interface State {
  contactId: string;
  subject: string;
  body: string;
  note: string;
  followup: string;
}

const stateOf = (contactId: string, channels?: DraftView["channels"]): State => ({
  contactId,
  subject: channels?.email.subject ?? "",
  body: channels?.email.body ?? "",
  note: channels?.linkedinNote ?? "",
  followup: channels?.linkedinFollowup ?? "",
});

const bodyOf = (
  serviceSlug: string,
  roleKind: ContactRole,
  state: State,
): DraftSave & { contactId: string } => ({
  serviceSlug,
  roleKind,
  contactId: state.contactId,
  channels: {
    email: { subject: state.subject, body: state.body },
    linkedinNote: state.note,
    linkedinFollowup: state.followup,
  },
});

const tooLarge = (bytes: number) =>
  `The draft is too large (${bytes} bytes, at most ${DRAFT_CHANNELS_MAX_BYTES}).`;

/** Writes a slot's draft, empty or from `from`; a save is a new version. */
export function DraftForm({
  companyId,
  serviceSlug,
  roleKind,
  from,
  contactId,
  people,
  cancel,
  onSaved,
  onUnsavedChange,
}: {
  companyId: string;
  serviceSlug: string;
  roleKind: ContactRole;
  from?: DraftView;
  contactId: string;
  people: { id: string; name: string }[];
  cancel: ReactNode;
  onSaved: () => Promise<unknown>;
  onUnsavedChange?: (unsaved: boolean) => void;
}) {
  const client = useClient();
  const initial = stateOf(contactId, from?.channels);
  const [state, setState] = useState(initial);
  const problems = useProblems(KEYS);
  const bytes = draftChannelsBytes({
    email: { subject: state.subject, body: state.body },
    linkedinNote: state.note,
    linkedinFollowup: state.followup,
  });
  const unsaved = JSON.stringify(state) !== JSON.stringify(initial);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reports only when `unsaved` changes
  useEffect(() => {
    onUnsavedChange?.(unsaved);
    return () => onUnsavedChange?.(false);
  }, [unsaved]);

  const set = (key: keyof State, value: string) => setState({ ...state, [key]: value });

  const save = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (bytes > DRAFT_CHANNELS_MAX_BYTES) return problems.reject(tooLarge(bytes));
    return guarded(
      async () => {
        const res = await client.leads[":companyId"].drafts.$post({
          param: { companyId },
          json: bodyOf(serviceSlug, roleKind, state),
        });
        if (res.ok) {
          problems.clear();
          return void (await onSaved());
        }
        if (res.status === 413) {
          const { bytes } = (await res.json()) as { bytes: number };
          return problems.reject(tooLarge(bytes));
        }
        if (res.status === 409) {
          const { error } = (await res.json()) as { error?: string };
          return problems.fieldError(
            "contactId",
            error === "no_contact"
              ? "Pick an addressee."
              : "That person is not one of this lead's contacts.",
          );
        }
        if (res.status === 404) return problems.reject("The lead or the service no longer exists.");
        await problems.reply(res, "Could not save the draft.");
      },
      (msg) => problems.reject(msg),
    );
  };

  const options = people.some((p) => p.id === contactId)
    ? people
    : [...people, { id: contactId, name: from?.contact.name ?? "Former addressee" }];

  return (
    <Form wide aria-label="Draft" onSubmit={save}>
      <Field label="Addressee" error={problems.fields.contactId}>
        <Select value={state.contactId} onChange={(e) => set("contactId", e.target.value)}>
          {options.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </Select>
      </Field>
      <Field label="Email subject" error={problems.fields["channels.email.subject"]}>
        <TextInput value={state.subject} onChange={(e) => set("subject", e.target.value)} />
      </Field>
      <Field
        label="Email body"
        help={`${state.body.length} characters`}
        error={problems.fields["channels.email.body"]}
      >
        <Textarea value={state.body} onChange={(e) => set("body", e.target.value)} />
      </Field>
      <Field
        label="LinkedIn note"
        help={`${state.note.length} characters`}
        error={problems.fields["channels.linkedinNote"]}
      >
        <Textarea value={state.note} onChange={(e) => set("note", e.target.value)} />
      </Field>
      <Field
        label="LinkedIn follow-up"
        help={`${state.followup.length} characters`}
        error={problems.fields["channels.linkedinFollowup"]}
      >
        <Textarea value={state.followup} onChange={(e) => set("followup", e.target.value)} />
      </Field>
      <FormErrors
        lines={bytes > DRAFT_CHANNELS_MAX_BYTES ? [tooLarge(bytes)] : problems.lines}
        attempt={problems.attempt}
      />
      <FormActions>
        <Button type="submit" variant="primary">
          Save draft
        </Button>
        {cancel}
      </FormActions>
    </Form>
  );
}
