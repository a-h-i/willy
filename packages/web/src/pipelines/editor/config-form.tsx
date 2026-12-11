import type { ConfigField } from "@willy/shared/nodes";
import {
  Field,
  FieldGrid,
  NumberInput,
  Select,
  TAG_HELP,
  TagInput,
  Textarea,
  TextInput,
} from "../../ui/field";
import { Switch } from "../../ui/switch";
import {
  ConnectorsField,
  type FormContext,
  JsonField,
  OutputsField,
  ServiceField,
  ToolField,
  ToolInputField,
  type WidgetProps,
} from "./config-widgets";

const LONG_TEXT = 200;

const CEL_HELP: Record<string, string> = {
  cel: "A CEL expression.",
  condition: "A CEL condition over view, results, entity, trigger, seenAt and now.",
  template: "Text with {{ CEL }} expressions.",
};

/** "everyMinutes" as "Every minutes". */
function humanize(name: string) {
  const spaced = name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]/g, " ");
  return spaced.charAt(0).toUpperCase() + spaced.slice(1).toLowerCase();
}

const typeOf = (schema: ConfigField) => (Array.isArray(schema.type) ? schema.type[0] : schema.type);

type Record_ = Record<string, unknown>;

/** The fields of an object schema, each editing its own key of `value`. */
export function ConfigFields({
  schema,
  value,
  onChange,
  path,
  ctx,
}: {
  schema: ConfigField;
  value: Record_;
  onChange: (value: Record_) => void;
  path: string[];
  ctx: FormContext;
}) {
  const set = (key: string) => (next: unknown) => {
    const { [key]: _, ...rest } = value;
    onChange(next === undefined ? rest : { ...rest, [key]: next });
  };
  const fields = Object.entries(schema.properties ?? {}).map(([key, field]) => (
    <FieldFor
      key={key}
      name={key}
      schema={field}
      required={schema.required?.includes(key) ?? false}
      value={value[key]}
      onChange={set(key)}
      path={[...path, key]}
      ctx={ctx}
    />
  ));
  if (fields.length === 0) {
    return path.length === 0 ? (
      <p className="m-0 text-caption text-ink-muted">This node has no settings.</p>
    ) : null;
  }
  return path.length === 0 ? fields : <FieldGrid>{fields}</FieldGrid>;
}

function FieldFor({
  name,
  schema,
  ...rest
}: { name: string; schema: ConfigField } & Omit<WidgetProps<unknown>, "label">) {
  const props = { label: humanize(name), ...rest };
  switch (schema.editor) {
    case "cel":
    case "condition":
    case "template":
      return <CelField {...(props as WidgetProps<string>)} help={CEL_HELP[schema.editor]} />;
    case "connectors":
      return (
        <ConnectorsField
          {...(props as WidgetProps<string[]>)}
          label="Models, in order of preference"
        />
      );
    case "tool":
      return <ToolField {...(props as WidgetProps<string>)} />;
    case "toolInput":
      return <ToolInputField {...(props as WidgetProps<Record<string, string>>)} />;
    case "service":
      return <ServiceField {...(props as WidgetProps<string>)} />;
    case "outputs":
      return <OutputsField {...(props as WidgetProps<{ pipelineId: string; nodeId: string }[]>)} />;
  }
  return <PlainField schema={schema} {...props} />;
}

function CelField({
  label,
  path,
  value,
  onChange,
  ctx,
  required,
  help,
}: WidgetProps<string> & { help?: string | undefined }) {
  return (
    <Field label={label} help={help} error={ctx.problemOn(path.join("."))}>
      <Textarea
        mono
        value={value ?? ""}
        onChange={(e) => onChange(e.target.value === "" && !required ? undefined : e.target.value)}
      />
    </Field>
  );
}

function PlainField({ schema, ...props }: { schema: ConfigField } & WidgetProps<unknown>) {
  const { label, path, value, onChange, ctx, required } = props;
  const error = ctx.problemOn(path.join("."));
  const type = typeOf(schema);
  if (schema.enum) {
    return (
      <Field label={label} error={error}>
        <Select value={String(value ?? "")} onChange={(e) => onChange(e.target.value || undefined)}>
          {!required && <option value="">Not set</option>}
          {schema.enum.map((option) => (
            <option key={String(option)} value={String(option)}>
              {String(option)}
            </option>
          ))}
        </Select>
      </Field>
    );
  }
  if (type === "string") {
    const text = typeof value === "string" ? value : "";
    const change = (next: string) => onChange(next === "" && !required ? undefined : next);
    const Control = (schema.maxLength ?? 0) > LONG_TEXT ? Textarea : TextInput;
    return (
      <Field label={label} error={error}>
        <Control value={text} onChange={(e) => change(e.target.value)} />
      </Field>
    );
  }
  if (type === "integer" || type === "number") {
    return (
      <Field label={label} error={error}>
        <NumberInput
          value={typeof value === "number" ? Math.round(value * 10_000) / 10_000 : ""}
          placeholder={schema.default === undefined ? undefined : String(schema.default)}
          min={schema.minimum}
          max={schema.maximum}
          step={type === "integer" ? 1 : "any"}
          onChange={(e) => onChange(e.target.value === "" ? undefined : Number(e.target.value))}
        />
      </Field>
    );
  }
  if (type === "boolean") {
    return (
      <div className="flex flex-col gap-2">
        <Switch label={label} checked={value === true} onCheckedChange={onChange} />
        {error && <p className="m-0 text-caption text-danger-text">{error}</p>}
      </div>
    );
  }
  if (type === "array" && typeOf(schema.items ?? {}) === "string") {
    return (
      <Field label={label} error={error} help={TAG_HELP}>
        <TagInput
          tags={Array.isArray(value) ? (value as string[]) : []}
          onChange={(tags) => onChange(tags)}
        />
      </Field>
    );
  }
  if (type === "object" && schema.properties) {
    const nested = (typeof value === "object" && value !== null ? value : {}) as Record_;
    return (
      <fieldset className="col-span-full m-0 flex flex-col gap-3 border-0 p-0">
        <legend className="pb-2 text-label">{label}</legend>
        <ConfigFields
          schema={schema}
          value={nested}
          path={path}
          ctx={ctx}
          onChange={(next) => onChange(Object.keys(next).length > 0 ? next : undefined)}
        />
      </fieldset>
    );
  }
  return <JsonField {...props} />;
}
