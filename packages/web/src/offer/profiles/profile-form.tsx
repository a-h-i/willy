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
  useRef,
  useState,
} from "react";
import { type ChangedSince, editConflict, guarded } from "../../api";
import { useClient } from "../../client-context";
import { ROLE_LABELS } from "../../format";
import { Button } from "../../ui/button";
import { CheckboxGroup } from "../../ui/checkbox-group";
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

/** Adds a customer profile, or edits `profile` in place with Save, Discard and Delete against the stamp it was loaded at; list fields take one entry per line. */
export function ProfileForm({
  profile,
  submitLabel,
  cancel,
  onSaved,
  onDelete,
  onUnsavedChange,
}: {
  profile?: CustomerProfileView;
  submitLabel: string;
  cancel?: ReactNode;
  onSaved: () => Promise<unknown>;
  onDelete?: () => void;
  onUnsavedChange?: (unsaved: boolean) => void;
}) {
  const client = useClient();
  const queryClient = useQueryClient();
  const services = useQuery(servicesQuery(client));
  const [loaded, setLoaded] = useState(profile ? toProfileState(profile) : EMPTY);
  const [stamp, setStamp] = useState(profile?.updatedAt);
  const [state, setState] = useState(loaded);
  const [saved, setSaved] = useState(false);
  const [changed, setChanged] = useState<ChangedSince | null>(null);
  const problems = useProblems(PROFILE_KEYS);
  const root = useRef<HTMLDivElement>(null);
  const focusFirstField = useFocusFirstField(root);
  const unsaved = JSON.stringify(state) !== JSON.stringify(loaded);

  // biome-ignore lint/correctness/useExhaustiveDependencies: follows the profile only while it has no edits
  useEffect(() => {
    if (!profile || unsaved || profile.updatedAt === stamp) return;
    const fresh = toProfileState(profile);
    setLoaded(fresh);
    setState(fresh);
    setStamp(profile.updatedAt);
  }, [profile?.updatedAt]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reports only when `unsaved` changes
  useEffect(() => {
    onUnsavedChange?.(unsaved);
    return () => onUnsavedChange?.(false);
  }, [unsaved]);

  const text =
    (key: Exclude<keyof ProfileFormState, "roleKinds" | "serviceSlugs">) =>
    (e: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
      change({ ...state, [key]: e.target.value });
  const change = (next: ProfileFormState) => {
    setSaved(false);
    setState(next);
  };
  const discard = () => {
    problems.clear();
    setChanged(null);
    setSaved(false);
    setState(loaded);
  };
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
    if (!profile || !stamp) return { kind: "create" as const, fields: parsed.data };
    const patch = { ...editedFields(parsed.data, toCandidate(loaded)), basedOn: stamp };
    return { kind: "edit" as const, id: profile.id, patch };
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
        if (next.kind === "edit") {
          setLoaded(state);
          setStamp(((await res.json()) as CustomerProfileView).updatedAt);
          setSaved(true);
        }
        await queryClient.invalidateQueries({ queryKey: ["services"] });
        await onSaved();
      },
      (msg) => problems.reject(msg),
    );
  };

  const reload = () =>
    guarded(
      async () => {
        if (!profile) return;
        const list = await queryClient.fetchQuery({ ...profilesQuery(client), staleTime: 0 });
        const fresh = list.find((p) => p.id === profile.id);
        if (!fresh) return problems.reject("This profile was deleted.");
        const edited = editedFields(state, loaded);
        setState({ ...toProfileState(fresh), ...edited });
        setLoaded(toProfileState(fresh));
        setStamp(fresh.updatedAt);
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
            onChange={(next) => change({ ...state, roleKinds: next as ContactRole[] })}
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
          onChange={(next) => change({ ...state, serviceSlugs: next })}
          error={problems.fields.serviceSlugs}
        />
        <FormErrors lines={problems.lines} attempt={problems.attempt} />
        {changed && <ChangedSinceNotice changed={changed} onReload={reload} />}
        {profile ? (
          <div className="flex min-h-7 flex-wrap items-center gap-2 border-t border-line pt-4">
            {onDelete && (
              <Button
                size="sm"
                variant="danger"
                aria-label={`Delete ${profile.name}`}
                onClick={onDelete}
              >
                Delete
              </Button>
            )}
            <p role="status" className="m-0 mr-auto text-caption text-ink-muted">
              {saved && !unsaved ? "Saved" : ""}
            </p>
            <Button size="sm" variant="ghost" onClick={discard}>
              Discard
            </Button>
            <Button size="sm" type="submit">
              Save
            </Button>
          </div>
        ) : (
          <FormActions>
            <Button type="submit" variant="primary">
              {submitLabel}
            </Button>
            {cancel}
          </FormActions>
        )}
      </Form>
    </div>
  );
}
