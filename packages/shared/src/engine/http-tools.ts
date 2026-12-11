import { z } from "zod";
import { noNul } from "../accounts";
import type { JsonValue } from "./findings";
import {
  compileJsonSchema,
  FindingMapSchema,
  type JsonSchema,
  ToolDeclarationSchema,
  ToolNameSchema,
} from "./steps";

const MAX_HEADERS = 20;
const MAX_BODY = 64 * 1024;
const PLACEHOLDER = /\{\{([^{}]*)\}\}/g;
const INPUT_REF = /^input\.([A-Za-z_][A-Za-z0-9_]*)$/;
const SECRET_REF = /^secret\.([A-Z][A-Z0-9_]{0,63})$/;
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
const LITERAL_ORIGIN = /^https?:\/\/[^/?#{}]+[/?#]/i;
const LINE_BREAK = /[\r\n\0]/;

type Part = string | { kind: "input" | "secret"; name: string };

/** A template split into literal text and placeholders, or why it cannot be. */
function parseTemplate(
  template: string,
): { ok: true; parts: Part[] } | { ok: false; error: string } {
  const parts: Part[] = [];
  let at = 0;
  for (const match of template.matchAll(PLACEHOLDER)) {
    const ref = match[1] ?? "";
    const input = INPUT_REF.exec(ref);
    const secret = SECRET_REF.exec(ref);
    if (!input && !secret) {
      return {
        ok: false,
        error: `{{${ref}}} is not {{input.<field>}} or {{secret.<NAME>}} (NAME in upper case)`,
      };
    }
    parts.push(template.slice(at, match.index));
    parts.push(
      input ? { kind: "input", name: input[1] ?? "" } : { kind: "secret", name: secret?.[1] ?? "" },
    );
    at = match.index + match[0].length;
  }
  const rest = template.slice(at);
  if (rest.includes("{{")) return { ok: false, error: "has a {{ with no matching }}" };
  parts.push(rest);
  return { ok: true, parts: parts.filter((p) => p !== "") };
}

const refs = (parts: Part[], kind: "input" | "secret") =>
  parts.flatMap((p) => (typeof p !== "string" && p.kind === kind ? [p.name] : []));

type BodyPart = string | { kind: "input" | "secret"; name: string; quoted: boolean };

/** A body template's parts, each placeholder marked by whether it sits inside a JSON string. */
function markQuoted(parts: Part[]): BodyPart[] {
  let inString = false;
  return parts.map((part) => {
    if (typeof part !== "string") return { ...part, quoted: inString };
    for (let i = 0; i < part.length; i++) {
      if (inString && part[i] === "\\") i++;
      else if (part[i] === '"') inString = !inString;
    }
    return part;
  });
}

const PRIMITIVES = ["number", "integer", "boolean"] as const;
type Primitive = (typeof PRIMITIVES)[number];

/** The primitive type the input schema gives property `name`, if it is a number, integer or boolean. */
const primitiveOf = (schema: JsonSchema, name: string): Primitive | undefined => {
  const property = (schema.properties as Record<string, unknown> | undefined)?.[name];
  const type =
    property !== null && typeof property === "object"
      ? (property as { type?: unknown }).type
      : undefined;
  return PRIMITIVES.find((t) => t === type);
};

const propertiesOf = (schema: JsonSchema): Set<string> => {
  const properties = schema.properties;
  return new Set(
    properties !== null && typeof properties === "object" && !Array.isArray(properties)
      ? Object.keys(properties)
      : [],
  );
};

const HttpToolFieldsSchema = ToolDeclarationSchema.pick({
  description: true,
  inputSchema: true,
  sideEffect: true,
}).extend({
  name: ToolNameSchema.regex(/^http\.[a-z0-9]/, "must start with http. and a name"),
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
  url: z.string().min(1).max(2048).check(noNul),
  headers: z
    .record(
      z.string().regex(HEADER_NAME, "must be a header name"),
      z.string().max(4096).check(noNul),
    )
    .refine((h) => Object.keys(h).length <= MAX_HEADERS, `at most ${MAX_HEADERS} headers`),
  body: z.string().max(MAX_BODY).check(noNul).nullable(),
  findingMap: z.array(FindingMapSchema.element).max(50),
});

/** An HTTP tool the app defines: a request template, sent by an opted-in worker, and the findings it maps out of the response. */
export const HttpToolSchema = HttpToolFieldsSchema.superRefine((tool, ctx) => {
  const issue = (path: (string | number)[], message: string) =>
    ctx.addIssue({ code: "custom", path, message });
  const compiled = compileJsonSchema(tool.inputSchema);
  if (!compiled.ok) issue(["inputSchema"], compiled.error);
  const declared = propertiesOf(tool.inputSchema);

  /** The template's parts, with an issue at `path` for each rule it breaks. */
  const checked = (path: (string | number)[], template: string): Part[] | null => {
    const parsed = parseTemplate(template);
    if (!parsed.ok) {
      issue(path, parsed.error);
      return null;
    }
    const unknown = refs(parsed.parts, "input").filter((name) => !declared.has(name));
    if (unknown.length > 0) {
      issue(path, `input.${unknown[0]} is not a property of the input schema`);
      return null;
    }
    return parsed.parts;
  };

  const url = checked(["url"], tool.url);
  if (url) {
    const firstRef = url.findIndex((p) => typeof p !== "string");
    const blank = url.map((p) => (typeof p === "string" ? p : "x")).join("");
    const protocol = URL.canParse(blank) ? new URL(blank).protocol : "";
    if (protocol !== "http:" && protocol !== "https:") {
      issue(["url"], "must be an http or https URL");
    } else if (firstRef >= 0 && !LITERAL_ORIGIN.test(url.slice(0, firstRef).join(""))) {
      issue(["url"], "scheme and host must be literal, with no placeholder before the path");
    } else if (refs(url, "secret").length > 0) {
      issue(["url"], "must not hold a secret; send it in a header or the body");
    }
  }

  for (const [name, value] of Object.entries(tool.headers)) {
    if (name.toLowerCase() === "content-type") {
      issue(["headers", name], "is set by the body: application/json");
    } else {
      checked(["headers", name], value);
    }
  }

  if (tool.body !== null) {
    if (tool.method === "GET") {
      issue(["body"], "a GET request has no body");
    } else {
      const body = checked(["body"], tool.body);
      if (body) {
        const marked = markQuoted(body);
        for (const p of marked) {
          if (typeof p === "string" || p.quoted) continue;
          if (p.kind === "secret") {
            issue(["body"], `secret.${p.name} must be inside a JSON string`);
          } else if (!primitiveOf(tool.inputSchema, p.name)) {
            issue(
              ["body"],
              `input.${p.name} is outside a JSON string, so it must be a number, integer or boolean property`,
            );
          }
        }
        try {
          JSON.parse(marked.map((p) => (typeof p === "string" ? p : p.quoted ? "" : "0")).join(""));
        } catch {
          issue(["body"], "must be JSON once each placeholder is replaced by a value");
        }
      }
    }
  }

  if (tool.findingMap.length === 0 && !tool.sideEffect) {
    issue(["findingMap"], "a tool without a side effect maps at least one finding");
  }
  tool.findingMap.forEach((entry, i) => {
    if (entry.fromPrompt !== undefined) {
      issue(["findingMap", i, "fromPrompt"], "an HTTP tool's response is not a prompt");
    }
  });
});
export type HttpTool = z.infer<typeof HttpToolSchema>;

/** An HTTP tool as stored: its id and when it was created and last changed. */
export const SavedHttpToolSchema = HttpToolFieldsSchema.extend({
  id: z.uuid(),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type SavedHttpTool = z.infer<typeof SavedHttpToolSchema>;

/** The HTTP tools an opted-in worker offers. */
export const HttpToolListSchema = z.object({ tools: z.array(SavedHttpToolSchema) });
export type HttpToolList = z.infer<typeof HttpToolListSchema>;

/** Whether a value, as sent and once decoded, stays one path segment: not `.` or `..` and no `/`. */
const staysOneSegment = (text: string): boolean => {
  let decoded = text;
  try {
    decoded = decodeURIComponent(text);
  } catch {}
  return ![text, decoded].some((t) => t === "." || t === ".." || t.includes("/"));
};

const partsOf = (template: string): Part[] => {
  const parsed = parseTemplate(template);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.parts;
};

/** The secret names a tool's headers and body read, each once. */
export function httpToolSecrets(tool: HttpTool): string[] {
  const templates = [...Object.values(tool.headers), ...(tool.body === null ? [] : [tool.body])];
  return [...new Set(templates.flatMap((t) => refs(partsOf(t), "secret")))];
}

interface HttpRequest {
  method: HttpTool["method"];
  url: string;
  headers: Record<string, string>;
  body: string | null;
}

/** The request a tool makes for `input`; throws naming the tool and a secret that is not set, a header that would hold a line break, an empty or multi-segment path value, or an input that cannot be sent. */
export function renderHttpRequest(
  tool: HttpTool,
  input: JsonValue,
  secret: (name: string) => string | undefined,
): HttpRequest {
  try {
    return render(tool, input, secret);
  } catch (err) {
    throw new Error(`tool ${tool.name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function render(
  tool: HttpTool,
  input: JsonValue,
  secret: (name: string) => string | undefined,
): HttpRequest {
  const fields = input !== null && typeof input === "object" && !Array.isArray(input) ? input : {};
  const textOf = (part: Exclude<Part, string>): string => {
    if (part.kind === "secret") {
      const value = secret(part.name);
      if (value === undefined) throw new Error(`secret ${part.name} is not set`);
      return value;
    }
    const value = Object.hasOwn(fields, part.name) ? fields[part.name] : undefined;
    if (value === undefined || value === null) return "";
    return typeof value === "string" ? value : JSON.stringify(value);
  };
  const renderText = (template: string, encode: (text: string) => string) =>
    partsOf(template)
      .map((p) => (typeof p === "string" ? p : encode(textOf(p))))
      .join("");

  const headers: Record<string, string> = {};
  for (const [name, template] of Object.entries(tool.headers)) {
    const value = renderText(template, (text) => text);
    if (LINE_BREAK.test(value)) throw new Error(`header ${name} would hold a line break`);
    headers[name] = value;
  }
  const primitive = (name: string): string => {
    const type = primitiveOf(tool.inputSchema, name);
    const value = Object.hasOwn(fields, name) ? fields[name] : undefined;
    const fits =
      type === "integer"
        ? Number.isInteger(value)
        : type === "number"
          ? typeof value === "number" && Number.isFinite(value)
          : typeof value === "boolean";
    if (!type || !fits)
      throw new Error(
        `input.${name} must be ${type === "integer" ? "an integer" : `a ${type ?? "number"}`}`,
      );
    return JSON.stringify(value);
  };
  const body =
    tool.body === null
      ? null
      : markQuoted(partsOf(tool.body))
          .map((p) => {
            if (typeof p === "string") return p;
            return p.quoted ? JSON.stringify(textOf(p)).slice(1, -1) : primitive(p.name);
          })
          .join("");
  if (body !== null) headers["content-type"] = "application/json";
  let inPath = true;
  const url = partsOf(tool.url)
    .map((p) => {
      if (typeof p === "string") {
        if (/[?#]/.test(p)) inPath = false;
        return p;
      }
      const text = textOf(p);
      if (inPath && text === "") throw new Error(`input.${p.name} cannot be an empty path segment`);
      if (inPath && !staysOneSegment(text)) {
        throw new Error(`input.${p.name} cannot be a path segment`);
      }
      try {
        return encodeURIComponent(text);
      } catch (err) {
        throw new Error(`input.${p.name} cannot be sent: ${(err as Error).message}`);
      }
    })
    .join("");
  return { method: tool.method, url, headers, body };
}
