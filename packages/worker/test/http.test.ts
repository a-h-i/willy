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
    expect(USER_AGENT).toMatch(/^willy\/\S+$/);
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

  test("politeFetch refuses linkedin.com, x.com, twitter.com and their subdomains without a request", async () => {
    let requested = 0;
    const fake = (async () => {
      requested++;
      return new Response("ok");
    }) as unknown as typeof fetch;
    const signal = new AbortController().signal;
    for (const url of [
      "https://linkedin.com/company/loman",
      "https://www.linkedin.com/in/willy-loman",
      "http://de.LinkedIn.com./posts",
      "https://x.com/loman",
      "https://mobile.x.com/loman",
      "https://twitter.com/loman",
      "https://www.twitter.com/loman",
    ]) {
      await expect(politeFetch(url, { signal, fetch: fake, spacingMs: 0 })).rejects.toThrow(
        "willy does not fetch",
      );
    }
    expect(requested).toBe(0);
    await politeFetch("https://notlinkedin.com.example/", { signal, fetch: fake, spacingMs: 0 });
    await politeFetch("https://box.com/", { signal, fetch: fake, spacingMs: 0 });
    expect(requested).toBe(2);
  });

  test.each([
    "https://www.linkedin.com/company/loman",
    "https://x.com/loman",
    "https://twitter.com/loman",
  ])("a redirect to %s is not followed", async (target) => {
    const requested: string[] = [];
    const fake = (async (url: string | URL | Request) => {
      requested.push(String(url));
      return new Response(null, { status: 302, headers: { Location: target } });
    }) as typeof fetch;
    const signal = new AbortController().signal;

    await expect(
      politeFetch("https://loman.example/social", { signal, fetch: fake, spacingMs: 0 }),
    ).rejects.toThrow("willy does not fetch");
    expect(requested).toEqual(["https://loman.example/social"]);
  });

  test("a redirect to another host is followed hop by hop", async () => {
    const requested: { url: string; redirect: string | undefined }[] = [];
    const fake = (async (url: string | URL | Request, init?: RequestInit) => {
      requested.push({ url: String(url), redirect: init?.redirect });
      return String(url).startsWith("https://old.example")
        ? new Response(null, { status: 301, headers: { Location: "https://new.example/moved" } })
        : new Response("here");
    }) as typeof fetch;
    const signal = new AbortController().signal;

    const res = await politeFetch("https://old.example/page", {
      signal,
      fetch: fake,
      spacingMs: 0,
    });

    expect(await res.text()).toBe("here");
    expect(requested).toEqual([
      { url: "https://old.example/page", redirect: "manual" },
      { url: "https://new.example/moved", redirect: "manual" },
    ]);
  });
  test("a redirect to another origin arrives without the credentials, a same-origin one keeps them", async () => {
    const seen: {
      url: string;
      auth: string | null;
      cookie: string | null;
      proxy: string | null;
    }[] = [];
    const hops: Record<string, string> = {
      "https://api.example/a": "https://api.example/b",
      "https://api.example/b": "https://api.example:8443/c",
    };
    const fake = (async (url: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      seen.push({
        url: String(url),
        auth: headers.get("authorization"),
        cookie: headers.get("cookie"),
        proxy: headers.get("proxy-authorization"),
      });
      const next = hops[String(url)];
      return next
        ? new Response(null, { status: 302, headers: { Location: next } })
        : new Response("done");
    }) as typeof fetch;
    const signal = new AbortController().signal;

    await politeFetch("https://api.example/a", {
      signal,
      fetch: fake,
      spacingMs: 0,
      headers: { Authorization: "Bearer secret", Cookie: "s=1", "Proxy-Authorization": "Basic p" },
    });

    expect(seen).toEqual([
      { url: "https://api.example/a", auth: "Bearer secret", cookie: "s=1", proxy: "Basic p" },
      { url: "https://api.example/b", auth: "Bearer secret", cookie: "s=1", proxy: "Basic p" },
      { url: "https://api.example:8443/c", auth: null, cookie: null, proxy: null },
    ]);
  });
  test("a POST redirected by 303 continues as a GET without a body; by 307 it keeps method and body", async () => {
    const seen: { url: string; method: string | undefined; body: unknown; type: string | null }[] =
      [];
    const hops: Record<string, [number, string]> = {
      "https://post.example/a": [307, "https://post.example/b"],
      "https://post.example/b": [303, "https://post.example/c"],
    };
    const fake = (async (url: string | URL | Request, init?: RequestInit) => {
      seen.push({
        url: String(url),
        method: init?.method,
        body: init?.body,
        type: new Headers(init?.headers).get("content-type"),
      });
      const hop = hops[String(url)];
      return hop
        ? new Response(null, { status: hop[0], headers: { Location: hop[1] } })
        : new Response("done");
    }) as typeof fetch;

    await politeFetch("https://post.example/a", {
      signal: new AbortController().signal,
      fetch: fake,
      spacingMs: 0,
      method: "POST",
      body: '{"q":1}',
      headers: { "Content-Type": "application/json" },
    });

    expect(seen).toEqual([
      { url: "https://post.example/a", method: "POST", body: '{"q":1}', type: "application/json" },
      { url: "https://post.example/b", method: "POST", body: '{"q":1}', type: "application/json" },
      { url: "https://post.example/c", method: "GET", body: undefined, type: null },
    ]);
  });
});
