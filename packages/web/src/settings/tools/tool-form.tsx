import { type HttpTool, HttpToolSchema, type SavedHttpTool } from "@willy/shared/engine";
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
  Select,
  Textarea,
  TextInput,
} from "../../ui/field";
import { useProblems } from "../../ui/form-problems";
import { Switch } from "../../ui/switch";
import { type UnsavedReporter, useUnsaved } from "../../ui/unsaved";

const KEYS = [
  "name",
  "description",
  "method",
  "url",
  "headers",
  "body",
  "sideEffect",
  "inputSchema",
  "findingMap",
] as const;
type Key = (typeof KEYS)[number];

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
const NOT_JSON = "Not valid JSON";
const BAD_HEADERS = "Write each header as Name: value, one per line.";
const TEMPLATE_HELP =
  "May use {{input.<field>}} and {{secret.<NAME>}}. A secret is read from the worker's WILLY_HTTP_SECRET_<NAME>.";

interface State {
  name: string;
  description: string;
  method: HttpTool["method"];
  url: string;
  headers: string;
  body: string;
  sideEffect: boolean;
  inputSchema: string;
  findingMap: string;
}

const EMPTY: State = {
  name: "http.",
  description: "",
  method: "GET",
  url: "",
  headers: "",
  body: "",
  sideEffect: false,
  inputSchema: '{\n  "type": "object",\n  "properties": {}\n}',
  findingMap: "[]",
};

const pretty = (value: unknown) => JSON.stringify(value, null, 2);

function toState(tool: SavedHttpTool): State {
  return {
    ...tool,
    headers: Object.entries(tool.headers)
      .map(([name, value]) => `${name}: ${value}`)
      .join("\n"),
    body: tool.body ?? "",
    inputSchema: pretty(tool.inputSchema),
    findingMap: pretty(tool.findingMap),
  };
}

