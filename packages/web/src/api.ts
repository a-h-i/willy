import type { AppType } from "@willy/api/src/app";
import { hc } from "hono/client";

const baseUrl = import.meta.env.VITE_WILLY_API_URL ?? "http://127.0.0.1:8787";

export const client = hc<AppType>(baseUrl);
export type ApiClient = typeof client;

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

/** Drops repeated lines so each can serve as a React key. */
export const uniq = (lines: string[]) => [...new Set(lines)];
