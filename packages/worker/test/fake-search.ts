export interface SeenRequest {
  path: string;
  body: unknown;
  headers: Headers;
}

/** A local search provider answering every request with `answer`; `fetch` sends any URL to it, keeping the path. */
export function fakeSearchServer(answer: (req: SeenRequest) => Response | Promise<Response>): {
  fetch: typeof fetch;
  seen: SeenRequest[];
  stop(): void;
} {
  const seen: SeenRequest[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const text = await request.text();
      let body: unknown = text;
      try {
        body = JSON.parse(text);
      } catch {}
      const req = { path: new URL(request.url).pathname, body, headers: request.headers };
      seen.push(req);
      return answer(req);
    },
  });
  const fetchLocal = ((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const local = new URL(`${url.pathname}${url.search}`, server.url);
    return fetch(local, init);
  }) as typeof fetch;
  return { fetch: fetchLocal, seen, stop: () => void server.stop(true) };
}
