import {
  type ContactRole,
  ContactRoleSchema,
  type ContactSave,
  ContactSaveSchema,
  type ContactView,
} from "@willy/shared";
import { type ReactNode, type SubmitEvent, useEffect, useState } from "react";
import { guarded } from "../../api";
import { useClient } from "../../client-context";
import { ROLE_LABELS } from "../../format";
import { Button } from "../../ui/button";
import { CheckboxGroup } from "../../ui/checkbox-group";
import { Field, Form, FormActions, FormErrors, Textarea, TextInput } from "../../ui/field";
import { useProblems } from "../../ui/form-problems";

interface State {
  name: string;
  title: string;
  email: string;
  roleKinds: ContactRole[];
  urls: string;
  knownPersonally: boolean;
}

const KEYS = ["name", "title", "email", "roleKinds", "addUrls", "knownPersonally"] as const;
type Key = (typeof KEYS)[number];

const EMPTY: State = {
  name: "",
  title: "",
  email: "",
  roleKinds: [],
  urls: "",
  knownPersonally: false,
};

const stateOf = (c?: ContactView): State =>
  c
    ? {
        name: c.name,
        title: c.title ?? "",
        email: c.email ?? "",
        roleKinds: c.roleKinds,
        urls: "",
        knownPersonally: c.knownPersonally,
      }
    : EMPTY;

const urlLines = (text: string) =>
  text
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);

const MESSAGES: Record<Key, (text: string, index: number) => string> = {
  name: () => "Enter a name of at most 120 characters.",
  title: () => "Use at most 200 characters.",
  email: () => "Enter a valid email address.",
  roleKinds: () => "Pick at least one role.",
  addUrls: (_, i) => `Line ${i + 1} is not an http(s) URL.`,
  knownPersonally: (m) => m,
};

/** What `ContactSaveSchema` makes of the form, as one message per field. */
function problemsOf(state: State, editing: boolean): Partial<Record<Key, string>> {
  const found: Partial<Record<Key, string>> = {};
  const parsed = ContactSaveSchema.safeParse({
    name: state.name,
    title: state.title.trim() === "" ? null : state.title,
    email: state.email.trim() === "" ? null : state.email.trim(),
    roleKinds: state.roleKinds.length > 0 ? state.roleKinds : undefined,
    addUrls: urlLines(state.urls),
    knownPersonally: state.knownPersonally,
  });
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const key = String(issue.path[0]) as Key;
      if (!KEYS.includes(key) || found[key]) continue;
      found[key] = MESSAGES[key](issue.message, Number(issue.path[1] ?? 0));
    }
  }
  if (editing && state.roleKinds.length === 0) found.roleKinds = "Pick at least one role.";
  if (!editing && urlLines(state.urls).length === 0 && !state.knownPersonally) {
    found.addUrls ??= "Add a URL, or tick I know this person.";
  }
  return found;
}

/** The body of a save: every field for a new contact, else the changed ones. */
function bodyOf(state: State, from: ContactView | undefined): Omit<ContactSave, "contactId"> {
  const next = {
    name: state.name.trim(),
    title: state.title.trim() === "" ? null : state.title.trim(),
    email: state.email.trim() === "" ? null : state.email.trim(),
    roleKinds: state.roleKinds.length > 0 ? state.roleKinds : undefined,
    knownPersonally: state.knownPersonally,
    addUrls: urlLines(state.urls),
  };
  if (!from) {
    return {
      name: next.name,
      ...(next.title !== null && { title: next.title }),
      ...(next.email !== null && { email: next.email }),
      ...(next.roleKinds && { roleKinds: next.roleKinds }),
      ...(next.knownPersonally && { knownPersonally: true }),
      addUrls: next.addUrls,
    };
  }
  const was = stateOf(from);
  return {
    ...(next.name !== from.name && { name: next.name }),
    ...(next.title !== from.title && { title: next.title }),
    ...(next.email !== from.email && { email: next.email }),
    ...(next.roleKinds &&
      was.roleKinds.join() !== next.roleKinds.join() && { roleKinds: next.roleKinds }),
    ...(next.knownPersonally !== from.knownPersonally && { knownPersonally: next.knownPersonally }),
  };
}

