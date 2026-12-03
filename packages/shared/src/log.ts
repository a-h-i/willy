import pino from "pino";
import { VERSION } from "./index";

export type Logger = pino.Logger;

export interface LoggerOptions {
  service: "willy-api" | "willy-background" | "willy-worker";
  level?: string;
  pretty?: boolean;
  /** Receives each finished line, newline included; defaults to stdout. */
  write?: (line: string) => void;
}

const LEVEL_NAMES: Record<number, string> = {
  10: "TRACE",
  20: "DEBUG",
  30: "INFO",
  40: "WARN",
  50: "ERROR",
  60: "FATAL",
};

const HIDDEN_KEYS = new Set(["level", "time", "msg", "service", "version"]);

const stdout = (line: string) => {
  process.stdout.write(line);
};

const SECRET_HEADERS = ["authorization", "cookie", '["set-cookie"]', '["x-goog-api-key"]'];

/** Where the secret headers are redacted: top level, `headers`, and one level down (`req.headers`, `res.headers`). */
const REDACT_PATHS = SECRET_HEADERS.flatMap((name) => {
  const member = name.startsWith("[") ? name : `.${name}`;
  return [name, `headers${member}`, `*.headers${member}`];
});

interface DatabaseFields {
  code?: unknown;
  constraint_name?: unknown;
  table_name?: unknown;
}

const chainOf = (err: unknown): Error[] => {
  const chain: Error[] = [];
  for (let e = err; e instanceof Error && !chain.includes(e); e = e.cause) chain.push(e);
  return chain;
};

const SQLSTATE = /^[0-9A-Z]{5}$/;

/** A Postgres driver error: a SQLSTATE `code` or a `severity`. */
const isPostgresError = (e: Error & DatabaseFields) =>
  (typeof e.code === "string" && SQLSTATE.test(e.code)) || "severity" in e;

/** An error that carries a query or its parameters, or is a Postgres driver error. */
const isDatabaseError = (e: Error) => "query" in e || "params" in e || isPostgresError(e);

/** Postgres quotes the offending value in data exceptions (class 22), so everything between the first and last quote is dropped from those messages. */
function messageOf(e: Error & DatabaseFields): string {
  return typeof e.code === "string" && e.code.startsWith("22")
    ? e.message.replace(/"[\s\S]*"/, '"…"')
    : e.message;
}

/** The message of the innermost cause, which for a wrapped database error is the database's own message without the query or its parameters. */
export function errorMessage(err: unknown): string {
  const chain = chainOf(err);
  const innermost = chain.at(-1);
  if (!innermost) return String(err);
  return chain.some(isDatabaseError) ? messageOf(innermost) : innermost.message;
}

/** Serialises an error for a log line; one with a database error in its chain keeps its type, the database's message and code, constraint and table, and its stack frames, never the query or its parameters. */
export function serializeError(err: unknown): unknown {
  const chain = chainOf(err);
  const database = chain.find(isPostgresError) as (Error & DatabaseFields) | undefined;
  if (!chain.some(isDatabaseError)) {
    const plain = pino.stdSerializers.err(err as Error) as Record<string, unknown>;
    delete plain.query;
    delete plain.params;
    return plain;
  }
  const frames = chain
    .flatMap((e) => (e.stack ?? "").split("\n"))
    .filter((line) => /^\s+at /.test(line));
  const [outer] = chain;
  return {
    type: outer?.constructor.name,
    message: outer && !isDatabaseError(outer) ? outer.message : errorMessage(err),
    code: database?.code,
    constraint: database?.constraint_name,
    table: database?.table_name,
    stack: frames.join("\n"),
  };
}

/** A logger writing one JSON line per record, synchronously. */
export function createLogger({
  service,
  level = "info",
  pretty = false,
  write = stdout,
}: LoggerOptions): Logger {
  const sink = pretty ? (line: string) => write(`${prettyLine(line.trimEnd())}\n`) : write;
  return pino(
    {
      level,
      base: { service, version: VERSION },
      timestamp: pino.stdTimeFunctions.isoTime,
      serializers: { err: serializeError },
      redact: REDACT_PATHS,
    },
    { write: sink },
  );
}

/** A logger that drops every record. */
export const silentLogger: Logger = pino({ level: "silent" });

function formatValue(value: unknown): string {
  if (value instanceof Object && "message" in value && typeof value.message === "string") {
    return JSON.stringify(value.message);
  }
  if (typeof value === "string" && /^[\w./:@-]+$/.test(value)) return value;
  return JSON.stringify(value);
}

/** Renders a pino JSON line as `HH:MM:SS.mmm LEVEL msg key=value ...`; other input comes back unchanged. */
export function prettyLine(json: string): string {
  let record: Record<string, unknown>;
  try {
    record = JSON.parse(json);
  } catch {
    return json;
  }
  if (typeof record !== "object" || record === null || typeof record.level !== "number") {
    return json;
  }
  const time = typeof record.time === "string" ? record.time.slice(11, 23) : "";
  const name = LEVEL_NAMES[record.level] ?? String(record.level);
  const fields = Object.entries(record)
    .filter(([key]) => !HIDDEN_KEYS.has(key))
    .map(([key, value]) => `${key}=${formatValue(value)}`);
  return [time, name.padEnd(5), String(record.msg ?? ""), ...fields]
    .filter((p) => p !== "")
    .join(" ");
}