function parseHeaders(text: string): Record<string, string> | undefined {
  const headers: Record<string, string> = {};
  for (const line of text.split("\n").filter((l) => l.trim() !== "")) {
    const at = line.indexOf(":");
    if (at < 1) return undefined;
    headers[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return headers;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The tool the fields describe, with a message per field whose text cannot be read. */
function candidateOf(s: State) {
  const headers = parseHeaders(s.headers);
  const inputSchema = parseJson(s.inputSchema);
  const findingMap = parseJson(s.findingMap);
  const unreadable: Partial<Record<Key, string>> = {};
  if (headers === undefined) unreadable.headers = BAD_HEADERS;
  if (inputSchema === undefined) unreadable.inputSchema = NOT_JSON;
  if (findingMap === undefined) unreadable.findingMap = NOT_JSON;
  const candidate = {
    name: s.name,
    description: s.description,
    method: s.method,
    url: s.url,
    headers,
    body: s.body === "" ? null : s.body,
    sideEffect: s.sideEffect,
    inputSchema,
    findingMap,
  };
  return { candidate, unreadable };
}

/** The issues of the candidate by field: unreadable text first, then the shared schema's. */
function check(s: State) {
  const { candidate, unreadable } = candidateOf(s);
  const parsed = HttpToolSchema.safeParse(candidate);
  const issues = parsed.success ? [] : parsed.error.issues;
  const fields: Partial<Record<Key, string>> = { ...unreadable };
  for (const issue of issues) {
    const key = KEYS.find((k) => k === String(issue.path[0]));
    if (key && !(key in fields)) fields[key] = issue.message;
  }
  return { fields, issues, tool: parsed.success ? parsed.data : undefined };
}

/** The form that defines an HTTP tool: adds one, or saves changes to `tool`. */
export function ToolForm({
  tool,
  onClose,
  onSaved,
  onUnsavedChange,
}: {
  tool?: SavedHttpTool;
  onClose: () => void;
  onSaved: () => Promise<unknown>;
  onUnsavedChange?: UnsavedReporter;
}) {
  const client = useClient();
  const [initial] = useState(() => (tool ? toState(tool) : EMPTY));
  const [state, setState] = useState(initial);
  useUnsaved(state, onUnsavedChange);
  const problems = useProblems(KEYS);
  const live = check(state);

  const shown = (key: Key) =>
    state[key] !== initial[key] || problems.attempt > 0
      ? (live.fields[key] ?? problems.fields[key])
      : problems.fields[key];
  const text = (key: "name" | "description" | "url" | "headers" | "body") => ({
    value: state[key],
    onChange: (e: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
      setState((cur) => ({ ...cur, [key]: e.target.value })),
  });
  const json = (key: "inputSchema" | "findingMap") => ({
    value: state[key],
    onChange: (e: ChangeEvent<HTMLTextAreaElement>) =>
      setState((cur) => ({ ...cur, [key]: e.target.value })),
  });

  const save = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    return guarded(
      async () => {
        if (!live.tool) {
          const unreadable = Object.entries(live.fields).map(([key, message]) => ({
            path: [key],
            message,
          }));
          return problems.issues(unreadable.length > 0 ? unreadable : live.issues);
        }
        const res = tool
          ? await client["http-tools"][":id"].$put({ param: { id: tool.id }, json: live.tool })
          : await client["http-tools"].$post({ json: live.tool });
        if (res.status === 409) {
          return problems.fieldError("name", "Another HTTP tool has this name; choose a new name.");
        }
        if (!res.ok) return problems.reply(res, "Could not save the tool.");
        await onSaved();
        onClose();
      },
      (msg) => problems.reject(msg),
    );
  };

  return (
    <Form aria-label={tool ? `Edit ${tool.name}` : "Add tool"} onSubmit={save}>
      <FieldGrid>
        <Field label="Name" error={shown("name")}>
          <TextInput autoComplete="off" spellCheck={false} {...text("name")} />
        </Field>
        <Field label="Method" error={shown("method")}>
          <Select
            value={state.method}
            onChange={(e) =>
              setState((cur) => ({ ...cur, method: e.target.value as State["method"] }))
            }
          >
            {METHODS.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </Select>
        </Field>
      </FieldGrid>
      <Field label="Description" error={shown("description")}>
        <TextInput {...text("description")} />
      </Field>
      <Field
        label="URL"
        error={shown("url")}
        help="May use {{input.<field>}} after the host. A secret is not allowed here."
      >
        <TextInput autoComplete="off" spellCheck={false} {...text("url")} />
      </Field>
      <Field
        label="Headers"
        error={shown("headers")}
        help={`One per line, as Name: value. ${TEMPLATE_HELP}`}
      >
        <Textarea mono spellCheck={false} {...text("headers")} />
      </Field>
      <Field
        label="Body"
        error={shown("body")}
        help={`A JSON template; empty sends no body. ${TEMPLATE_HELP}`}
      >
        <Textarea mono spellCheck={false} {...text("body")} />
      </Field>
      <Switch
        label="Has a side effect"
        checked={state.sideEffect}
        onCheckedChange={(sideEffect) => setState((cur) => ({ ...cur, sideEffect }))}
      />
      {shown("sideEffect") && (
        <p className="m-0 text-caption text-danger-text">{shown("sideEffect")}</p>
      )}
      <Field
        label="Input schema"
        error={shown("inputSchema")}
        help="JSON Schema of the tool's input."
      >
        <Textarea mono spellCheck={false} {...json("inputSchema")} />
      </Field>
      <Field
        label="Finding map"
        error={shown("findingMap")}
        help="JSON array: where in the response each finding's kind, value and url are."
      >
        <Textarea mono spellCheck={false} {...json("findingMap")} />
      </Field>
      <p className="m-0 text-caption text-ink-muted">
        A worker offers these tools only when started with WILLY_WORKER_HTTP_TOOLS=1.
      </p>
      <FormErrors lines={problems.lines} attempt={problems.attempt} />
      <FormActions>
        <Button type="submit" variant="primary">
          Save
        </Button>
        <Button onClick={onClose}>Cancel</Button>
      </FormActions>
    </Form>
  );
}