/** Adds a contact, or edits `contact`'s own fields; checks the fields against `ContactSaveSchema` as you type. */
export function ContactForm({
  companyId,
  contact,
  cancel,
  onSaved,
  onOpen,
  nameOf,
  onUnsavedChange,
}: {
  companyId: string;
  contact?: ContactView;
  cancel: ReactNode;
  onSaved: (id: string) => Promise<unknown>;
  onOpen: (id: string) => void;
  nameOf: (id: string) => string | undefined;
  onUnsavedChange?: (unsaved: boolean) => void;
}) {
  const client = useClient();
  const [state, setState] = useState(() => stateOf(contact));
  const [touched, setTouched] = useState<ReadonlySet<Key>>(new Set());
  const [attempted, setAttempted] = useState(false);
  const [taken, setTaken] = useState<string | null>(null);
  const problems = useProblems(KEYS);
  const unsaved = JSON.stringify(state) !== JSON.stringify(stateOf(contact));

  // biome-ignore lint/correctness/useExhaustiveDependencies: reports only when `unsaved` changes
  useEffect(() => {
    onUnsavedChange?.(unsaved);
    return () => onUnsavedChange?.(false);
  }, [unsaved]);

  const live = problemsOf(state, contact !== undefined);
  const errorOf = (key: Key) =>
    problems.fields[key] ?? (attempted || touched.has(key) ? live[key] : undefined);
  const set = <K extends keyof State>(key: K, field: Key, value: State[K]) => {
    setState({ ...state, [key]: value });
    setTouched(new Set(touched).add(field));
  };

  const save = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    setAttempted(true);
    setTaken(null);
    if (Object.keys(live).length > 0) return;
    return guarded(
      async () => {
        const body = bodyOf(state, contact);
        const res = contact
          ? await client.contacts[":id"].$patch({ param: { id: contact.id }, json: body })
          : await client.leads[":companyId"].contacts.$post({
              param: { companyId },
              json: { ...body, name: state.name.trim() },
            });
        if (res.ok) {
          const saved = (await res.json()) as { contact: ContactView };
          problems.clear();
          return void (await onSaved(saved.contact.id));
        }
        if (res.status === 409) {
          const conflict = (await res.json()) as { error?: string; contactId?: string };
          if (conflict.error === "contact_name_taken") {
            setTaken(conflict.contactId ?? null);
            return problems.fieldError("name", "A contact with this name already exists.");
          }
          if (conflict.error === "contact_hidden") {
            return problems.fieldError(
              "name",
              "A contact with this name is hidden. Unhide it first.",
            );
          }
          if (conflict.error === "contact_needs_url") {
            return contact
              ? problems.reject("The contact needs a URL, or tick I know this person.")
              : problems.fieldError("addUrls", "Add a URL, or tick I know this person.");
          }
        }
        await problems.reply(res, "Could not save the contact.");
      },
      (msg) => problems.reject(msg),
    );
  };

  return (
    <Form wide aria-label={contact ? `Edit ${contact.name}` : "Add contact"} onSubmit={save}>
      <Field label="Name" error={errorOf("name")}>
        <TextInput value={state.name} onChange={(e) => set("name", "name", e.target.value)} />
      </Field>
      {taken && (
        <div>
          <Button size="sm" variant="pill" onClick={() => onOpen(taken)}>
            Open {nameOf(taken) ?? "that contact"}
          </Button>
        </div>
      )}
      <Field label="Title" error={errorOf("title")}>
        <TextInput value={state.title} onChange={(e) => set("title", "title", e.target.value)} />
      </Field>
      <Field label="Email" error={errorOf("email")}>
        <TextInput
          type="email"
          value={state.email}
          onChange={(e) => set("email", "email", e.target.value)}
        />
      </Field>
      <CheckboxGroup
        legend="Roles"
        options={ContactRoleSchema.options.map((r) => ({ value: r, label: ROLE_LABELS[r] }))}
        selected={state.roleKinds}
        onChange={(next) => set("roleKinds", "roleKinds", next as ContactRole[])}
        error={errorOf("roleKinds")}
      />
      {!contact && (
        <Field label="URLs" help="One per line" error={errorOf("addUrls")}>
          <Textarea value={state.urls} onChange={(e) => set("urls", "addUrls", e.target.value)} />
        </Field>
      )}
      <label className="flex items-center gap-3">
        <input
          type="checkbox"
          className="size-4 accent-[var(--accent)]"
          checked={state.knownPersonally}
          onChange={(e) => set("knownPersonally", "knownPersonally", e.target.checked)}
        />
        I know this person
      </label>
      <FormErrors lines={problems.lines} attempt={problems.attempt} />
      <FormActions>
        <Button type="submit" variant="primary">
          Save contact
        </Button>
        {cancel}
      </FormActions>
    </Form>
  );
}
