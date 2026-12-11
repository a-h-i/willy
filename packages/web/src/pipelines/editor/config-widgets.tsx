import { useQuery } from "@tanstack/react-query";
import type { OfferedCapability } from "@willy/shared";
import { NODE_TYPES } from "@willy/shared/nodes";
import { ArrowDown, ArrowUp, Trash2 } from "lucide-react";
import { type ReactNode, useState } from "react";
import { useClient } from "../../client-context";
import { servicesQuery } from "../../offer/services/changed-since";
import { Button } from "../../ui/button";
import { Field, Select, Textarea, TextInput } from "../../ui/field";
import { usePipeline, usePipelines } from "../use-runs";

/** What the widgets read besides their own value: the node's config, what workers offer and the issues. */
export interface FormContext {
  config: Record<string, unknown>;
  offers: OfferedCapability[];
  problemOn: (field: string) => string | undefined;
  unparsedText: (field: string) => string | undefined;
  setUnparsed: (field: string, text: string | null) => void;
}

export interface WidgetProps<V> {
  label: string;
  path: string[];
  value: V | undefined;
  onChange: (value: V | undefined) => void;
  ctx: FormContext;
  required: boolean;
}

const errorOf = (ctx: FormContext, path: string[]) => ctx.problemOn(path.join("."));

/** A select of `options` that keeps a value no option names, so an old choice stays visible. */
function Choice({
  label,
  placeholder,
  value,
  options,
  onChange,
  error,
  help,
  ariaLabel,
}: {
  label: string;
  placeholder: string;
  value: string | undefined;
  options: { value: string; label: string }[];
  onChange: (value: string) => void;
  error?: ReactNode;
  help?: ReactNode;
  ariaLabel?: string;
}) {
  const known = options.some((o) => o.value === value);
  return (
    <Field label={label} error={error} help={help}>
      <Select aria-label={ariaLabel} value={value ?? ""} onChange={(e) => onChange(e.target.value)}>
        <option value="" disabled>
          {placeholder}
        </option>
        {!known && value && <option value={value}>{value}</option>}
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </Select>
    </Field>
  );
}

/** A tool a worker offers, chosen from a select. */
export function ToolField({ label, path, value, onChange, ctx }: WidgetProps<string>) {
  const names = [...new Set(ctx.offers.flatMap((o) => (o.tool ? [o.tool.name] : [])))];
  return (
    <Choice
      label={label}
      placeholder="Choose a tool…"
      value={value}
      options={names.map((n) => ({ value: n, label: n }))}
      onChange={onChange}
      error={errorOf(ctx, path)}
    />
  );
}

/** A service, chosen from the services. */
export function ServiceField({ label, path, value, onChange, ctx, required }: WidgetProps<string>) {
  const client = useClient();
  const services = useQuery(servicesQuery(client));
  return (
    <Field label={label} error={errorOf(ctx, path)}>
      <Select value={value ?? ""} onChange={(e) => onChange(e.target.value || undefined)}>
        <option value="" disabled={required}>
          {required ? "Choose a service…" : "Not set"}
        </option>
        {value && !services.data?.some((s) => s.slug === value) && (
          <option value={value}>{value}</option>
        )}
        {services.data?.map((s) => (
          <option key={s.slug} value={s.slug}>
            {s.name}
          </option>
        ))}
      </Select>
    </Field>
  );
}

/** The models of a node, in the order they are tried, added from the models workers offer. */
export function ConnectorsField({ label, path, value, onChange, ctx }: WidgetProps<string[]>) {
  const chosen = value ?? [];
  const models = ctx.offers.filter((o) => o.kind === "connector" && !chosen.includes(o.capability));
  const move = (from: number, to: number) => {
    const next = [...chosen];
    const [item] = next.splice(from, 1);
    if (item !== undefined) next.splice(to, 0, item);
    onChange(next);
  };
  return (
    <Field label={label} help="The first one a worker offers runs it." error={errorOf(ctx, path)}>
      <ol className="m-0 flex list-none flex-col gap-2 p-0">
        {chosen.map((c, i) => (
          <li key={c} className="flex items-center gap-2 rounded-sm bg-sunken px-3 py-1.5">
            <span className="w-4 text-caption text-ink-faint">{i + 1}</span>
            <span className="min-w-0 flex-1 truncate font-mono text-caption">{c}</span>
            <Button
              size="icon"
              variant="ghost"
              aria-label={`Move ${c} up`}
              disabled={i === 0}
              onClick={() => move(i, i - 1)}
            >
              <ArrowUp aria-hidden size={14} />
            </Button>
            <Button
              size="icon"
              variant="ghost"
              aria-label={`Move ${c} down`}
              disabled={i === chosen.length - 1}
              onClick={() => move(i, i + 1)}
            >
              <ArrowDown aria-hidden size={14} />
            </Button>
            <Button
              size="icon"
              variant="ghost"
              aria-label={`Remove ${c}`}
              onClick={() => onChange(chosen.filter((x) => x !== c))}
            >
              <Trash2 aria-hidden size={14} />
            </Button>
          </li>
        ))}
      </ol>
      <Select
        aria-label="Add a model"
        value=""
        onChange={(e) => e.target.value && onChange([...chosen, e.target.value])}
      >
        <option value="" disabled>
          Add a model…
        </option>
        {models.map((m) => (
          <option key={m.capability} value={m.capability}>
            {m.capability}
          </option>
        ))}
      </Select>
    </Field>
  );
}

