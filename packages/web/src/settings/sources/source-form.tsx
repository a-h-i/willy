import { SourceConfigSchemas, type SourceView, UpdateSourceSchema } from "@willy/shared";
import { type ChangeEvent, type SubmitEvent, useState } from "react";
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
  Select,
  TextInput,
} from "../../ui/field";
import { useProblems } from "../../ui/form-problems";
import { type UnsavedReporter, useUnsaved } from "../../ui/unsaved";
import {
  TENDER_ERROR_KEYS,
  TenderFields,
  type TenderState,
  tenderCandidate,
  toTenderState,
} from "./tender-fields";

type Kind = SourceView["kind"];

export interface ListConfigState {
  url: string;
  format: string;
  name: string;
  domain: string;
  country: string;
  tags: string;
  status: string;
  extraColumns: string;
  resolver: string;
}

interface EditState {
  name: string;
  intervalHours: string;
  maxNewPerRun: string;
  weight: string;
  hnMode: string;
  list: ListConfigState;
  tender: TenderState | null;
  maxTeamSize: string;
  regionsInclude: string;
  regionsExclude: string;
  maxAgeDays: string;
  excludeStatuses: string;
}

export const EMPTY_LIST: ListConfigState = {
  url: "",
  format: "markdown",
  name: "",
  domain: "",
  country: "",
  tags: "",
  status: "",
  extraColumns: "",
  resolver: "",
};

const toCsv = (items: string[]) => items.join(", ");
const fromCsv = (text: string) =>
  text
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
const blankToUndefined = (text: string) => (text.trim() === "" ? undefined : text.trim());
const numberOrNull = (text: string) => (text.trim() === "" ? null : Number(text));
const numberOrNaN = (text: string) => (text.trim() === "" ? Number.NaN : Number(text));

export function listConfigCandidate(s: ListConfigState) {
  return {
    url: s.url.trim(),
    format: s.format,
    columns: {
      name: blankToUndefined(s.name),
      domain: blankToUndefined(s.domain),
      country: blankToUndefined(s.country),
      tags: blankToUndefined(s.tags),
      status: blankToUndefined(s.status),
    },
    extraColumns: fromCsv(s.extraColumns),
    resolver: blankToUndefined(s.resolver),
  };
}

export function hours(minutes: number, decimals = 1) {
  const scale = 10 ** decimals;
  return String(Math.round((minutes / 60) * scale) / scale);
}

function toEditState(s: SourceView): EditState {
  const list =
    s.kind === "list"
      ? {
          url: s.config.url,
          format: s.config.format,
          name: s.config.columns.name,
          domain: s.config.columns.domain,
          country: s.config.columns.country ?? "",
          tags: s.config.columns.tags ?? "",
          status: s.config.columns.status ?? "",
          extraColumns: toCsv(s.config.extraColumns),
          resolver: s.config.resolver ?? "",
        }
      : EMPTY_LIST;
  return {
    name: s.name,
    intervalHours: hours(s.intervalMinutes, 4),
    maxNewPerRun: String(s.maxNewPerRun),
    weight: String(s.weight),
    hnMode: s.kind === "hn" ? s.config.mode : "show_hn",
    list,
    tender:
      s.kind === "ted" || s.kind === "uk_fts" || s.kind === "uk_cf"
        ? toTenderState(s.config)
        : null,
    maxTeamSize: s.filters.maxTeamSize === null ? "" : String(s.filters.maxTeamSize),
    regionsInclude: toCsv(s.filters.regionsInclude),
    regionsExclude: toCsv(s.filters.regionsExclude),
    maxAgeDays: s.filters.maxAgeDays === null ? "" : String(s.filters.maxAgeDays),
    excludeStatuses: toCsv(s.filters.excludeStatuses),
  };
}

function configCandidate(kind: Kind, f: EditState) {
  if (kind === "yc") return {};
  if (kind === "hn") return { mode: f.hnMode };
  if ((kind === "ted" || kind === "uk_fts" || kind === "uk_cf") && f.tender) {
    return tenderCandidate(kind, f.tender);
  }
  return listConfigCandidate(f.list);
}

const FILTER_KEYS = [
  "maxTeamSize",
  "regionsInclude",
  "regionsExclude",
  "maxAgeDays",
  "excludeStatuses",
] as const;

const INTERVAL_MESSAGE = "Enter hours from 0.02 to 8760.";

