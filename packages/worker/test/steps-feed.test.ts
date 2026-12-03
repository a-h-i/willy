import { describe, expect, test } from "bun:test";
import { JOBS } from "@willy/shared";
import { feedFetch } from "../src/steps/feed-fetch";

const signal = new AbortController().signal;
const DAY = 86_400_000;
const NEWEST = Date.parse("2026-11-30T00:00:00Z");

type Reply = Response | (() => Response);

/** A fetch answering by exact URL (404 otherwise), recording every URL requested. */
function router(routes: Record<string, Reply>) {
  const requested: string[] = [];
  const impl = async (input: string | URL | Request) => {
    const url = String(input);
    requested.push(url);
    const reply = routes[url];
    if (!reply) return new Response("not found", { status: 404 });
    return typeof reply === "function" ? reply() : reply.clone();
  };
  return { fetch: impl as unknown as typeof fetch, requested };
}

const ctxOf = (fetch: typeof globalThis.fetch) => ({ signal, log: () => {}, fetch, spacingMs: 0 });

const xml = (body: string) =>
  new Response(body, { headers: { "content-type": "application/rss+xml" } });

/** An RSS feed of `count` items, oldest first, the newest dated 2026-11-30. */
function rss(name: string, count: number): string {
  const items = Array.from({ length: count }, (_, i) => {
    const at = new Date(NEWEST - (count - 1 - i) * DAY).toUTCString();
    return `<item><title>${name} ${i}</title><link>https://acme.example/${name}/${i}</link><pubDate>${at}</pubDate><description>Post ${i}</description></item>`;
  });
  return `<?xml version="1.0"?><rss version="2.0"><channel>${items.join("")}</channel></rss>`;
}

const ROBOTS = { "https://acme.example/robots.txt": new Response("User-agent: *\nAllow: /\n") };
const payload = (urls: string[]) => ({ urls, maxFeeds: 3 as const, maxItems: 10 as const });
const feedsRequested = (requested: string[]) => requested.filter((u) => !u.endsWith("robots.txt"));