/** The tool's inputs: one CEL field per property of the chosen tool's input schema, or JSON when no worker offers it. */
export function ToolInputField({
  path,
  value,
  onChange,
  ctx,
}: WidgetProps<Record<string, string>>) {
  const declared = ctx.offers.find((o) => o.tool?.name === ctx.config.tool)?.tool;
  const properties = (declared?.inputSchema as { properties?: Record<string, unknown> } | undefined)
    ?.properties;
  const required = (declared?.inputSchema as { required?: string[] } | undefined)?.required ?? [];
  const input = value ?? {};
  if (!properties) {
    return (
      <JsonField
        label="Input"
        path={path}
        value={value}
        onChange={onChange as (value: unknown) => void}
        ctx={ctx}
        required
        help={
          declared ? undefined : "No worker offers this tool, so its inputs are edited as JSON."
        }
      />
    );
  }
  const keys = [...new Set([...Object.keys(properties), ...Object.keys(input)])];
  const set = (key: string, text: string) => {
    const { [key]: _, ...rest } = input;
    onChange(text === "" ? rest : { ...rest, [key]: text });
  };
  return (
    <>
      {keys.map((key) => (
        <Field
          key={key}
          label={key}
          help={
            required.includes(key) ? "A CEL expression; the tool requires it." : "A CEL expression."
          }
          error={errorOf(ctx, [...path, key])}
        >
          <TextInput
            className="font-mono"
            value={input[key] ?? ""}
            onChange={(e) => set(key, e.target.value)}
          />
        </Field>
      ))}
    </>
  );
}

const EMITTING = new Set(["source", "manual", "intake", "output"]);

type Output = { pipelineId: string; nodeId: string };

function OutputRow({
  output,
  index,
  onChange,
  onRemove,
  error,
}: {
  output: Output;
  index: number;
  onChange: (output: Output) => void;
  onRemove: () => void;
  error?: string | undefined;
}) {
  const pipelines = usePipelines();
  const pipeline = usePipeline(output.pipelineId);
  const nodes = (pipeline.data?.doc.nodes ?? []).filter((n) => EMITTING.has(n.type));
  return (
    <li className="flex flex-col gap-2 rounded-sm bg-sunken px-3 py-2">
      <div className="flex items-center justify-between gap-2">
        <Select
          aria-label={`Pipeline of output ${index + 1}`}
          value={output.pipelineId}
          onChange={(e) => onChange({ pipelineId: e.target.value, nodeId: "" })}
        >
          {!pipelines.data?.some((p) => p.id === output.pipelineId) && (
            <option value={output.pipelineId}>{output.pipelineId}</option>
          )}
          {pipelines.data?.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </Select>
        <Button
          size="sm"
          variant="ghost"
          aria-label={`Remove output ${index + 1}`}
          onClick={onRemove}
        >
          Remove
        </Button>
      </div>
      <Select
        aria-label={`Node of output ${index + 1}`}
        value={output.nodeId}
        onChange={(e) => onChange({ ...output, nodeId: e.target.value })}
      >
        <option value="" disabled>
          Choose a node…
        </option>
        {output.nodeId && !nodes.some((n) => n.id === output.nodeId) && (
          <option value={output.nodeId}>{output.nodeId}</option>
        )}
        {nodes.map((n) => (
          <option key={n.id} value={n.id}>
            {`${n.id} · ${NODE_TYPES.get(n.type)?.label ?? n.type}`}
          </option>
        ))}
      </Select>
      {error && (
        <p className="m-0 text-caption text-danger-text">
          {output.nodeId === "" ? "Choose a node" : error}
        </p>
      )}
    </li>
  );
}

/** The pipeline nodes a subscribe node starts from: a pipeline and one of its nodes each. */
export function OutputsField({ label, path, value, onChange, ctx }: WidgetProps<Output[]>) {
  const pipelines = usePipelines();
  const outputs = value ?? [];
  return (
    <Field label={label}>
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        {outputs.map((output, i) => (
          <OutputRow
            // biome-ignore lint/suspicious/noArrayIndexKey: an output has no identity but its place
            key={i}
            output={output}
            index={i}
            error={errorOf(ctx, [...path, String(i)])}
            onChange={(next) => onChange(outputs.map((o, j) => (j === i ? next : o)))}
            onRemove={() => onChange(outputs.filter((_, j) => j !== i))}
          />
        ))}
      </ul>
      <Select
        aria-label="Add an output"
        value=""
        onChange={(e) =>
          e.target.value && onChange([...outputs, { pipelineId: e.target.value, nodeId: "" }])
        }
      >
        <option value="" disabled>
          Add a pipeline's output…
        </option>
        {pipelines.data?.map((p) => (
          <option key={p.id} value={p.id}>
            {p.name}
          </option>
        ))}
      </Select>
      {outputs.length === 0 && errorOf(ctx, path) && (
        <p className="m-0 text-caption text-danger-text">{errorOf(ctx, path)}</p>
      )}
    </Field>
  );
}

/** A value edited as JSON text, parsed when the field loses focus. */
export function JsonField({
  label,
  path,
  value,
  onChange,
  ctx,
  required,
  help,
}: WidgetProps<unknown> & { help?: ReactNode }) {
  const field = path.join(".");
  const [text, setText] = useState(
    () => ctx.unparsedText(field) ?? (value === undefined ? "" : JSON.stringify(value, null, 2)),
  );
  const commit = () => {
    if (text.trim() === "" && !required) {
      ctx.setUnparsed(field, null);
      return onChange(undefined);
    }
    try {
      onChange(JSON.parse(text));
      ctx.setUnparsed(field, null);
    } catch {
      ctx.setUnparsed(field, text);
    }
  };
  return (
    <Field label={label} help={help} error={errorOf(ctx, path)}>
      <Textarea mono value={text} onChange={(e) => setText(e.target.value)} onBlur={commit} />
    </Field>
  );
}