/** Validates the edit form; returns a PUT body of only the changed fields, or the issues. */
function validateEdit(kind: Kind, f: EditState, initial: EditState) {
  const config = SourceConfigSchemas[kind].safeParse(configCandidate(kind, f));
  const body = UpdateSourceSchema.safeParse({
    name: f.name,
    intervalMinutes: Math.round(numberOrNaN(f.intervalHours) * 60),
    maxNewPerRun: numberOrNaN(f.maxNewPerRun),
    weight: numberOrNaN(f.weight),
    config: config.success ? config.data : undefined,
    filters: {
      maxTeamSize: numberOrNull(f.maxTeamSize),
      regionsInclude: fromCsv(f.regionsInclude),
      regionsExclude: fromCsv(f.regionsExclude),
      maxAgeDays: numberOrNull(f.maxAgeDays),
      excludeStatuses: fromCsv(f.excludeStatuses),
    },
  });
  const issues = [
    ...(config.success
      ? []
      : config.error.issues.map((i) => ({ ...i, path: ["config", ...i.path] }))),
    ...(body.success
      ? []
      : body.error.issues.map((i) =>
          i.path[0] === "intervalMinutes" ? { ...i, message: INTERVAL_MESSAGE } : i,
        )),
  ];
  if (issues.length > 0 || !body.success || !config.success) return { issues };

  const changed: Record<string, unknown> = {};
  const all = body.data;
  if (f.name !== initial.name) changed.name = all.name;
  if (f.intervalHours !== initial.intervalHours) changed.intervalMinutes = all.intervalMinutes;
  if (f.maxNewPerRun !== initial.maxNewPerRun) changed.maxNewPerRun = all.maxNewPerRun;
  if (f.weight !== initial.weight) changed.weight = all.weight;
  if (JSON.stringify(configCandidate(kind, f)) !== JSON.stringify(configCandidate(kind, initial))) {
    changed.config = all.config;
  }
  if (FILTER_KEYS.some((k) => f[k] !== initial[k])) changed.filters = all.filters;
  return { body: changed };
}

