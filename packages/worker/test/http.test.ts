import { describe, expect, test } from "bun:test";
import { politeFetch, USER_AGENT } from "../src/net/http";

describe("politeFetch", () => {
  test("sends the willy User-Agent and spaces requests to one host", async () => {
    const starts: number[] = [];
    const agents: (string | null)[] = [];
    const fake = (async (_url: string | URL | Request, init?: RequestInit) => {
      starts.push(Date.now());
      agents.push(new Headers(init?.headers).get("user-agent"));
      return new Response("ok");
    }) as typeof fetch;
    const signal = new AbortController().signal;
    await Promise.all([
      politeFetch("https://one.example/a", { signal, fetch: fake }),
      politeFetch("https://one.example/b", { signal, fetch: fake }),
      politeFetch("https://two.example/a", { signal, fetch: fake }),
    ]);
    expect(agents).toEqual([USER_AGENT, USER_AGENT, USER_AGENT]);
    expect(USER_AGENT).toMatch(/^willy\/\S+ \(\+https:\/\/github\.com\/a-h-i\/willy\)$/);
    const [first = 0, second = 0, third = 0] = [...starts].sort((a, b) => a - b);
    expect(second - first).toBeLessThan(500);
    expect(third - first).toBeGreaterThanOrEqual(950);
  });

  test("a queued request aborts while waiting for its slot", async () => {
    const fake = (async () => new Response("ok")) as unknown as typeof fetch;
    const ctl = new AbortController();
    await politeFetch("https://three.example/a", { signal: ctl.signal, fetch: fake });
    const queued = politeFetch("https://three.example/b", { signal: ctl.signal, fetch: fake });
    setTimeout(() => ctl.abort(), 50);
    await expect(queued).rejects.toThrow();
  });

  test("a response whose body never ends is aborted at the request deadline", async () => {
    const server = Bun.serve({
      port: 0,
      fetch: () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("partial"));
            },
          }),
        ),
    });
    try {
      const started = Date.now();
      const res = await politeFetch(`http://127.0.0.1:${server.port}/slow`, {
        signal: new AbortController().signal,
        spacingMs: 0,
        timeoutMs: 300,
      });
      await expect(res.text()).rejects.toThrow();
      expect(Date.now() - started).toBeLessThan(3000);
    } finally {
      await server.stop(true);
    }
  });
});
