import { createHash } from "node:crypto";
import {
  type HttpTool,
  httpToolSecrets,
  type JsonValue,
  renderHttpRequest,
} from "@willy/shared/engine";
import { FinalFailure, RetryLater } from "../retry";
import { mapFindings } from "./finding-map";
import type { Tool } from "./tool";

const TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 1024 * 1024;

/** A tool the harness does not offer, and what it is missing. */
export interface LeftOut {
  name: string;
  needs: string;
}

/** Where an HTTP tool's secrets come from: their values, and the place each is read from. */
export interface HttpToolSecrets {
  secret(name: string): string | undefined;
  /** Where the secret is read from, named in the warning when it is unset. */
  secretVariable(name: string): string;
}

const canonical = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonical);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
  );
};

/** The first 32 hex characters of the sha256 of the definition's canonical JSON. */
export const httpToolVersion = (def: HttpTool): string =>
  createHash("sha256")
    .update(JSON.stringify(canonical(def)))
    .digest("hex")
    .slice(0, 32);

/** The response body, refused past `MAX_RESPONSE_BYTES`. */
async function readLimited(res: Response, name: string): Promise<string> {
  const refuse = () => new Error(`tool ${name} response is over 1 MiB`);
  if (Number(res.headers.get("content-length") ?? 0) > MAX_RESPONSE_BYTES) {
    await res.body?.cancel();
    throw refuse();
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body ?? []) {
    size += chunk.byteLength;
    if (size > MAX_RESPONSE_BYTES) throw refuse();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The time a Retry-After header (seconds or an HTTP date) asks to wait until. */
function retryAfterOf(headers: Headers): Date | undefined {
  const header = headers.get("retry-after");
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return new Date(Date.now() + seconds * 1000);
  const at = Date.parse(header);
  return Number.isNaN(at) ? undefined : new Date(at);
}

const parsed = (text: string): JsonValue => {
  try {
    return JSON.parse(text) as JsonValue;
  } catch {
    return { text };
  }
};

/** The harness tool that sends a definition's request and maps its response into findings. */
export function httpTool(
  def: HttpTool,
  secrets: HttpToolSecrets,
  doFetch: typeof fetch,
  now: () => number,
): Tool {
  return {
    declaration: {
      name: def.name,
      version: httpToolVersion(def),
      description: def.description,
      inputSchema: def.inputSchema,
      sideEffect: def.sideEffect,
      lane: "metered_api",
    },
    async run(input, ctx) {
      let request: ReturnType<typeof renderHttpRequest>;
      try {
        request = renderHttpRequest(def, input, (name) => secrets.secret(name));
      } catch (err) {
        throw new FinalFailure(err instanceof Error ? err.message : String(err));
      }
      const res = await doFetch(request.url, {
        method: request.method,
        headers: request.headers,
        body: request.body,
        signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(TIMEOUT_MS)]),
        redirect: "manual",
      });
      if (!res.ok) {
        await res.body?.cancel();
        const message = `tool ${def.name} answered ${res.status}`;
        if (res.status === 429) throw new RetryLater(message, retryAfterOf(res.headers));
        if (res.status >= 400 && res.status < 500 && res.status !== 408) {
          throw new FinalFailure(message);
        }
        throw new Error(message);
      }
      const body = parsed(await readLimited(res, def.name));
      const output = { request: { url: request.url }, response: { status: res.status, body } };
      const seenAt = new Date(now()).toISOString();
      return { findings: mapFindings(output, def.findingMap, seenAt, { text: "" }, ctx.log) };
    },
  };
}

/** The tools for the definitions whose secrets are all set, and those left out with the secret each misses. */
export function httpTools(
  defs: HttpTool[],
  secrets: HttpToolSecrets,
  doFetch: typeof fetch,
  now: () => number,
): { tools: Tool[]; leftOut: LeftOut[] } {
  const tools: Tool[] = [];
  const leftOut: LeftOut[] = [];
  for (const def of defs) {
    const missing = httpToolSecrets(def).filter((name) => secrets.secret(name) === undefined);
    if (missing.length === 0) tools.push(httpTool(def, secrets, doFetch, now));
    else leftOut.push({ name: def.name, needs: missing.map(secrets.secretVariable).join(", ") });
  }
  return { tools, leftOut };
}