/** The fields of a list source's config, shared by the add dialog and the edit form. */
export function ListConfigFields({
  value,
  onChange,
  errors,
}: {
  value: ListConfigState;
  onChange: (next: ListConfigState) => void;
  errors: Record<string, string>;
}) {
  const field = (key: keyof ListConfigState) => ({
    value: value[key],
    onChange: (e: ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
      onChange({ ...value, [key]: e.target.value }),
  });
  return (
    <>
      <Field label="URL" error={errors["config.url"]}>
        <TextInput {...field("url")} />
      </Field>
      <FieldGrid>
        <Field label="Format" error={errors["config.format"]}>
          <Select {...field("format")}>
            <option value="markdown">markdown</option>
            <option value="csv">csv</option>
          </Select>
        </Field>
        <Field label="Resolver" error={errors["config.resolver"]}>
          <Select {...field("resolver")}>
            <option value="">none</option>
            <option value="europeanremote">europeanremote</option>
          </Select>
        </Field>
        <Field label="Name column" error={errors["config.columns.name"]}>
          <TextInput {...field("name")} />
        </Field>
        <Field label="Domain column" error={errors["config.columns.domain"]}>
          <TextInput {...field("domain")} />
        </Field>
        <Field label="Country column" error={errors["config.columns.country"]}>
          <TextInput {...field("country")} />
        </Field>
        <Field label="Tags column" error={errors["config.columns.tags"]}>
          <TextInput {...field("tags")} />
        </Field>
        <Field label="Status column" error={errors["config.columns.status"]}>
          <TextInput {...field("status")} />
        </Field>
        <Field label="Extra columns" error={errors["config.extraColumns"]}>
          <TextInput {...field("extraColumns")} placeholder="Comma-separated" />
        </Field>
      </FieldGrid>
    </>
  );
}

/** Issue paths of the list-config fields. */
export const LIST_ERROR_KEYS = [
  "config.url",
  "config.format",
  "config.resolver",
  "config.columns.name",
  "config.columns.domain",
  "config.columns.country",
  "config.columns.tags",
  "config.columns.status",
  "config.extraColumns",
] as const;

const EDIT_ERROR_KEYS = [
  "name",
  "intervalMinutes",
  "maxNewPerRun",
  "weight",
  "config.mode",
  ...LIST_ERROR_KEYS,
  ...TENDER_ERROR_KEYS,
  "filters.maxTeamSize",
  "filters.maxAgeDays",
  "filters.regionsInclude",
  "filters.regionsExclude",
  "filters.excludeStatuses",
] as const;

/** The per-kind edit form of one source; saves only the changed fields. */
export function SourceForm({
  source,
  onClose,
  onSaved,
  onUnsavedChange,
}: {
  source: SourceView;
  onClose: () => void;
  onSaved: () => Promise<unknown>;
  onUnsavedChange?: UnsavedReporter;
}) {
  const client = useClient();
  const [initial] = useState(() => toEditState(source));
  const [state, setState] = useState(initial);
  useUnsaved(state, onUnsavedChange);
  const problems = useProblems(EDIT_ERROR_KEYS);

  const text = (key: keyof Omit<EditState, "list" | "tender">) => ({
    value: state[key],
    onChange: (e: ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
      setState((cur) => ({ ...cur, [key]: e.target.value })),
  });
  const save = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    return guarded(
      async () => {
        const result = validateEdit(source.kind, state, initial);
        if (!result.body) return problems.issues(result.issues);
        if (Object.keys(result.body).length === 0) return problems.reject("No changes");
        const res = await client.sources[":id"].$put({
          param: { id: source.id },
          json: result.body,
        });
        if (res.status === 409) return problems.fieldError("name", "Name is already taken.");
        if (!res.ok) return problems.reply(res, "Could not save the source.");
        await onSaved();
        onClose();
      },
      (msg) => problems.reject(msg),
    );
  };

  return (
    <Form aria-label={`Edit ${source.name}`} onSubmit={save}>
      <Field label="Name" error={problems.fields.name}>
        <TextInput {...text("name")} />
      </Field>
      <FieldGrid>
        <Field label="Interval (hours)" error={problems.fields.intervalMinutes}>
          <NumberInput step="any" {...text("intervalHours")} />
        </Field>
        <Field label="Max new per run" error={problems.fields.maxNewPerRun}>
          <NumberInput {...text("maxNewPerRun")} />
        </Field>
        <Field label="Weight" error={problems.fields.weight}>
          <NumberInput step="0.1" min="0" max="1" {...text("weight")} />
        </Field>
        {source.kind === "hn" && (
          <Field label="Mode" error={problems.fields["config.mode"]}>
            <Select {...text("hnMode")}>
              <option value="show_hn">show_hn</option>
              <option value="who_is_hiring">who_is_hiring</option>
            </Select>
          </Field>
        )}
      </FieldGrid>
      {source.kind === "list" && (
        <ListConfigFields
          value={state.list}
          onChange={(list) => setState((cur) => ({ ...cur, list }))}
          errors={problems.fields}
        />
      )}
      {(source.kind === "ted" || source.kind === "uk_fts" || source.kind === "uk_cf") &&
        state.tender && (
          <TenderFields
            kind={source.kind}
            value={state.tender}
            onChange={(tender) => setState((cur) => ({ ...cur, tender }))}
            errors={problems.fields}
          />
        )}
      <FieldGrid>
        <Field label="Max team size" error={problems.fields["filters.maxTeamSize"]}>
          <NumberInput {...text("maxTeamSize")} placeholder="No limit" />
        </Field>
        <Field label="Max age days" error={problems.fields["filters.maxAgeDays"]}>
          <NumberInput {...text("maxAgeDays")} placeholder="None" />
        </Field>
        <Field label="Regions include" error={problems.fields["filters.regionsInclude"]}>
          <TextInput {...text("regionsInclude")} placeholder="Comma-separated" />
        </Field>
        <Field label="Regions exclude" error={problems.fields["filters.regionsExclude"]}>
          <TextInput {...text("regionsExclude")} placeholder="Comma-separated" />
        </Field>
        <Field label="Excluded statuses" error={problems.fields["filters.excludeStatuses"]}>
          <TextInput {...text("excludeStatuses")} placeholder="Comma-separated" />
        </Field>
      </FieldGrid>
      <FormErrors lines={problems.lines} attempt={problems.attempt} />
      <FormActions>
        <Button type="submit">Save</Button>
        <Button onClick={onClose}>Cancel</Button>
      </FormActions>
    </Form>
  );
}
