import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type ContactRole,
  ContactRoleSchema,
  CustomerProfileFieldsSchema,
  type CustomerProfileView,
  countryCode,
} from "@willy/shared";
import {
  type ChangeEvent,
  type ReactNode,
  type SubmitEvent,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { type ChangedSince, editConflict, guarded } from "../../api";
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
import { ChangedSinceNotice, editedFields, servicesQuery } from "../services/changed-since";
import { useFocusFirstField } from "../services/edit-bar";
import { profilesQuery } from "./profiles-query";

/** The form's fields: list fields as one entry per line. */
export interface ProfileFormState {
  name: string;
  sizeMin: string;
  sizeMax: string;
  regions: string;
  stages: string;
  industries: string;
  roleKinds: ContactRole[];
  titles: string;
  pains: string;
  triggers: string;
  serviceSlugs: string[];
}

const EMPTY: ProfileFormState = {
  name: "",
  sizeMin: "",
  sizeMax: "",
  regions: "",
  stages: "",
  industries: "",
  roleKinds: [],
  titles: "",
  pains: "",
  triggers: "",
  serviceSlugs: [],
};

const PROFILE_KEYS = [
  "name",
  "sizeMin",
  "sizeMax",
  "regions",
  "stages",
  "industries",
  "roleKinds",
  "titles",
  "pains",
  "triggers",
  "serviceSlugs",
] as const;

const ROLE_LABELS: Record<ContactRole, string> = {
  founder: "Founder",
  executive: "Executive",
  technical: "Technical",
  sales: "Sales",
  product: "Product",
  other: "Other",
};

const toLines = (items: string[]) => items.join("\n");
const fromLines = (text: string) =>
  text
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
const sizeOf = (text: string) => (text.trim() === "" ? null : Number(text));

export function toProfileState(p: CustomerProfileView): ProfileFormState {
  return {
    name: p.name,
    sizeMin: p.sizeMin === null ? "" : String(p.sizeMin),
    sizeMax: p.sizeMax === null ? "" : String(p.sizeMax),
    regions: toLines(p.regions),
    stages: toLines(p.stages),
    industries: toLines(p.industries),
    roleKinds: p.roleKinds,
    titles: toLines(p.titles),
    pains: toLines(p.pains),
    triggers: toLines(p.triggers),
    serviceSlugs: p.services.map((s) => s.slug),
  };
}

function toCandidate(f: ProfileFormState) {
  return {
    name: f.name,
    sizeMin: sizeOf(f.sizeMin),
    sizeMax: sizeOf(f.sizeMax),
    regions: fromLines(f.regions).map((r) => countryCode(r) ?? r),
    stages: fromLines(f.stages),
    industries: fromLines(f.industries),
    roleKinds: f.roleKinds,
    titles: fromLines(f.titles),
    pains: fromLines(f.pains),
    triggers: fromLines(f.triggers),
    serviceSlugs: f.serviceSlugs,
  };
}

/** A group of checkboxes with a legend and an error under it. */
function CheckboxGroup({
  legend,
  options,
  selected,
  onChange,
  error,
}: {
  legend: string;
  options: { value: string; label: ReactNode }[];
  selected: string[];
  onChange: (next: string[]) => void;
  error?: string;
}) {
  const errorId = useId();
  const row = "flex items-center gap-3 rounded-md px-2 py-1.5 hover:bg-raised";
  return (
    <fieldset
      className="m-0 flex flex-col gap-1 border-0 p-0"
      aria-describedby={error ? errorId : undefined}
    >
      <legend className="mb-1 text-label text-ink">{legend}</legend>
      {options.map((o) => (
        <label key={o.value} className={row}>
          <input
            type="checkbox"
            className="size-4 accent-[var(--accent)]"
            checked={selected.includes(o.value)}
            onChange={(e) =>
              onChange(
                e.target.checked ? [...selected, o.value] : selected.filter((v) => v !== o.value),
              )
            }
          />
          {o.label}
        </label>
      ))}
      {error && (
        <p id={errorId} className="m-0 text-caption text-danger-text">
          {error}
        </p>
      )}
    </fieldset>
  );
}

/** Adds a customer profile, or edits `profile` against the stamp it was loaded at; list fields take one entry per line. */
export function ProfileForm({
  profile,
  submitLabel,
  cancel,
  onSaved,
  onUnsavedChange,
}: {
  profile?: CustomerProfileView;
  submitLabel: string;
  cancel?: ReactNode;
  onSaved: () => Promise<unknown>;
  onUnsavedChange?: (unsaved: boolean) => void;
}) {
  const client = useClient();
  const queryClient = useQueryClient();
  const services = useQuery(servicesQuery(client));
  const [from, setFrom] = useState(profile);
  const [state, setState] = useState(profile ? toProfileState(profile) : EMPTY);
  const [changed, setChanged] = useState<ChangedSince | null>(null);
  const problems = useProblems(PROFILE_KEYS);
  const root = useRef<HTMLDivElement>(null);
  const focusFirstField = useFocusFirstField(root);
  const unsaved = JSON.stringify(state) !== JSON.stringify(from ? toProfileState(from) : EMPTY);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reports only when `unsaved` changes
  useEffect(() => {
    onUnsavedChange?.(unsaved);
    return () => onUnsavedChange?.(false);
  }, [unsaved]);

  const text =
    (key: Exclude<keyof ProfileFormState, "roleKinds" | "serviceSlugs">) =>
    (e: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
      setState({ ...state, [key]: e.target.value });
  const bind = (key: Exclude<keyof ProfileFormState, "roleKinds" | "serviceSlugs">) => ({
    value: state[key],
    onChange: text(key),
  });

  /** The request body: every field for a new profile, else only the changed ones with `basedOn`. */
  function body() {
    const parsed = CustomerProfileFieldsSchema.safeParse(toCandidate(state));
    if (!parsed.success) {
      problems.issues(parsed.error.issues);
      return null;
    }
    if (!from) return { kind: "create" as const, fields: parsed.data };
    const loaded = toCandidate(toProfileState(from));
    const patch = { ...editedFields(parsed.data, loaded), basedOn: from.updatedAt };
    return { kind: "edit" as const, id: from.id, patch };
  }

  const save = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    return guarded(
      async () => {
        const next = body();
        if (!next) return;
        const res =
          next.kind === "edit"
            ? await client.offer.profiles[":id"].$patch({
                param: { id: next.id },
                json: next.patch,
              })
            : await client.offer.profiles.$post({ json: next.fields });
        const conflict = await editConflict(res);
        if (conflict && "changedSince" in conflict) {
          problems.clear();
          return setChanged(conflict.changedSince);
        }
        if (res.status === 409) return problems.fieldError("name", "Name is already taken.");
        if (!res.ok) return problems.reply(res, "Could not save the profile.");
        problems.clear();
        setChanged(null);
        await queryClient.invalidateQueries({ queryKey: ["services"] });
        await onSaved();
      },
      (msg) => problems.reject(msg),
    );
  };

  const reload = () =>
    guarded(
      async () => {
        if (!from) return;
        const list = await queryClient.fetchQuery({ ...profilesQuery(client), staleTime: 0 });
        const fresh = list.find((p) => p.id === from.id);
        if (!fresh) return problems.reject("This profile was deleted.");
        const edited = editedFields(state, toProfileState(from));
        setState({ ...toProfileState(fresh), ...edited });
        setFrom(fresh);
        setChanged(null);
        focusFirstField();
      },
      (msg) => problems.reject(msg),
    );

  return (
    <div ref={root}>
      <Form wide aria-label={profile ? `Edit ${profile.name}` : submitLabel} onSubmit={save}>
        <Field label="Name" error={problems.fields.name}>
          <TextInput {...bind("name")} />
        </Field>
        <h3 className="m-0 text-heading">Company</h3>
        <FieldGrid>
          <Field label="Minimum size" error={problems.fields.sizeMin}>
            <NumberInput {...bind("sizeMin")} />
          </Field>
          <Field label="Maximum size" error={problems.fields.sizeMax}>
            <NumberInput {...bind("sizeMax")} />
          </Field>
          <Field
            label="Regions"
            help="Countries or their codes, one per line"
            error={problems.fields.regions}
          >
            <Textarea {...bind("regions")} />
          </Field>
          <Field label="Stages" help="One per line" error={problems.fields.stages}>
            <Textarea {...bind("stages")} />
          </Field>
          <Field label="Industries" help="One per line" error={problems.fields.industries}>
            <Textarea {...bind("industries")} />
          </Field>
        </FieldGrid>
        <h3 className="m-0 text-heading">People</h3>
        <FieldGrid>
          <CheckboxGroup
            legend="Roles to contact"
            options={ContactRoleSchema.options.map((r) => ({ value: r, label: ROLE_LABELS[r] }))}
            selected={state.roleKinds}
            onChange={(next) => setState({ ...state, roleKinds: next as ContactRole[] })}
            error={problems.fields.roleKinds}
          />
          <Field label="Titles" help="One per line" error={problems.fields.titles}>
            <Textarea {...bind("titles")} />
          </Field>
          <Field label="Pains" help="One per line" error={problems.fields.pains}>
            <Textarea {...bind("pains")} />
          </Field>
          <Field label="Triggers" help="One per line" error={problems.fields.triggers}>
            <Textarea {...bind("triggers")} />
          </Field>
        </FieldGrid>
        <CheckboxGroup
          legend="Services"
          options={(services.data ?? []).map((s) => ({ value: s.slug, label: s.name }))}
          selected={state.serviceSlugs}
          onChange={(next) => setState({ ...state, serviceSlugs: next })}
          error={problems.fields.serviceSlugs}
        />
        <FormErrors lines={problems.lines} attempt={problems.attempt} />
        {changed && <ChangedSinceNotice changed={changed} onReload={reload} />}
        <FormActions>
          <Button type="submit" variant="primary">
            {submitLabel}
          </Button>
          {cancel}
        </FormActions>
      </Form>
    </div>
  );
}
