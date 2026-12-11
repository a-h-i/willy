import type { AppType } from "@willy/api/app";
import { hc } from "hono/client";

/** The API's absolute base URL: `configured` (a URL, or a path on the page's origin) or the local API. */
export function resolveApiBase(configured: string | undefined, origin: string): string {
  return new URL(configured || "http://127.0.0.1:8787", origin).href.replace(/\/+$/, "");
}

const baseUrl = resolveApiBase(import.meta.env.VITE_WILLY_API_URL, window.location.origin);

const listeners = new Set<() => void>();

/** Calls `listener` whenever a request is refused for lack of a session; returns the way to stop. */
export function onUnauthorized(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Tells every listener that the session is gone. */
export function notifyUnauthorized() {
  for (const listener of [...listeners]) listener();
}

const SIGN_IN_PATHS = ["/auth/login", "/auth/setup"];

function isSignInRequest(input: RequestInfo | URL, init?: RequestInit): boolean {
  const request = input instanceof Request ? input : undefined;
  const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
  const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const { pathname } = new URL(href, baseUrl);
  return method === "POST" && SIGN_IN_PATHS.some((path) => pathname.endsWith(path));
}

/** An API client that sends the session cookie and reports a 401 to `onUnauthorized` listeners. */
export function createClient(
  fetchImpl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> = fetch,
) {
  return hc<AppType>(baseUrl, {
    init: { credentials: "include" },
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await fetchImpl(input, init);
      if (res.status === 401 && !isSignInRequest(input, init)) notifyUnauthorized();
      return res;
    },
  });
}

export const client = createClient();
export type ApiClient = typeof client;

/** The API's base URL joined with a path, for links and `<img>` sources. */
export function apiUrl(path: string): string {
  return `${baseUrl.replace(/\/+$/, "")}${path.startsWith("/") ? path : `/${path}`}`;
}

/** Minimal response shape the screens rely on. */
interface Reply {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

/** Parses the JSON body of a successful reply, or throws with the status. */
export async function unwrap<T>(res: Reply): Promise<T> {
  if (!res.ok) throw new Error(`request failed (${res.status})`);
  return (await res.json()) as T;
}

/** Formats one API validation issue as `path: message`. */
export function issueLine(issue: unknown): string {
  const { path, message } = issue as { path?: PropertyKey[]; message?: string };
  return `${(path ?? []).map(String).join(".")}: ${message ?? "invalid"}`;
}

/** Error lines for a failed reply: the API's issues on a 400, else the fallback. */
export async function failureLines(res: Reply, fallback: string): Promise<string[]> {
  if (res.status === 400) {
    const body = (await res.json()) as { issues?: unknown[] };
    if (body.issues?.length) return uniq(body.issues.map(issueLine));
  }
  return [fallback];
}

/** Runs an async action, reporting a thrown error through `onError`. */
export async function guarded(action: () => Promise<void>, onError: (msg: string) => void) {
  try {
    await action();
  } catch {
    onError("Could not reach the API.");
  }
}

type ConflictBody = {
  error?: string;
  fields?: string[];
  services?: { slug: string; fields: string[] }[];
  by?: { id: string; name: string } | null;
  at?: string;
  via?: string | null;
  version?: number;
};

/** The body of a 409 reply; null for any other reply or a body that is not JSON. */
async function conflictBody(res: Reply): Promise<ConflictBody | null> {
  if (res.status !== 409) return null;
  try {
    return (await res.json()) as ConflictBody;
  } catch {
    return null;
  }
}

function frozenText(body: ConflictBody): string | null {
  if (body.error !== "service_frozen") return null;
  if (body.fields) return `These fields are frozen: ${body.fields.join(", ")}`;
  if (!body.services) return null;
  const named = body.services.map((s) => `${s.slug} (${s.fields.join(", ")})`);
  return `These fields are frozen: ${named.join("; ")}`;
}

/** The line for a 409 `service_frozen` reply, naming the fields (and the services of an import); null for any other reply. */
export async function frozenLine(res: Reply): Promise<string | null> {
  const body = await conflictBody(res);
  return body ? frozenText(body) : null;
}

/** Who changed a record after an edit was loaded, as a 409 `changed_since` reply names them. */
export interface ChangedSince {
  by: { id: string; name: string } | null;
  at: string;
  via: string | null;
  version?: number;
}

/** A 409 refusing an edit: the record changed since it was loaded, or the edit touches frozen fields; null for any other reply. */
export async function editConflict(
  res: Reply,
): Promise<{ changedSince: ChangedSince } | { frozen: string } | null> {
  const body = await conflictBody(res);
  if (!body) return null;
  if (body.error === "changed_since" && body.at) {
    const { version } = body;
    return {
      changedSince: {
        by: body.by ?? null,
        at: body.at,
        via: body.via ?? null,
        ...(version === undefined ? {} : { version }),
      },
    };
  }
  const frozen = frozenText(body);
  return frozen ? { frozen } : null;
}

/** Drops repeated lines so each can serve as a React key. */
export const uniq = (lines: string[]) => [...new Set(lines)];
