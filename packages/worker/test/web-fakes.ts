import { expect } from "bun:test";
import type { ToolRunner } from "../src/tools/ctx";

export const signal = new AbortController().signal;

export type Reply = Response | (() => Response);
export const html = (body: string) =>
  new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } });
export const json = (body: string, init?: ResponseInit) =>
  new Response(body, { ...init, headers: { "content-type": "application/json" } });

/** A fetch answering by exact URL (404 otherwise), recording every URL requested. */
export function router(routes: Record<string, Reply>) {
  const requested: string[] = [];
  const impl = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    requested.push(url);
    expect(init?.redirect).not.toBe("follow");
    const reply = routes[url];
    if (!reply) return new Response("not found", { status: 404 });
    return typeof reply === "function" ? reply() : reply.clone();
  };
  return { fetch: impl as unknown as typeof fetch, requested };
}

/** A trafilatura stand-in: title from <title>, text from the first <p>. */
export const run: ToolRunner = async (_cmd, _args, opts) => {
  const title = /<title>(.*?)<\/title>/.exec(opts.stdin ?? "")?.[1] ?? null;
  const text = /<p>(.*?)<\/p>/.exec(opts.stdin ?? "")?.[1] ?? "";
  return { stdout: JSON.stringify({ title, text }), stderr: "", code: 0 };
};

export const ctxOf = (fetchImpl: typeof fetch, extra: object = {}) => ({
  signal,
  log: () => {},
  fetch: fetchImpl,
  spacingMs: 0,
  run,
  ...extra,
});