describe("feed_fetch", () => {
  test("the step stops after 3 feeds and 10 items each", async () => {
    const urls = [1, 2, 3, 4, 5].map((i) => `https://acme.example/feed/${i}.xml`);
    const routes: Record<string, Reply> = { ...ROBOTS };
    urls.forEach((url, i) => {
      routes[url] = xml(rss(`f${i + 1}`, 12));
    });
    const { fetch, requested } = router(routes);

    const out = await feedFetch(payload(urls), ctxOf(fetch));

    expect(feedsRequested(requested)).toEqual(urls.slice(0, 3));
    expect(out.items).toHaveLength(30);
    expect(out.items.slice(0, 10).map((i) => i.title)).toEqual(
      [11, 10, 9, 8, 7, 6, 5, 4, 3, 2].map((n) => `f1 ${n}`),
    );
    expect(new Set(out.items.map((i) => i.url.split("/")[3]))).toEqual(new Set(["f1", "f2", "f3"]));
    expect(JOBS.feed_fetch.result.parse(out)).toEqual(out);
  });

  test("a feed URL that redirects to linkedin.com is not followed", async () => {
    const { fetch, requested } = router({
      ...ROBOTS,
      "https://acme.example/feed": new Response(null, {
        status: 301,
        headers: { location: "https://www.linkedin.com/company/acme/feed" },
      }),
      "https://acme.example/rss.xml": xml(rss("blog", 2)),
    });

    const out = await feedFetch(
      payload([
        "https://www.linkedin.com/company/acme/posts",
        "https://acme.example/feed",
        "https://acme.example/rss.xml",
      ]),
      ctxOf(fetch),
    );

    expect(requested.some((u) => new URL(u).hostname.endsWith("linkedin.com"))).toBe(false);
    expect(out.items.map((i) => i.title)).toEqual(["blog 1", "blog 0"]);
  });

  test("a 429 from one feed moves on to the next URL", async () => {
    const { fetch, requested } = router({
      ...ROBOTS,
      "https://acme.example/feed": new Response("slow down", {
        status: 429,
        headers: { "retry-after": "60" },
      }),
      "https://acme.example/rss.xml": xml(rss("blog", 1)),
    });

    const out = await feedFetch(
      payload(["https://acme.example/feed", "https://acme.example/rss.xml"]),
      ctxOf(fetch),
    );

    expect(feedsRequested(requested)).toEqual([
      "https://acme.example/feed",
      "https://acme.example/rss.xml",
    ]);
    expect(out.items.map((i) => i.url)).toEqual(["https://acme.example/blog/0"]);
  });

  test("when every feed fails with an error, a 5xx or a 429 the step throws so it retries", async () => {
    const { fetch } = router({
      ...ROBOTS,
      "https://acme.example/feed": new Response("down", { status: 503 }),
      "https://acme.example/rss.xml": new Response("slow down", { status: 429 }),
      "https://acme.example/atom.xml": () => {
        throw new TypeError("connection reset");
      },
    });

    await expect(
      feedFetch(
        payload([
          "https://acme.example/feed",
          "https://acme.example/rss.xml",
          "https://acme.example/atom.xml",
        ]),
        ctxOf(fetch),
      ),
    ).rejects.toThrow("every feed failed");
  });

  test("a site whose robots.txt answers 503 fails the step rather than landing nothing", async () => {
    const { fetch } = router({
      "https://acme.example/robots.txt": new Response("down", { status: 503 }),
      "https://acme.example/feed": xml(rss("blog", 1)),
    });

    await expect(feedFetch(payload(["https://acme.example/feed"]), ctxOf(fetch))).rejects.toThrow(
      "every feed failed",
    );
  });

  test("a robots.txt that redirects off-site denies the feeds without failing the step", async () => {
    const { fetch } = router({
      "https://acme.example/robots.txt": new Response(null, {
        status: 301,
        headers: { location: "https://elsewhere.example/robots.txt" },
      }),
      "https://acme.example/feed": xml(rss("blog", 1)),
    });

    const out = await feedFetch(payload(["https://acme.example/feed"]), ctxOf(fetch));

    expect(out).toEqual({ items: [] });
  });

  test("a feed that answers with no items, or a 404, is an empty result, not a failure", async () => {
    const { fetch } = router({
      ...ROBOTS,
      "https://acme.example/feed": new Response("down", { status: 503 }),
      "https://acme.example/rss.xml": xml(rss("blog", 0)),
    });

    const out = await feedFetch(
      payload([
        "https://acme.example/feed",
        "https://acme.example/rss.xml",
        "https://acme.example/atom.xml",
      ]),
      ctxOf(fetch),
    );

    expect(out).toEqual({ items: [] });
  });

  test("when some feeds fail and others answer, the step returns what answered", async () => {
    const { fetch } = router({
      ...ROBOTS,
      "https://acme.example/feed": new Response("down", { status: 500 }),
      "https://acme.example/rss.xml": xml(rss("blog", 1)),
    });

    const out = await feedFetch(
      payload(["https://acme.example/feed", "https://acme.example/rss.xml"]),
      ctxOf(fetch),
    );

    expect(out.items.map((i) => i.url)).toEqual(["https://acme.example/blog/0"]);
  });

  test("a feed robots.txt disallows is not fetched", async () => {
    const { fetch, requested } = router({
      "https://acme.example/robots.txt": new Response("User-agent: *\nDisallow: /feed\n"),
      "https://acme.example/feed": xml(rss("blog", 1)),
    });

    const out = await feedFetch(payload(["https://acme.example/feed"]), ctxOf(fetch));

    expect(feedsRequested(requested)).toEqual([]);
    expect(out.items).toEqual([]);
  });
});
