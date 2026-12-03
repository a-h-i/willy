import { TenderRoleSchema, type TenderSelection } from "@willy/shared";
import type { ChangeEvent } from "react";
import { Field, FieldGrid, TextInput } from "../../ui/field";

export type TenderKind = "ted" | "uk_fts" | "uk_cf";

const LANGUAGES = ["en", "ro", "el"] as const;
type Language = (typeof LANGUAGES)[number];

export interface TenderState {
  countries: string;
  roles: string[];
  cpv: string;
  keywords: Record<Language, string>;
}

export const TENDER_ERROR_KEYS = [
  "config.countries",
  "config.roles",
  "config.cpv",
  ...LANGUAGES.map((l) => `config.keywords.${l}`),
] as const;

const ROLE_LABELS: Record<string, string> = { buyer: "Buyer", winner: "Winner" };

const ATTRIBUTION: Record<TenderKind, string> = {
  ted: "Notices from TED, reused under Commission Decision 2011/833/EU.",
  uk_fts: "Contains public sector information licensed under the Open Government Licence v3.0.",
  uk_cf: "Contains public sector information licensed under the Open Government Licence v3.0.",
};

const toCsv = (items: string[]) => items.join(", ");
const fromCsv = (text: string) =>
  text
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

export function toTenderState(config: TenderSelection & { countries?: string[] }): TenderState {
  return {
    countries: toCsv(config.countries ?? []),
    roles: config.roles,
    cpv: toCsv(config.cpv),
    keywords: {
      en: toCsv(config.keywords.en ?? []),
      ro: toCsv(config.keywords.ro ?? []),
      el: toCsv(config.keywords.el ?? []),
    },
  };
}

/** The config the kind's schema validates; only TED carries countries. */
export function tenderCandidate(kind: TenderKind, s: TenderState) {
  const keywords: Record<string, string[]> = {};
  for (const l of LANGUAGES) {
    const list = fromCsv(s.keywords[l]);
    if (list.length > 0) keywords[l] = list;
  }
  const selection = { roles: s.roles, cpv: fromCsv(s.cpv), keywords };
  return kind === "ted"
    ? { ...selection, countries: fromCsv(s.countries.toUpperCase()) }
    : selection;
}

/** The tender-selection fields of a TED, FTS or Contracts Finder source, with its attribution line. */
export function TenderFields({
  kind,
  value,
  onChange,
  errors,
}: {
  kind: TenderKind;
  value: TenderState;
  onChange: (next: TenderState) => void;
  errors: Record<string, string>;
}) {
  const text = (key: "countries" | "cpv") => ({
    value: value[key],
    onChange: (e: ChangeEvent<HTMLInputElement>) => onChange({ ...value, [key]: e.target.value }),
  });
  const toggle = (role: string, on: boolean) =>
    onChange({
      ...value,
      roles: TenderRoleSchema.options.filter((r) => (r === role ? on : value.roles.includes(r))),
    });
  const rolesError = errors["config.roles"];
  return (
    <>
      <FieldGrid>
        {kind === "ted" && (
          <Field label="Countries" error={errors["config.countries"]}>
            <TextInput {...text("countries")} placeholder="Comma-separated, e.g. RO, GR" />
          </Field>
        )}
        <Field label="CPV codes" error={errors["config.cpv"]}>
          <TextInput {...text("cpv")} placeholder="Comma-separated, 8 digits" />
        </Field>
        {LANGUAGES.map((l) => (
          <Field key={l} label={`Keywords (${l})`} error={errors[`config.keywords.${l}`]}>
            <TextInput
              value={value.keywords[l]}
              onChange={(e) =>
                onChange({ ...value, keywords: { ...value.keywords, [l]: e.target.value } })
              }
              placeholder="Comma-separated"
            />
          </Field>
        ))}
      </FieldGrid>
      <fieldset
        className="m-0 flex flex-col gap-1 border-0 p-0"
        aria-describedby={rolesError ? "tender-roles-error" : undefined}
      >
        <legend className="mb-1 text-label text-ink">Roles</legend>
        {TenderRoleSchema.options.map((role) => (
          <label
            key={role}
            className="flex items-center gap-3 rounded-md px-2 py-1.5 hover:bg-raised"
          >
            <input
              type="checkbox"
              className="size-4 accent-[var(--accent)]"
              checked={value.roles.includes(role)}
              onChange={(e) => toggle(role, e.target.checked)}
            />
            {ROLE_LABELS[role]}
          </label>
        ))}
        {rolesError && (
          <p id="tender-roles-error" className="m-0 text-caption text-danger-text">
            {rolesError}
          </p>
        )}
      </fieldset>
      <p className="m-0 text-caption text-ink-muted">{ATTRIBUTION[kind]}</p>
    </>
  );
}
